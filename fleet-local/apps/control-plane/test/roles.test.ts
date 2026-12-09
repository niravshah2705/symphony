import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { holdsClusterAccess, parseRole, parseSweepMode, runsTimers, servesBrowser, servesClusterApi, servesUsageGate, type FleetRole } from '../src/roles.ts';
import { config } from '../src/config.ts';
import { helmUninstall, kubectl, waitForGone } from '../src/clients/k8s.ts';
import { internalRoutes } from '../src/routes/internal.ts';

// config.ts declares `config` as const, so a test that switches roles has to widen the
// shape it writes through — the same cast memory.test.ts uses for claudeMemUrl. Only the
// four role fields are touched, and every one is restored in t.after.
const cfg = config as { role: FleetRole; provisionerUrl: string; provisionerToken: string; provisionerTimeoutMs: number };
const TOKEN = 'delegated-test-token-not-a-real-secret-0123456789';

function withConfig(t: { after: (fn: () => void) => void }, next: Partial<typeof cfg>): void {
  const prev = { role: cfg.role, provisionerUrl: cfg.provisionerUrl, provisionerToken: cfg.provisionerToken, provisionerTimeoutMs: cfg.provisionerTimeoutMs };
  Object.assign(cfg, next);
  t.after(() => Object.assign(cfg, prev));
}

