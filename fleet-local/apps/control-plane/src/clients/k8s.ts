import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.ts';
import { holdsClusterAccess } from '../roles.ts';
import { fetchJson } from './http.ts';

// Thin, injection-safe wrappers around the helm/kubectl binaries bundled in the
// BFF image. Arguments are passed as an array (no shell), so tenant-derived names
// never become shell metacharacters. Manifests go in over stdin.
//
// Under role=edge these same wrappers cross the network instead of the process boundary. The
// chokepoint is the point: `run()` is the only place a binary is invoked, so the twelve modules
// importing this file keep their exact call sites when the BFF moves to Cloud Run. A
// per-function delegation shim would have to be written, reviewed and kept in sync sixteen
// times, and the drift would surface as the one onboarding step that still tried to exec.

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  stdin?: string;
  // Bytes that must reach the binary as a FILE rather than as an argument: `kubectl patch` has
  // no stdin form, and run() echoes argv on failure, so a credential passed as an argument is a
  // credential in a log line. Keys are names the args refer to as `@file:<name>`; each value is
  // written 0600 next to the invocation and the placeholder replaced with its real path — on the
  // provisioner's filesystem when the call is delegated, which is why it cannot be a path here.
  files?: Record<string, string>;
}

const FILE_ARG = '@file:';
// A name, not a path: `/` and `..` would let a delegated request write outside the temp dir.
const FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function assertFileNames(files: Record<string, string>): void {
  for (const name of Object.keys(files)) {
    if (!FILE_NAME.test(name)) throw new Error(`invalid cluster file name "${name}"`);
  }
}

function resolveArgs(args: string[], dir: string): string[] {
  return args.map((arg) => (arg.startsWith(FILE_ARG) ? join(dir, arg.slice(FILE_ARG.length)) : arg));
}

// The failure text is built here, on both paths, in one shape: `waitForGone` sniffs "timed out"
// and `helmUninstall` sniffs "release: not found" out of the message. Wrapping a delegated
// failure in an HttpError turns those sniffs into silent misclassifications — a release that is
// gone reads as an uninstall failure, and a namespace that finished deleting reads as a
// namespace that did not — so the provisioner answers 200 and carries this string instead.
function execFailure(cmd: string, args: string[], stderr: string, cause?: string): Error {
  return new Error(`${cmd} ${args.join(' ')} failed: ${stderr || cause || 'unknown error'}`);
}

async function execLocal(cmd: string, args: string[], opts: RunOptions): Promise<RunResult> {
  let dir: string | undefined;
  if (opts.files) {
    assertFileNames(opts.files);
    dir = mkdtempSync(join(tmpdir(), 'fleet-'));
    for (const [name, contents] of Object.entries(opts.files)) {
      writeFileSync(join(dir, name), contents, { mode: 0o600 });
    }
    args = resolveArgs(args, dir);
  }
  try {
    return await new Promise<RunResult>((resolve, reject) => {
      const child = execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(execFailure(cmd, args, stderr, err.message));
          return;
        }
        resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      });
      if (opts.stdin !== undefined && child.stdin) {
        child.stdin.write(opts.stdin);
        child.stdin.end();
      }
    });
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

interface ExecResponse {
  stdout?: string;
  stderr?: string;
  failure?: string;
}

