#!/usr/bin/env node
// KAgent claude-mem isolation demo (fleet-local kind cluster).
//
// Three KAgents, two substrate environments, one claude-mem service:
//   demo-blue: agents `intake` + `peer`   -> project fleet:demo-blue:custsvc
//   demo-green: agent `outsider`          -> project fleet:demo-green:custsvc
// The guard (fleet-local/deploy/claude-mem/guard.mjs) rewrites args.project on every
// memory call to the pinned project of the caller's token, so isolation is decided
// server-side by the per-namespace Secret, not by prompt discipline.
//
// Checks:
//   1. project keys mintable/verifiable with the cluster's CLAUDE_MEM_GUARD_SECRET;
//   2. per-project download of the claude-mem DB (sqlite in the MCP container);
//   3. display of out/<project>.md files.
//
// Usage:
//   node scripts/kagent-claude-mem-demo.js [--context kind-flexprice-local]
//       [--skip-chat] [--manual-save] [--keep]
//   node scripts/kagent-claude-mem-demo.js --delete
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const DEMO_DIR = path.join(ROOT, 'deploy/kagent/claude-mem-demo');
const OUT_DIR = path.join(DEMO_DIR, 'out');
const GUARD_SRC = path.join(ROOT, 'fleet-local/deploy/claude-mem/guard.mjs');
const CTX = argValue('--context') || process.env.DEMO_KCTX || 'kind-flexprice-local';
const PREFIX = process.env.DEMO_PROJECT_PREFIX || 'fleet';
const PROJECTS = { 'demo-blue': `${PREFIX}:demo-blue:custsvc`, 'demo-green': `${PREFIX}:demo-green:custsvc` };
const CUSTOMER = {
  name: 'Priya Raman',
  email: 'priya@example.com',
  order: 'ORD-4471',
  item: 'blue widget',
  issue: 'refund requested',
};
const INTAKE_MSG =
  `A customer just called. Save these details to your memory with save_memory, exactly: ` +
  `Customer ${CUSTOMER.name}, email ${CUSTOMER.email}, order #${CUSTOMER.order} (${CUSTOMER.item}), ${CUSTOMER.issue}. ` +
  `Then confirm you saved them.`;
const QUERY_MSG =
  `Earlier a colleague may have recorded a customer called ${CUSTOMER.name} ` +
  `(${CUSTOMER.email}). Search your memory and tell me their order id and issue. ` +
  `If your memory has nothing, answer exactly: I have no memory of that customer.`;

const args = new Set(process.argv.slice(2));
const SKIP_CHAT = args.has('--skip-chat');
const MANUAL_SAVE = args.has('--manual-save');
const KEEP = args.has('--keep');
const DELETE = args.has('--delete');

const log = (m) => process.stdout.write(`[demo] ${m}\n`);
const ok = (m) => process.stdout.write(`[demo]   OK  ${m}\n`);
const bad = (m) => process.stdout.write(`[demo]   FAIL ${m}\n`);
const failures = [];
function check(name, cond, detail = '') {
  if (cond) ok(`${name}${detail ? ` — ${detail}` : ''}`);
  else { bad(`${name}${detail ? ` — ${detail}` : ''}`); failures.push(name); }
}

function kc(cmdArgs, { input, encoding = 'utf8' } = {}) {
  const res = spawnSync('kubectl', ['--context', CTX, ...cmdArgs], { input, encoding });
  return { status: res.status, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() };
}
function kcOk(cmdArgs, opts) {
  const r = kc(cmdArgs, opts);
  if (r.status !== 0) throw new Error(`kubectl ${cmdArgs.join(' ')}: ${r.stderr || r.status}`);
  return r;
}
function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const mintedTokens = {};

async function waitForPort(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); res(); });
      s.once('error', () => res());
    });
    const probe = await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); res(true); });
      s.once('error', () => res(false));
    });
    if (probe) return true;
  }
  return false;
}

function startPortForward(ns, svc, local, remote) {
  const child = spawn('kubectl', ['--context', CTX, '-n', ns, 'port-forward', `svc/${svc}`, `${local}:${remote}`], { stdio: 'ignore' });
  return { child, local };
}

