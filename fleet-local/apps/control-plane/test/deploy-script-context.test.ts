import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// T-31 recorded that `scripts/30-litellm.sh` once upgraded the LiteLLM release in the wrong
// cluster, and pinned its context. `scripts/50-bff-spa.sh` had the identical gap and bit it the
// same way: the script took `kubectl config current-context`, and the session's current context
// was the GKE admin one. So it built a LOCAL image, `kind load`ed it into a kind node that was
// not the cluster it then wrote to, and applied `deploy/bff/deployment.yaml` over the production
// Deployment — replacing terraform-fleet's Artifact-Registry digest with `fleet-bff:local`, a
// reference no GKE node can pull. It stayed quiet only because that cluster is parked: its two
// new pods are Pending on `no nodes available to schedule pods`, not ErrImagePull. A failure you
// did not design is not a guard, so the target is now named and the kind-only assumption is
// enforced rather than documented.
//
// The write half of this script cannot be made safe against a hosted context at all — it also
// mints FLEET_USAGE_GATE_TOKEN into fleet-bff-env and points FLEET_DATABASE_URL at the in-cluster
// flexprice Postgres — so the rule is "refuse", not "warn", and `deploy/gcp/terraform-fleet`
// (CI: deploy.yml → "reconcile fleet control plane (gke)") is the hosted path.
const SCRIPTS = ['scripts/50-bff-spa.sh', 'scripts/fixes/rebuild-bff.sh'];
const HERE = join(import.meta.dirname, '../../..');

// Shell prefixes that hide the real first token: `if kubectl -n x get …` and
// `PW=$(kubectl -n x get … | base64 -d)` are both cluster calls, and a rule anchored on the
// physical line — or even on the joined statement — sees `if` and `PW=` and passes vacuously. So
// the text is cut at every command boundary and each piece is peeled before its first token counts.
const PREFIX = /^(?:\$\(|!|\(|\{|[A-Za-z_]\w*=[^\s()|]*|if\s+|then\s+|elif\s+|do\s+|while\s+|until\s+|for\s+|time\s+|in\s+)/;
const BOUNDARY = /[;|&\n]+/g;

/** Every (lineno, segment, tool) whose first real token is a cluster command. */
function clusterCalls(path: string): [number, string, 'kubectl' | 'helm'][] {
  const found: [number, string, 'kubectl' | 'helm'][] = [];
  let buf = '';
  let start = 0;
  const statements: [number, string][] = [];
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, idx) => {
      // A comment line is prose; `echo "=== helm status ==="` is not an upgrade.
      if (line.trimStart().startsWith('#')) return;
      if (!buf) start = idx + 1;
      buf += line.replace(/\s*\\$/, '') + ' ';
      if (!line.trimEnd().endsWith('\\')) {
        statements.push([start, buf.trim()]);
        buf = '';
      }
    });
  for (const [lineno, stmt] of statements) {
    for (const piece of stmt.split(BOUNDARY)) {
      const seg = piece.trim();
      if (!seg) continue;
      let peeled = seg;
      for (let i = 0; i < 5; i++) {
        const next = peeled.replace(PREFIX, '').trimStart();
        if (next === peeled) break;
        peeled = next;
      }
      const hit = /^(?:[A-Za-z_]\w*=\S*\s+)*(kubectl|helm)\b/.exec(peeled);
      if (hit) found.push([lineno, seg, hit[1] as 'kubectl' | 'helm']);
    }
  }
  return found;
}

test('the guard sees the calls it is guarding', () => {
  // Vacuity check: this script reads four sibling Secrets (flexprice, litellm ×2, langfuse),
  // assembles fleet-bff-env, applies four manifests and drives two rollouts. A walker that finds
  // none of that — which is what the first version of this file did, because every call here sits
  // behind `if`, `$(…)` or a pipe — would pass while guarding nothing.
  const calls = clusterCalls(join(HERE, 'scripts/50-bff-spa.sh'));
  assert.ok(
    calls.length >= 14,
    `expected the fleet-local BFF script to make >=14 cluster calls, found ${calls.length}: ${calls.map(([l]) => l).join(',')}`,
  );
});

test('every BFF deploy script names the cluster it writes', () => {
  for (const rel of SCRIPTS) {
    for (const [lineno, seg, tool] of clusterCalls(join(HERE, rel))) {
      const flag = tool === 'kubectl' ? '--context' : '--kube-context';
      assert.ok(
        seg.includes(flag),
        `${rel}:${lineno} runs ${tool} against whatever context the shell happens to have: ${seg.slice(0, 72)}`,
      );
    }
  }
});

test('50-bff-spa.sh refuses a non-kind context before it builds anything', () => {
  const text = readFileSync(join(HERE, 'scripts/50-bff-spa.sh'), 'utf8');
  assert.match(
    text,
    /CTX=\$\{KCTX:-\$\{KUBE_CONTEXT:-kind-flexprice-local\}\}/,
    'takes the same context override as scripts/30-litellm.sh',
  );
  assert.match(text, /case "\$CTX" in\s*\n\s*kind-\*\) ;;/, 'a hosted context must be refused, not warned about');
  // The guard has to precede the build: a 4-minute docker build that ends in "no" teaches nothing.
  const guard = text.search(/case "\$CTX" in/);
  const build = text.search(/^\s*docker build/m);
  assert.ok(guard >= 0 && build >= 0 && guard < build, 'the kind guard runs after docker build');
  // The load target is derived from the context, so one variable cannot load the image on a
  // cluster and restart the Deployment of another.
  assert.match(text, /KIND_CLUSTER=\$\{KIND_CLUSTER:-\$\{CTX#kind-\}\}/);
});
