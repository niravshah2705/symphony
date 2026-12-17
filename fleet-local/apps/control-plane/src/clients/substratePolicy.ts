import { config } from '../config.ts';
import { getJson, helmGetValues, helmUpgradeInstall, patchConfigMap } from './k8s.ts';

// The substrate credential-provider's read gate is a LIST of `{atespace, allowedNamespaces}`
// and every backend replaces it wholesale — helm replaces lists instead of merging them, and
// a ConfigMap key is a string. So every writer must read the live list, edit its own entry,
// and hand back the whole thing. Two of those read-modify-writes in flight (a dedicated org
// onboarding while another org's teardown runs) otherwise let the second write drop the
// first's entry, and the tenant it removed silently loses every credential its actors fetch.
//
// One in-process chain covers both writers and both backends: the control plane runs as a
// single replica (see offboarding/run.ts for the same assumption), so the queue is the whole
// mutex.
let chain: Promise<unknown> = Promise.resolve();

export function withSubstratePolicyWrite<T>(job: () => Promise<T>): Promise<T> {
  const next = chain.then(job);
  // A failed write must not wedge everything behind it; the machine retries the step,
  // and the retry re-reads the list from wherever the gate lives.
  chain = next.catch(() => undefined);
  return next;
}

export interface NamespacePolicy {
  allowedNamespaces: string[];
  atespace: string;
}

export interface SubstratePolicies {
  policies: NamespacePolicy[];
  write: (policies: NamespacePolicy[]) => Promise<unknown>;
}

// Read the live policies, then write back exactly what the caller returns. The backend is
// config.substratePolicyBackend: the helm release's values on fleet-local/kind, the
// installer's ConfigMap on GKE. See config.ts for why one cluster cannot answer for the other.
export async function substratePolicies(): Promise<SubstratePolicies> {
  return config.substratePolicyBackend === 'configmap' ? configMapPolicies() : helmPolicies();
}

// `rest` keeps the other credentialProvider keys the release carries: --reuse-values
// preserves them, but passing them through is what makes that a fact rather than an assumption.
async function helmPolicies(): Promise<SubstratePolicies> {
  const values = await helmGetValues('substrate', config.substrateNamespace);
  const cp = (values.credentialProvider ?? {}) as { namespacePolicies?: NamespacePolicy[] };
  const policies = cp.namespacePolicies ?? [];
  return {
    policies,
    write: (next) =>
      withSubstratePolicyWrite(() =>
        helmUpgradeInstall({
          release: 'substrate',
          chart: config.substrateChart,
          namespace: config.substrateNamespace,
          version: config.substrateVersion,
          reuseValues: true,
          values: { credentialProvider: { ...cp, namespacePolicies: next } },
        }),
      ),
  };
}

// Spelled here instead of imported from packages/shared-core/src/agent/substrate-runner.js:
// this process does not depend on shared-core, so these two constants are the fourth and
// fifth place the gate's vocabulary appears, and they only agree at test time. They must
// name exactly what the provider mounts via --namespace-policy-file; deploy/gcp/
// substrate-env.test.js holds that against the module that exports the same pair.
const CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP = 'k8s-credential-provider-namespace-policy';
const CREDENTIAL_NAMESPACE_POLICY_KEY = 'namespace-policy.yaml';

// Exported for test/substrate-policy.test.ts: the dispatch above is decided by config.ts at
// boot, and a test cannot reach a branch by renaming its switch.
export async function configMapPolicies(): Promise<SubstratePolicies> {
  const cm = await getJson<{ data?: Record<string, string> }>(
    'configmap',
    CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP,
    config.substrateNamespace,
  );
  const raw = cm?.data?.[CREDENTIAL_NAMESPACE_POLICY_KEY];
  if (raw === undefined) {
    throw new Error(
      `${config.substrateNamespace}/${CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP} carries no ` +
        `"${CREDENTIAL_NAMESPACE_POLICY_KEY}" key — that file is what the credential-provider mounts as its ` +
        'read gate, so writing a list into an absent key would publish one nothing reads.',
    );
  }
  const policies = parseNamespacePolicies(raw);
  return {
    policies,
    write: (next) =>
      withSubstratePolicyWrite(() =>
        patchConfigMap(CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP, config.substrateNamespace, {
          [CREDENTIAL_NAMESPACE_POLICY_KEY]: renderNamespacePolicies(next),
        }),
      ),
  };
}

/**
 * The provider's file is one top-level `policies:` list of `{atespace, allowedNamespaces}`
 * entries (upstream installs it as `policies: []`). Anything else is refused rather than
 * skipped: the write replaces the whole key, so a construct this function does not read back
 * is a construct it deletes — and a policy entry dropped silently cuts every credential that
 * tenant's actors fetch, three hops from the cause.
 */