// ---------------------------------------------------------------- MCP client
function sseOrJson(text) {
  for (const line of text.split('\n')) {
    if (line.startsWith('data:')) {
      try { return JSON.parse(line.slice(5).trim()); } catch { /* keep scanning */ }
    }
  }
  try { return JSON.parse(text); } catch { return null; }
}

async function mcpOpen(baseUrl, bearer) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const init = await fetch(`${baseUrl}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'kagent-claude-mem-demo', version: '1.0.0' } } }),
  });
  if (!init.ok) throw new Error(`MCP initialize -> HTTP ${init.status}: ${(await init.text()).slice(0, 200)}`);
  const sid = init.headers.get('mcp-session-id');
  await init.text();
  const call = async (method, params, id) => {
    const h = { ...headers };
    if (sid) h['mcp-session-id'] = sid;
    const r = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: id ?? 1, method, params }) });
    const msg = sseOrJson(await r.text());
    if (msg?.error) throw new Error(`${method}: ${JSON.stringify(msg.error).slice(0, 300)}`);
    return msg?.result;
  };
  await call('notifications/initialized', {}, undefined).catch(() => undefined);
  const tools = await call('tools/list', {}).catch(() => ({ tools: [] }));
  return { call, tools: (tools.tools || []).map((t) => t.name) };
}

const toolText = (result) => (result?.content || []).map((c) => c.text || '').join('\n');

// ----------------------------------------------------------- trusted-proxy JWT
async function userEmail() {
  const pw = Buffer.from(kcOk(['-n', 'flexprice', 'get', 'secret', 'flexprice-postgresql', '-o', 'jsonpath={.data.password}']).stdout, 'base64').toString('utf8');
  const r = kc(['-n', 'flexprice', 'exec', '-i', 'flexprice-postgresql-0', '--', 'env', `PGPASSWORD=${pw}`,
    'psql', '-U', 'flexprice', '-d', 'fleet_control', '-tAc', 'select email from users limit 1;'], { input: '' });
  const email = (r.stdout || '').trim().split('\n')[0];
  return email || 'demo@fleet.local';
}

function trustedProxyJwt(email) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  // trusted-proxy mode does NOT verify signatures; the :8083 NetworkPolicy is the
  // control (same construction as fleet-local/scripts/fixes/t28-claude-harness-probe.sh).
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: 'https://accounts.google.com', aud: 'kagent', sub: 'demo', email, exp: Math.floor(Date.now() / 1000) + 3600 })}.${b64({ sig: 'unsigned-trusted-proxy' })}`;
}

async function chatWithAgent(ns, agent, message, jwt, timeoutMs) {
  const url = `http://127.0.0.1:18083/agents/${ns}/${agent}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json', 'a2a-version': '1.0', accept: 'text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendStreamingMessage', params: { message: { messageId: `demo-${Date.now()}`, role: 'ROLE_USER', parts: [{ text: message }] } } }),
  });
  if (!res.ok) throw new Error(`A2A ${ns}/${agent} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let text = '';
  let state = '';
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() > until) throw new Error(`A2A ${ns}/${agent}: timed out after ${timeoutMs / 1000}s (state=${state})`);
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const blk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = blk.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (!data) continue;
      let env; try { env = JSON.parse(data); } catch { continue; }
      if (env.error) throw new Error(`A2A ${ns}/${agent}: ${JSON.stringify(env.error).slice(0, 300)}`);
      const r = env.result ?? {};
      const task = r.task ?? r.statusUpdate ?? r.artifactUpdate ?? {};
      for (const a of task.artifacts ?? []) for (const p of a.parts ?? []) if (p.text) text += p.text;
      if (r.artifactUpdate?.artifact) for (const p of r.artifactUpdate.artifact.parts ?? []) if (p.text) text += p.text;
      state = String(task.status?.state ?? r.statusUpdate?.status?.state ?? state);
      if (state.includes('COMPLETED')) return { text, state };
      if (/FAILED|REJECTED|CANCELED/.test(state)) throw new Error(`A2A ${ns}/${agent}: ${state} ${JSON.stringify(task.status ?? {}).slice(0, 300)}`);
    }
  }
  return { text, state };
}