// The edge's counterpart in these tests is a plain loopback HTTP server, not a provisioner
// pod: what is under test is the contract between run() and /internal/cluster/exec — the
// request shape, the bearer header, and the rule that a command failure comes back as a
// 200 body rather than an HTTP error.
async function fakeProvisioner(
  t: { after: (fn: () => void) => void },
  respond: (body: ExecBodyShape) => unknown,
): Promise<{ bodies: ExecBodyShape[]; auths: (string | undefined)[]; url: string }> {
  const bodies: ExecBodyShape[] = [];
  const auths: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as ExecBodyShape;
      bodies.push(body);
      auths.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(respond(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { bodies, auths, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

interface ExecBodyShape {
  cmd?: string;
  args?: string[];
  stdin?: string;
  files?: Record<string, string>;
}

test('parseRole accepts the three deployment shapes and refuses anything else', () => {
  for (const role of ['all', 'edge', 'cluster'] as const) assert.equal(parseRole(role), role);
  // A typo must not silently fall back to `all`: that would put a workload meant to be
  // the cluster leg in front of a browser with nobody to delegate to.
  for (const bad of ['', 'Edge', 'prod', 'all ', 'cluster-all']) {
    assert.throws(() => parseRole(bad), /FLEET_ROLE must be one of all\|edge\|cluster/, `parseRole(${JSON.stringify(bad)}) must refuse`);
  }
});

test('the role matrix gives each capability exactly one owner', () => {
  const matrix: Record<FleetRole, { browser: boolean; clusterApi: boolean; usageGate: boolean; clusterAccess: boolean; timers: boolean }> = {
    all: { browser: true, clusterApi: false, usageGate: true, clusterAccess: true, timers: true },
    edge: { browser: true, clusterApi: false, usageGate: false, clusterAccess: false, timers: true },
    cluster: { browser: false, clusterApi: true, usageGate: true, clusterAccess: true, timers: false },
  };
  for (const [role, expected] of Object.entries(matrix) as [FleetRole, (typeof matrix)[FleetRole]][]) {
    assert.equal(servesBrowser(role), expected.browser, `${role} browser`);
    assert.equal(servesClusterApi(role), expected.clusterApi, `${role} cluster api`);
    assert.equal(servesUsageGate(role), expected.usageGate, `${role} usage gate`);
    assert.equal(holdsClusterAccess(role), expected.clusterAccess, `${role} cluster access`);
    assert.equal(runsTimers(role), expected.timers, `${role} timers`);
  }
  // The two claims the split rests on: only the provisioner answers the delegated route,
  // and only the provisioner is forbidden from running the sweeps (a second metering
  // sweeper double-writes billing events).
  assert.equal(servesClusterApi('all'), false, 'an unsplit process must not mount cluster-exec');
  assert.equal(runsTimers('cluster'), false, 'the provisioner must not bill tenants');
  // And the claim the LiteLLM proxy's USAGE_GUARDRAIL_API_URL rests on: the gate is served by
  // the role every stack runs (kind's fleet-bff and terraform-fleet's in-cluster control plane
  // are both `all`), which is why the URL names that Deployment rather than fleet-provisioner.
  assert.equal(servesUsageGate('all'), true, 'the proxy dials the control plane that is actually deployed');
  assert.equal(servesUsageGate('edge'), false, 'a Cloud Run edge holds no in-cluster route for a pod to dial');
});

// FLEET_SWEEP_MODE decides who ticks the sweeper: this process, or a Cloud Run Job. Both at
// once double-writes flexprice.bulkEvents, which is a wrong invoice and no warning.
test('parseSweepMode accepts the two owners of the tick and refuses anything else', () => {
  assert.equal(parseSweepMode('interval'), 'interval');
  assert.equal(parseSweepMode('job'), 'job');
  for (const bad of ['', 'Job', 'jobs', 'schedule', 'interval ']) {
    assert.throws(() => parseSweepMode(bad), /FLEET_SWEEP_MODE must be one of interval\|job/, `parseSweepMode(${JSON.stringify(bad)}) must refuse`);
  }
});

test('job mode silences the in-process timers for every role that could run them', () => {
  // A typo that fell back to `interval` would leave the edge ticking beside its own Jobs, so the
  // refusal in parseSweepMode is what makes `job` safe to declare on the service and the Job.
  assert.equal(runsTimers('all', 'job'), false, 'a scheduled tick and an interval tick must not coexist');
  assert.equal(runsTimers('edge', 'job'), false);
  assert.equal(runsTimers('cluster', 'job'), false);
  assert.equal(runsTimers('all', 'interval'), true, 'kind keeps the pre-split behaviour');
  assert.equal(runsTimers('edge', 'interval'), true);
  assert.equal(runsTimers('cluster', 'interval'), false, 'the provisioner never owns the tick');
  // The default argument is what an unconfigured process gets: today's behaviour, not silence.
  assert.equal(runsTimers('edge'), true);
});

test('role=edge delegates instead of exec-ing: a PATH with no kubectl still succeeds', async (t) => {
  const provisioner = await fakeProvisioner(t, () => ({ stdout: '{"kind":"Secret"}\n', stderr: '' }));
  const path = process.env.PATH;
  const empty = mkdtempSync(join(tmpdir(), 'fleet-nopath-'));
  t.after(() => { process.env.PATH = path; rmSync(empty, { recursive: true, force: true }); });
  process.env.PATH = empty;
  withConfig(t, { role: 'edge', provisionerUrl: provisioner.url, provisionerToken: TOKEN, provisionerTimeoutMs: 300_000 });

  const { stdout } = await kubectl(['get', 'secret', 'litellm-x', '-n', 'org-x', '-o', 'json']);
  assert.equal(stdout, '{"kind":"Secret"}\n');
  assert.deepEqual(provisioner.bodies, [{
    cmd: 'kubectl',
    args: ['get', 'secret', 'litellm-x', '-n', 'org-x', '-o', 'json'],
  }], 'the delegation carries the argv verbatim');
  assert.deepEqual(provisioner.auths, [`Bearer ${TOKEN}`], 'the edge authenticates every delegated call');
});

test('the @file placeholder crosses the wire as a name, never as an edge-side path', async (t) => {
  const provisioner = await fakeProvisioner(t, () => ({ stdout: '', stderr: '' }));
  withConfig(t, { role: 'edge', provisionerUrl: provisioner.url, provisionerToken: TOKEN, provisionerTimeoutMs: 300_000 });

  await kubectl(['patch', 'secret', 's', '-n', 'ns', '--type', 'merge', '--patch-file', '@file:patch.json'], undefined, {
    'patch.json': '{"data":{"K":"v"}}',
  });
  const [body] = provisioner.bodies;
  assert.equal(body?.args?.at(-1), '@file:patch.json', 'the placeholder is resolved on the provisioner filesystem, not here');
  assert.deepEqual(body?.files, { 'patch.json': '{"data":{"K":"v"}}' });
  assert.ok(!JSON.stringify(body).includes('/var/folders') && !JSON.stringify(body).includes('/tmp/fleet-'), 'no local temp path leaks into the request');
});

// The reason the provisioner answers 200 with a `failure` string: these two helpers classify
// an outcome by reading the MESSAGE. An HttpError rewrites it, and a release that is gone
// starts reading as an uninstall that failed.
test('a delegated failure keeps its message verbatim, so the sniffs still work', async (t) => {
  const provisioner = await fakeProvisioner(t, (body) => (body.args?.[0] === 'wait'
    ? { failure: 'kubectl wait --for=delete secret/x failed: error: timed out waiting for the condition on secret/x' }
    : { failure: 'helm uninstall x -n ns failed: Error: release: not found' }));
  withConfig(t, { role: 'edge', provisionerUrl: provisioner.url, provisionerToken: TOKEN, provisionerTimeoutMs: 300_000 });

  assert.equal(await waitForGone('secret', 'x', 'ns'), false, 'a delegated timeout must read as not-gone, not throw');
  assert.equal(await helmUninstall('x', 'ns'), false, 'a delegated missing release must read as already-gone');
});

test('an unrelated delegated failure still throws', async (t) => {
  const provisioner = await fakeProvisioner(t, () => ({ failure: 'kubectl apply -f - failed: validation error' }));
  withConfig(t, { role: 'edge', provisionerUrl: provisioner.url, provisionerToken: TOKEN, provisionerTimeoutMs: 300_000 });
  await assert.rejects(() => kubectl(['apply', '-f', '-'], 'kind: Secret'), /validation error/);
});

// --- the provisioner side ---

// A shim on PATH, so the route exercises the real execLocal path without needing a cluster.
async function fakeBin(t: { after: (fn: () => void) => void }, name: string, script: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-roles-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  chmodSync(join(dir, name), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => { process.env.PATH = path; });
}

async function provisionerApp(t: { after: (fn: () => void) => void }) {
  withConfig(t, { role: 'cluster', provisionerToken: TOKEN });
  const app = Fastify();
  await app.register(internalRoutes);
  t.after(() => app.close());
  return app;
}

test('the cluster-exec route rejects before it looks at the command', async (t) => {
  const app = await provisionerApp(t);
  const cases: [string, Record<string, string> | undefined, number, string][] = [
    ['no header', undefined, 401, 'unauthorized'],
    ['wrong scheme', { authorization: `Basic ${TOKEN}` }, 401, 'unauthorized'],
    ['wrong token', { authorization: 'Bearer nope' }, 401, 'unauthorized'],
  ];
  for (const [label, headers, status, reason] of cases) {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/cluster/exec',
      headers: { 'content-type': 'application/json', ...headers },
      payload: JSON.stringify({ cmd: 'kubectl', args: ['get', 'secret', 'x'] }),
    });
    assert.equal(res.statusCode, status, `${label} -> ${status}`);
    assert.deepEqual(res.json(), { error: reason }, `${label} must not echo the payload: it carries tenant manifests`);
  }
});

test('the allowlists bound what a leaked token can run', async (t) => {
  const app = await provisionerApp(t);
  const rejectedCases: [ExecBodyShape, string][] = [
    [{ cmd: 'rm', args: ['-rf', '/'] }, 'binary'],
    [{ cmd: 'bash', args: ['-c', 'kubectl get secret x'] }, 'binary'],
    [{ cmd: 'kubectl', args: ['run', 'x', '--image=evil'] }, 'verb'],
    [{ cmd: 'kubectl', args: ['--kubeconfig', '/etc/hosts', 'get', 'secret', 'x'] }, 'verb'],
    [{ cmd: 'kubectl', args: [] }, 'verb'],
    [{ cmd: 'kubectl', args: ['get', 'secret', { nested: true }] }, 'args'],
    [{ cmd: 'kubectl', args: ['get', 'secret', 'x'], stdin: 42 }, 'stdin'],
    [{ cmd: 'kubectl', args: ['get', 'secret', 'x'], files: { '../escape': 'x' } }, 'file name'],
    [{ cmd: 'kubectl', args: ['get', 'secret', 'x'], files: { 'patch.json': 7 } }, 'file contents'],
    [{ cmd: 'helm', args: ['plugin', 'install', 'evil'] }, 'verb'],
  ];
  for (const [payload, why] of rejectedCases) {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/cluster/exec',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload,
    });
    assert.equal(res.statusCode, 400, `${why}: ${JSON.stringify(payload)}`);
    assert.ok(typeof res.json().error === 'string');
  }
});