export function parseNamespacePolicies(raw: string): NamespacePolicy[] {
  const text = raw.trim();
  if (text === '') return [];
  if (text.startsWith('{')) return fromJson(text);

  const out: NamespacePolicy[] = [];
  let entry: Partial<NamespacePolicy> | null = null;
  let list: string[] | null = null;
  let inList = false;

  const close = (line: string) => {
    if (!entry) return;
    if (!entry.atespace || !Array.isArray(entry.allowedNamespaces)) {
      throw new Error(`namespace-policy.yaml: the entry at "${line.trim()}" lacks atespace or allowedNamespaces`);
    }
    out.push({ atespace: entry.atespace, allowedNamespaces: entry.allowedNamespaces });
    entry = null;
    list = null;
  };

  for (const line of raw.split('\n')) {
    if (line.trim() === '' || /^\s*#/.test(line) || /^---\s*$/.test(line)) continue;

    if (!inList) {
      if (line.trimEnd() === 'policies:') {
        inList = true;
        continue;
      }
      // `policies: []` is the list, already closed — but the rest of the document still has
      // to be read, or an installer-written sibling key would be dropped by the rewrite.
      if (/^policies:\s*\[]\s*$/.test(line)) continue;
      const topKey = /^([A-Za-z_]\w*):/.exec(line);
      if (topKey && topKey[1] !== 'policies') {
        throw new Error(`namespace-policy.yaml: unexpected top-level key "${topKey[1]}"`);
      }
      throw new Error(`namespace-policy.yaml: expected a top-level "policies:" list, found "${line.trim()}"`);
    }

    const dash = /^(\s*)-\s?(.*)$/.exec(line);
    if (dash) {
      const indent = dash[1] ?? '';
      const rest = dash[2] ?? '';
      // A dash opens a policy entry when it sits at the `policies:` indent or carries a
      // `key:` on the same line; an indented bare scalar is an element of the
      // allowedNamespaces list that is currently open.
      const opens = indent === '' || /^[A-Za-z_]\w*:/.test(rest);
      if (opens) {
        close(line);
        entry = {};
        list = rest ? applyKey(entry, rest, line) : null;
        continue;
      }
      if (!list) throw new Error(`namespace-policy.yaml: cannot read "${line.trim()}" inside the policies list`);
      list.push(unquote(rest, line));
      continue;
    }
    const field = /^\s+([A-Za-z_]\w*):\s*(.*)$/.exec(line);
    if (field && entry) {
      list = applyKey(entry, `${field[1] ?? ''}: ${field[2] ?? ''}`, line);
      continue;
    }
    throw new Error(`namespace-policy.yaml: cannot read "${line.trim()}" inside the policies list`);
  }
  close('end of file');
  return out;
}

// Returns the array a caller must keep filling, when the key opened a block sequence.
function applyKey(entry: Partial<NamespacePolicy>, pair: string, line: string): string[] | null {
  const kv = /^([A-Za-z_]\w*):\s*(.*)$/.exec(pair);
  if (!kv) throw new Error(`namespace-policy.yaml: "${line.trim()}" is not a "key: value" pair`);
  const [, key, value = ''] = kv;
  if (key === 'atespace') {
    entry.atespace = unquote(value, line);
    return null;
  }
  if (key === 'allowedNamespaces') {
    // An empty value means the list continues on the indented dashes below, so the array
    // built here is the one the caller keeps filling.
    if (value === '') {
      const opened: string[] = [];
      entry.allowedNamespaces = opened;
      return opened;
    }
    entry.allowedNamespaces = flowList(value, line);
    return null;
  }
  throw new Error(`namespace-policy.yaml: unknown policy key "${key}" at "${line.trim()}"`);
}

// A flow sequence is only read for the shapes the installer and this module actually write:
// `[]` and `["a", "b"]`. A flow mapping (`{atespace: a}`) would arrive here unquoted and is
// refused rather than guessed at.
function flowList(value: string, line: string): string[] {
  const flow = /^\[(.*)\]$/.exec(value.trim());
  if (!flow) throw new Error(`namespace-policy.yaml: cannot read "${line.trim()}"`);
  // slice, not the capture group: `.exec` resolves to the string|RegExp overload from here, so
  // the group is typed `string | undefined` even though a match always fills it.
  const inner = flow[0].slice(1, -1).trim();
  if (inner === '') return [];
  return inner.split(',').map((item) => unquote(item, line));
}

function unquote(value: string, line: string): string {
  const text = value.trim();
  const quoted = /^"(.*)"$/.exec(text) || /^'(.*)'$/.exec(text);
  if (quoted) return quoted[0].slice(1, -1);
  if (text === '' || text.startsWith('{') || text.startsWith('[')) {
    throw new Error(`namespace-policy.yaml: cannot read the scalar in "${line.trim()}"`);
  }
  return text;
}

function fromJson(text: string): NamespacePolicy[] {
  const doc = JSON.parse(text) as { policies?: unknown };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('namespace-policy.yaml: the document is not a mapping with a "policies" key');
  }
  for (const key of Object.keys(doc)) {
    if (key !== 'policies') throw new Error(`namespace-policy.yaml: unexpected top-level key "${key}"`);
  }
  const list = doc.policies ?? [];
  if (!Array.isArray(list)) throw new Error('namespace-policy.yaml: "policies" is not a list');
  return list.map((item) => {
    const policy = item as Partial<NamespacePolicy>;
    if (!policy || typeof policy.atespace !== 'string' || !Array.isArray(policy.allowedNamespaces)) {
      throw new Error('namespace-policy.yaml: a policy entry lacks atespace or allowedNamespaces');
    }
    return { atespace: policy.atespace, allowedNamespaces: policy.allowedNamespaces.map(String) };
  });
}

function renderNamespacePolicies(policies: NamespacePolicy[]): string {
  // YAML is a superset of JSON and the provider parses this file with go-yaml, so a JSON
  // document is valid here — and it needs no hand-written emitter to get wrong. The values
  // are DNS labels and an atespace name, so nothing requires quoting.
  return `${JSON.stringify({ policies })}\n`;
}