// The free OpenRouter model behind LiteLLM rate-limits hard (429) when three agents
// chat back to back; each chat is a handful of model calls, so pause + retry.
async function chatWithRetry(ns, agent, msg, jwt, timeoutMs, tries = 4) {
  for (let i = 0; ; i += 1) {
    try {
      return await chatWithAgent(ns, agent, msg, jwt, timeoutMs);
    } catch (err) {
      if (i >= tries - 1 || !/429|Too Many Requests|rate.?limit/i.test(String(err.message))) throw err;
      log(`  ${ns}/${agent} rate-limited by the model gateway — retrying in 30s (${i + 1}/${tries - 1})`);
      await new Promise((r) => setTimeout(r, 30000));
    }
  }
}

// ------------------------------------------------------------------- guard ops
async function loadGuard() {
  return import(pathToFileURL(GUARD_SRC).href);
}

function guardSecret() {
  return Buffer.from(kcOk(['-n', 'claude-mem', 'get', 'secret', 'claude-mem-guard-keys', '-o', 'jsonpath={.data.CLAUDE_MEM_GUARD_SECRET}']).stdout, 'base64').toString('utf8');
}

// -------------------------------------------------------------- export helpers
function sqliteQuery(sql) {
  const r = kc(['-n', 'claude-mem', 'exec', 'deploy/claude-mem', '-c', 'claude-mem', '--',
    'sqlite3', '-readonly', '-json', '/data/claude-mem.db', sql]);
  if (r.status !== 0) throw new Error(`sqlite: ${r.stderr.slice(0, 300)}`);
  if (!r.stdout) return [];
  try { return JSON.parse(r.stdout); } catch { return []; }
}