test('an allowed command runs and its stdout returns; a non-zero exit returns 200 with the message', async (t) => {
  await fakeBin(t, 'kubectl', 'if [ "$1" = "wait" ]; then printf "error: timed out waiting for the condition\\n" >&2; exit 1; fi; printf \'{"items":[]}\\n\'');
  const app = await provisionerApp(t);
  const ok = await app.inject({
    method: 'POST',
    url: '/internal/cluster/exec',
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: { cmd: 'kubectl', args: ['get', 'secrets', '-A', '-l', 'app=fleet', '-o', 'json'] },
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { stdout: '{"items":[]}\n', stderr: '' });

  const failed = await app.inject({
    method: 'POST',
    url: '/internal/cluster/exec',
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: { cmd: 'kubectl', args: ['wait', '--for=delete', 'namespace/org-x'] },
  });
  // 200, not 500: the caller sniffs "timed out" out of the message, and a non-2xx would
  // arrive as an HttpError whose text never matches.
  assert.equal(failed.statusCode, 200, 'a failed command is a result, not a transport error');
  assert.match(String(failed.json().failure), /error: timed out waiting/);
});

test('a delegated file arrives 0600 and is resolved from the placeholder', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-roles-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = join(dir, 'probe');
  await fakeBin(t, 'kubectl', `while [ $# -gt 0 ]; do if [ "$1" = --patch-file ]; then shift
  stat -c '%a %n' "$1" > '${probe}.stat' 2>/dev/null || stat -f '%Lp %N' "$1" > '${probe}.stat'
  cp "$1" '${probe}.body'
fi; shift; done`);
  const app = await provisionerApp(t);
  const res = await app.inject({
    method: 'POST',
    url: '/internal/cluster/exec',
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: {
      cmd: 'kubectl',
      args: ['patch', 'secret', 's', '-n', 'ns', '--type', 'merge', '--patch-file', '@file:patch.json'],
      files: { 'patch.json': '{"data":{"K":"v"}}' },
    },
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.json()));
  const [mode, file] = readFileSync(`${probe}.stat`, 'utf8').trim().split(' ');
  assert.equal(mode, '600', 'the patch holds a credential');
  assert.equal(readFileSync(`${probe}.body`, 'utf8'), '{"data":{"K":"v"}}');
  assert.ok(file?.startsWith('/'), 'the placeholder became a real path on this filesystem');
  assert.throws(() => statSync(file ?? ''), 'the provisioner unlinks its temp file once the binary is done');
});