async function execRemote(cmd: string, args: string[], opts: RunOptions): Promise<RunResult> {
  if (opts.files) assertFileNames(opts.files);
  const url = `${config.provisionerUrl.replace(/\/+$/, '')}/internal/cluster/exec`;
  const res = await fetchJson<ExecResponse>(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.provisionerToken}` },
    body: { cmd, args, stdin: opts.stdin, files: opts.files },
    timeoutMs: config.provisionerTimeoutMs,
  });
  if (res.failure) throw new Error(res.failure);
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return holdsClusterAccess(config.role) ? execLocal(cmd, args, opts) : execRemote(cmd, args, opts);
}

export const kubectl = (args: string[], stdin?: string, files?: Record<string, string>) =>
  run('kubectl', args, { stdin, files });
export const helm = (args: string[], stdin?: string, files?: Record<string, string>) =>
  run('helm', args, { stdin, files });

export async function applyManifest(yaml: string): Promise<void> {
  await kubectl(['apply', '-f', '-'], yaml);
}

export async function getJson<T = unknown>(kind: string, name: string, namespace?: string): Promise<T | undefined> {
  const args = ['get', kind, name, '-o', 'json'];
  if (namespace) args.push('-n', namespace);
  try {
    const { stdout } = await kubectl(args);
    return JSON.parse(stdout) as T;
  } catch {
    return undefined;
  }
}

// Does this Secret actually carry a key with a non-empty value? A render that names a
// Secret key the Secret does not hold produces an EgressPolicy substituting an empty
// Authorization header, and nothing downstream says which key was missing — so the
// renderer is given the fact rather than the hope. Presence only: the value is read no
// further and never returned.
export async function secretHasKey(name: string, namespace: string, key: string): Promise<boolean> {
  const secret = await getJson<{ data?: Record<string, string> }>('secret', name, namespace);
  const encoded = secret?.data?.[key];
  if (!encoded) return false;
  try {
    return Buffer.from(encoded, 'base64').toString('utf8').trim() !== '';
  } catch {
    return false;
  }
}

// The decoded value of one Secret key, or undefined when the Secret or the key is absent.
// `secretHasKey` above answers presence without reading; this one is for the case where the
// bytes are actually needed — currently only the OpenRouter management key, which the BFF
// holds in-process for the duration of a mint and then drops. Callers must not log the
// result or place it in a response: it is the raw vendor credential.
export async function secretValue(name: string, namespace: string, key: string): Promise<string | undefined> {
  const secret = await getJson<{ data?: Record<string, string> }>('secret', name, namespace);
  const encoded = secret?.data?.[key];
  if (!encoded) return undefined;
  try {
    const value = Buffer.from(encoded, 'base64').toString('utf8').trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

// Every object of a kind across all namespaces, filtered by label. The reader that
// needs cluster-wide state (which tenants exist, from their own labelled Secrets)
// must not have to know a namespace list, and `getJson` above is single-object only.
export async function listJson<T = unknown>(kind: string, labelSelector: string): Promise<T[]> {
  try {
    const { stdout } = await kubectl(['get', kind, '-A', '-l', labelSelector, '-o', 'json']);
    const parsed = JSON.parse(stdout) as { items?: T[] };
    return parsed.items ?? [];
  } catch {
    return [];
  }
}

// Every object of a kind in one namespace. `listJson` above spans the cluster by
// label; the reader of a tenant's own CRs (which templates, which MCP servers) is
// already scoped by the namespace the project row names, and needs no label.
// Absence reads as empty, never as an error: a cluster this BFF cannot reach is a
// capability list of nothing, not a failed request.
export async function listInNamespace<T = unknown>(kind: string, namespace: string): Promise<T[]> {
  try {
    const { stdout } = await kubectl(['get', kind, '-n', namespace, '-o', 'json']);
    const parsed = JSON.parse(stdout) as { items?: T[] };
    return parsed.items ?? [];
  } catch {
    return [];
  }
}

// Merge-patch a Secret's data and annotations. applyManifest is deliberately not
// used for this: `kubectl apply -f` submits a whole object, so a manifest that
// lists two keys silently deletes every other key in the Secret — including the
// LiteLLM virtual key the tenant cannot function without.
//
// The patch goes through a 0600 temp file rather than stdin: `kubectl patch` has no
// stdin form (`-p` would put the credential in argv, and run() echoes the argv on
// failure), and `--patch-file /dev/stdin` cannot work here — kubectl *opens* the
// path, and reopening Node's stdio socketpair fails with ENXIO ("unable to read
// patch file: no such device or address"), which is how this was found. A file keeps
// the value out of argv and out of every log line, and it is unlinked in finally.
export async function patchSecret(
  name: string,
  namespace: string,
  patch: { data?: Record<string, string | null>; annotations?: Record<string, string> },
): Promise<void> {
  const body: Record<string, unknown> = {};
  if (patch.data) body.data = patch.data;
  if (patch.annotations) body.metadata = { annotations: patch.annotations };
  await kubectl(
    ['patch', 'secret', name, '-n', namespace, '--type', 'merge', '--patch-file', `${FILE_ARG}patch.json`],
    undefined,
    { 'patch.json': JSON.stringify(body) },
  );
}

// Remove keys from a Secret, leaving every other key alone. The BYOK migration needs this: once a
// tenant's OpenRouter key lives in the proxy's credential store, the Secret copy is a second place
// holding one credential — two rotation paths and no audit trail, which is the invariant this
// feature had violated. A JSON merge patch deletes a key by setting it to null, and it is the same
// 0600 temp-file path as the write above, so nothing about the value changes here.
export async function secretPruneKeys(name: string, namespace: string, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await patchSecret(name, namespace, { data: Object.fromEntries(keys.map((key) => [key, null])) });
}

export async function labelResource(
  kind: string,
  name: string,
  namespace: string,
  labels: Record<string, string>,
): Promise<void> {
  const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
  await kubectl(['label', kind, name, '-n', namespace, '--overwrite', ...pairs]);
}

// --- teardown ---
//
// Every delete here is written to be safe to retry, because the offboarding machine
// resumes at the first step that did not report done — and a step that reported
// done before the process died may still be re-run by an operator. "--gone is
// already what we wanted" is the whole idempotency story.

export async function deleteResource(kind: string, name: string, namespace?: string): Promise<void> {
  const args = ['delete', kind, name, '--ignore-not-found=true'];
  if (namespace) args.push('-n', namespace);
  await kubectl(args);
}

export async function deleteAll(kind: string, namespace: string, labelSelector: string): Promise<void> {
  await kubectl(['delete', kind, '-n', namespace, '-l', labelSelector, '--ignore-not-found=true']);
}

// True when the resource is absent. A timeout is reported as false rather than
// thrown: a namespace stuck in Terminating is a fact the caller has to see, and
// the machine must not wedge on it.
export async function waitForGone(
  kind: string,
  name: string,
  namespace?: string,
  timeoutSeconds = 120,
): Promise<boolean> {
  const args = ['wait', '--for=delete', `${kind}/${name}`, `--timeout=${timeoutSeconds}s`];
  if (namespace) args.push('-n', namespace);
  try {
    await kubectl(args);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/^error: timed out/.test(message) || message.includes('timed out')) return false;
    throw err;
  }
}

// Returns false when the release was already gone, so the caller can record which
// of the two it did. Anything else (a helm failure, not a missing release) throws.
export async function helmUninstall(release: string, namespace: string): Promise<boolean> {
  try {
    await helm(['uninstall', release, '-n', namespace]);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isMissingRelease(message)) return false;
    throw err;
  }
}

export function isMissingRelease(message: string): boolean {
  return /release: not found|not found|Error: uninstall: Release not loaded/i.test(message);
}

// helm upgrade --install with --wait=false; callers poll readiness explicitly so a
// slow tenant render never blocks the onboarding machine's retry budget. Nested
// values go through a temp JSON file (-f), which helm accepts verbatim.
export async function helmUpgradeInstall(opts: {
  release: string;
  chart: string;
  namespace: string;
  values?: Record<string, unknown>;
  version?: string;
  reuseValues?: boolean;
}): Promise<void> {
  const args = ['upgrade', '--install', opts.release, opts.chart, '-n', opts.namespace, '--wait=false'];
  if (opts.version) args.push('--version', opts.version);
  if (opts.reuseValues) args.push('--reuse-values');
  if (!opts.values) {
    await helm(args);
    return;
  }
  args.push('-f', `${FILE_ARG}values.json`);
  await helm(args, undefined, { 'values.json': JSON.stringify(opts.values) });
}

// Current user-supplied values of a release (for read-modify-write patches such
// as appending a substrate credentialProvider.namespacePolicy). A release with no
// user values prints the literal `null`, which JSON.parse hands back as null and
// every property read then throws on — the normalisation belongs here, at the one
// place that knows the wire format.
export async function helmGetValues(release: string, namespace: string): Promise<Record<string, unknown>> {
  const { stdout } = await helm(['get', 'values', release, '-n', namespace, '-o', 'json']);
  return (JSON.parse(stdout || '{}') ?? {}) as Record<string, unknown>;
}

export async function waitForReady(kind: string, name: string, namespace: string, timeoutSeconds = 120): Promise<void> {
  await kubectl([
    'wait',
    `--for=condition=Ready`,
    `${kind}/${name}`,
    '-n',
    namespace,
    `--timeout=${timeoutSeconds}s`,
  ]);
}