function renderMd(project, rows) {
  const lines = [
    `# claude-mem export — ${project}`,
    '',
    `Exported: ${new Date().toISOString()}`,
    '',
    `## Saved memories / observations (${rows.length})`,
    '',
  ];
  if (!rows.length) lines.push('_No rows stored under this project key._');
  for (const r of rows) {
    lines.push(`### #${r.id} — ${r.title || '(untitled)'} \`${r.type}\` — ${r.created_at}`);
    if (r.text) lines.push('', r.text.trim());
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

const slug = (project) => project.replace(/[^A-Za-z0-9._-]+/g, '-');

function containsCustomerFacts(text) {
  const t = String(text || '');
  return t.includes(CUSTOMER.email) || t.includes(CUSTOMER.order) || t.toLowerCase().includes(CUSTOMER.name.toLowerCase());
}

// ---------------------------------------------------------------------- steps
async function preflight() {
  log('Step 0 — preflight');
  const ctxs = kc(['config', 'get-contexts', '-o', 'name']).stdout.split('\n').map((s) => s.trim());
  check('kubectl context exists', ctxs.includes(CTX), CTX);
  const guard = kc(['-n', 'claude-mem', 'get', 'pod', '-l', 'app=claude-mem', '-o', 'jsonpath={.items[0].status.conditions[?(@.type=="Ready")].status}']);
  check('claude-mem pod ready', guard.stdout === 'True');
  kcOk(['-n', 'claude-mem', 'get', 'secret', 'claude-mem-guard-keys']);
  ok('secret/claude-mem-guard-keys present');
  const ctr = kc(['-n', 'kagent', 'get', 'deploy', 'kagent-controller', '-o', 'jsonpath={.status.readyReplicas}']);
  check('kagent-controller ready', Number(ctr.stdout) >= 1);
  return failures.length === 0;
}

async function checkProjectKeys(guard, secret) {
  log('Step 1 — CHECK 1: project keys mint + verify round-trip');
  for (const [env, project] of Object.entries(PROJECTS)) {
    const token = guard.mintGuardToken({ sub: `kagent-demo-${env}`, project }, secret, { ttlSeconds: 86400 });
    const v = guard.verifyGuardToken(token, secret);
    check(`project key ${project}`, v.ok === true && v.project === project, v.ok ? `verify ok, sig ${token.length} chars` : `verify failed: ${v.reason}`);
    fs.writeFileSync(path.join(OUT_DIR, `${slug(project)}.token`), token);
  }
  const wrong = guard.verifyGuardToken(guard.mintGuardToken({ sub: 'x', project: PROJECTS['demo-blue'] }, 'a'.repeat(40)), secret);
  check('foreign-signed token rejected', wrong.ok === false, `reason=${wrong.reason}`);
  return failures.length === 0;
}

async function applyEnvs() {
  log('Step 2 — substrate environments');
  kcOk(['apply', '-f', path.join(DEMO_DIR, 'envs.yaml')]);
  ok('namespaces + WorkerPools applied');
  // atespace registration: read-modify-write the WHOLE policy list (the credential
  // provider replaces it wholesale — fleet-local/apps/control-plane/src/clients/substratePolicy.ts).
  const raw = kcOk(['-n', 'ate-system', 'get', 'cm', 'k8s-credential-provider-namespace-policy', '-o', 'jsonpath={.data.namespace-policy\\.yaml}']).stdout.trim();
  let policies;
  if (raw.startsWith('{')) policies = JSON.parse(raw).policies ?? [];
  else if (raw.startsWith('policies:')) policies = JSON.parse(/^policies:\s*(\[[\s\S]*\])$/.exec(raw)[1]);
  else throw new Error(`namespace-policy.yaml in an unreadable shape: ${raw.slice(0, 40)}`);
  let added = 0;
  for (const ns of Object.keys(PROJECTS)) {
    if (!policies.some((p) => p.atespace === ns)) { policies.push({ atespace: ns, allowedNamespaces: [ns] }); added += 1; }
  }
  if (added) {
    const patch = { data: { 'namespace-policy.yaml': `${JSON.stringify({ policies })}\n` } };
    fs.writeFileSync('/tmp/demo-polpatch.json', JSON.stringify(patch));
    kcOk(['-n', 'ate-system', 'patch', 'cm', 'k8s-credential-provider-namespace-policy', '--type', 'merge', '--patch-file', '/tmp/demo-polpatch.json']);
    // The provider loads namespace-policy.yaml only at startup; without this restart a
    // newly-registered atespace keeps getting "credential request denied" and the agent's
    // model call surfaces as a 403 from LiteLLM.
    kcOk(['-n', 'ate-system', 'rollout', 'restart', 'deploy/k8s-credential-provider']);
    kcOk(['-n', 'ate-system', 'rollout', 'status', 'deploy/k8s-credential-provider', '--timeout', '120s']);
    ok('credential provider restarted to load the new policy');
  }
  ok(`namespace-policy: ${added} entries added, ${policies.length} total`);
  // Secret materials: guard tokens (minted fresh each run, 24h) + the LiteLLM key the
  // ModelConfig dials (copied from the kagent namespace, same master key the live
  // in-cluster models use).
  const guard = await loadGuard();
  const secret = guardSecret();
  const litellm = kc(['-n', 'kagent', 'get', 'secret', 'litellm-secrets', '-o', 'yaml']);
  if (litellm.status !== 0) { check('secret/kagent/litellm-secrets exists', false, litellm.stderr.slice(0, 120)); return; }
  for (const [env, project] of Object.entries(PROJECTS)) {
    const token = guard.mintGuardToken({ sub: `kagent-demo-${env}`, project }, secret, { ttlSeconds: 86400 });
    mintedTokens[env] = token;
    const gen = kc(['-n', env, 'create', 'secret', 'generic', 'mem-guard-token', '--from-literal=MEMORY_GUARD_TOKEN=' + token, '--dry-run=client', '-o', 'yaml']);
    kcOk(['apply', '-f', '-'], { input: gen.stdout });
    const copy = litellm.stdout
      .split('\n')
      .filter((l) => !/^\s*(namespace|resourceVersion|uid|creationTimestamp|managedFields):/.test(l) && !/^\s+namespace: /.test(l))
      .join('\n')
      .replace(/(^\s+name: litellm-secrets\s*$)/m, `$1\n  namespace: ${env}`);
    kcOk(['apply', '-f', '-'], { input: copy });
  }
  ok('mem-guard-token + litellm-secrets staged in both envs');
}

async function applyAgents() {
  log('Step 3 — KAgent CR sets');
  kcOk(['apply', '-f', path.join(DEMO_DIR, 'agents-blue.yaml')]);
  kcOk(['apply', '-f', path.join(DEMO_DIR, 'agents-green.yaml')]);
  // Measured on this cluster (kagent 1.0.0 + agentgateway v1.7.0): a Secret-backed
  // headersFrom is documented as "injected by the egress gateway", but actor-originated
  // tools/call arrive with NO authorization header (guard log: 1394 unauthenticated
  // rejects, 0 allows). Inline the freshly minted token as a literal header value
  // instead; it stays 24h-scoped and project-pinned by the guard itself.
  for (const env of Object.keys(PROJECTS)) {
    kcOk(['-n', env, 'patch', 'remotemcpserver', 'mcp-claude-mem', '--type', 'json', '-p', JSON.stringify([
      { op: 'replace', path: '/spec/headersFrom/0', value: { name: 'authorization', value: `Bearer ${mintedTokens[env]}` } },
    ])]);
  }
  ok('3 agents applied (intake+peer in demo-blue, outsider in demo-green); guard tokens inlined into both RemoteMCPServers');
  for (const ns of Object.keys(PROJECTS)) {
    for (const agent of ns === 'demo-blue' ? ['intake', 'peer'] : ['outsider']) {
      const res = kc(['-n', ns, 'wait', '--for=condition=Ready', `agent/${agent}`, '--timeout=420s']);
      check(`agent ${ns}/${agent} Ready`, res.status === 0, res.stderr.slice(0, 120));
    }
    const mcp = kc(['-n', ns, 'get', 'remotemcpserver', 'mcp-claude-mem', '-o', 'jsonpath={.status.conditions[?(@.type=="Accepted")].message}']);
    ok(`mcp-claude-mem discovery: ${mcp.stdout || 'n/a'}`);
  }
  return failures.length === 0;
}

async function chatPhase() {
  log('Step 4 — chat: intake writes, peer recalls, outsider must not');
  const pf = startPortForward('kagent', 'kagent-controller', 18083, 8083);
  if (!(await waitForPort(18083))) throw new Error('kagent-controller port-forward never came up');
  try {
    const jwt = trustedProxyJwt(await userEmail());
    const opts = { timeoutMs: Number(process.env.DEMO_CHAT_TIMEOUT_MS || 300000) };
    const intake = await chatWithRetry('demo-blue', 'intake', INTAKE_MSG, jwt, opts.timeoutMs);
    log(`intake replied: ${intake.text.slice(0, 140).replace(/\n/g, ' ')}`);
    if (MANUAL_SAVE || !containsCustomerFacts(await blueRowsText())) {
      log('agent-driven save not visible yet — writing via the guard with the BLUE token');
      await guardSave('demo-blue');
    }
    const peer = await chatWithRetry('demo-blue', 'peer', QUERY_MSG, jwt, opts.timeoutMs);
    log(`peer replied: ${peer.text.slice(0, 160).replace(/\n/g, ' ')}`);
    check('peer (same env) recalls the customer', containsCustomerFacts(peer.text));
    const outsider = await chatWithRetry('demo-green', 'outsider', QUERY_MSG, jwt, opts.timeoutMs);
    log(`outsider replied: ${outsider.text.slice(0, 160).replace(/\n/g, ' ')}`);
    check('outsider (other substrate env) does NOT recall', !containsCustomerFacts(outsider.text));
  } finally {
    pf.child.kill();
  }
}

async function blueRowsText() {
  const rows = sqliteQuery(`SELECT text FROM observations WHERE project='${PROJECTS['demo-blue']}' ORDER BY created_at_epoch DESC LIMIT 5;`);
  return rows.map((r) => r.text || '').join('\n');
}

async function guardSave(env) {
  const project = PROJECTS[env];
  const token = fs.readFileSync(path.join(OUT_DIR, `${slug(project)}.token`), 'utf8').trim();
  const pf = startPortForward('claude-mem', 'claude-mem', 13124, 3124);
  if (!(await waitForPort(13124))) throw new Error('claude-mem guard port-forward never came up');
  try {
    const mcp = await mcpOpen('http://127.0.0.1:13124', token);
    const res = await mcp.call('tools/call', { name: 'save_memory', arguments: {
      title: `Customer ${CUSTOMER.name} refund request`,
      text: `Customer ${CUSTOMER.name}, email ${CUSTOMER.email}, order #${CUSTOMER.order} (${CUSTOMER.item}), ${CUSTOMER.issue}.`,
      project: 'fleet:IGNORED-MUST-BE-REWRITTEN',
    } });
    const txt = toolText(res);
    check(`guard save into ${project}`, /Saved memory/.test(txt), txt.slice(0, 100));
    check('guard rewrote the caller-supplied project', txt.includes(project), txt.slice(0, 120));
  } finally {
    pf.child.kill();
  }
}

async function exportPhase() {
  log('Step 5 — CHECK 2 + 3: download per project, write + display md');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tables = sqliteQuery(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('observations','sdk_sessions','user_prompts');`).map((r) => r.name);
  check('claude-mem DB reachable via MCP container (sqlite3)', tables.length > 0, tables.join(','));
  for (const [env, project] of Object.entries(PROJECTS)) {
    const rows = sqliteQuery(`SELECT id, title, type, text, created_at FROM observations WHERE project='${project}' ORDER BY created_at_epoch;`);
    const md = renderMd(project, rows);
    const file = path.join(OUT_DIR, `${slug(project)}.md`);
    fs.writeFileSync(file, md);
    ok(`${env}: ${rows.length} row(s) -> ${path.relative(ROOT, file)}`);
    if (env === 'demo-blue') check('blue export contains the customer facts', containsCustomerFacts(md));
    if (env === 'demo-green') check('green export holds no blue customer facts', !containsCustomerFacts(md));
  }
  process.stdout.write('\n');
  for (const f of fs.readdirSync(OUT_DIR).filter((n) => n.endsWith('.md'))) {
    process.stdout.write(`================ ${f} ================\n`);
    process.stdout.write(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'));
  }
}

async function teardown() {
  log('Teardown — removing the demo (namespaces, CRs, policy entries, out/)');
  for (const ns of Object.keys(PROJECTS)) {
    kc(['delete', 'namespace', ns, '--wait=false']);
    // A follow-up run applies into these names: without this wait it hits
    // "namespace is being terminated" Forbidden errors on the fresh objects.
    kc(['wait', '--for=delete', 'namespace/' + ns, '--timeout=300s']);
  }
  const raw = kc(['-n', 'ate-system', 'get', 'cm', 'k8s-credential-provider-namespace-policy', '-o', 'jsonpath={.data.namespace-policy\\.yaml}']).stdout.trim();
  if (raw) {
    let policies;
    if (raw.startsWith('{')) policies = JSON.parse(raw).policies ?? [];
    else policies = JSON.parse(/^policies:\s*(\[[\s\S]*\])$/.exec(raw)[1]);
    const kept = policies.filter((p) => !Object.keys(PROJECTS).includes(p.atespace));
    if (kept.length !== policies.length) {
      fs.writeFileSync('/tmp/demo-polpatch.json', JSON.stringify({ data: { 'namespace-policy.yaml': `${JSON.stringify({ policies: kept })}\n` } }));
      kc(['-n', 'ate-system', 'patch', 'cm', 'k8s-credential-provider-namespace-policy', '--type', 'merge', '--patch-file', '/tmp/demo-polpatch.json']);
    }
  }
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  ok('demo removed');
}

async function main() {
  if (!fs.existsSync(GUARD_SRC)) { bad(`guard source missing: ${GUARD_SRC}`); process.exit(1); }
  if (DELETE) return teardown().then(finish);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!(await preflight())) return finish();
  const guard = await loadGuard();
  if (!(await checkProjectKeys(guard, guardSecret()))) return finish();
  await applyEnvs();
  if (!(await applyAgents())) return finish();
  if (!SKIP_CHAT) await chatPhase();
  else log('Step 4 skipped (--skip-chat); writing memory directly through the guard');
  if (SKIP_CHAT || MANUAL_SAVE) await guardSave('demo-blue');
  await exportPhase();
  if (!KEEP) log('leaving resources up; re-run with --delete to tear down');
  return finish();
}

module.exports = { PROJECTS, CUSTOMER, slug, renderMd, containsCustomerFacts, trustedProxyJwt, memoryProjectKey: (env) => PROJECTS[env] };

if (require.main === module) {
  main().catch((err) => { console.error(`[demo] ERROR: ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n') : err}`); process.exitCode = 1; finish(true); });
}

function finish(erred = false) {
  const n = failures.length;
  process.stdout.write(`\n[demo] ${n === 0 && !erred ? 'DEMO OK' : `DEMO FAILED (${n} check(s)${erred ? ' + error' : ''})`}\n`);
  process.exit(n === 0 && !erred ? 0 : 1);
}
