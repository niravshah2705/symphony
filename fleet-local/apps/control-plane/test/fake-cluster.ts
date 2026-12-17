import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Fake kubectl/helm binaries on PATH, so a test can drive the real src/clients/k8s.ts and
// see exactly which cluster commands a step issued — the same trick k8s-patch.test.ts uses
// for the argv. What is under test is the branch, not the binary: "shared mode touches
// nothing" is only a claim until something records what was run.
//
// `resources` keys are `<kind>-<name>` (what `kubectl get <kind> <name>` asks for) and map
// to the JSON body returned; a key that is absent makes the get fail with NotFound, which
// is how getJson reports "absent". `values` is what `helm get values` prints.

export interface FakeCluster {
  /** Every kubectl/helm invocation, in order, as one argv string per line. */
  commands: string[];
  /** Manifests handed to `kubectl apply -f -`, in order (one JSON object per line). */
  applied: string[];
  /** The values document of each `helm upgrade --install -f <file>`, in order. */
  upgrades: Record<string, unknown>[];
  /** Each `kubectl patch --patch-file <file>` as `patch <kind> <name> <body>`, in order. */
  patches: string[];
}

export async function withFakeCluster(
  t: { after: (fn: () => void) => void },
  world: { resources?: Record<string, string>; values?: unknown },
  run: () => Promise<void>,
): Promise<FakeCluster> {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-cluster-'));
  const probe = join(dir, 'probe');
  const resources = join(dir, 'world');
  mkdirSync(resources);
  for (const [key, body] of Object.entries(world.resources ?? {})) {
    writeFileSync(join(resources, key), body);
  }
  writeFileSync(join(dir, 'values.json'), JSON.stringify(world.values ?? {}));

  // The shims embed absolute paths rather than reading env, so a test cannot observe
  // another test's PATH. Each appends one line per call, in the order the step ran them:
  // $RANDOM names would need sorting, and a single append-only log gives ordering for free.
  const kubectl = [
    '#!/bin/sh',
    `printf 'kubectl %s\\n' "$*" >> '${probe}.cmd'`,
    'case "$1" in',
    '  get)',
    // Double quotes here: the world directory is interpolated by Node, but $2/$3 must
    // survive to the shell. A single-quoted path would make every lookup a literal
    // "$2-$3" and turn the whole cluster into "not found".
    `    f="${resources}/$2-$3"`,
    '    if [ -f "$f" ]; then cat "$f"; exit 0; fi',
    '    echo "Error from server (NotFound): $2 not found" >&2',
    '    exit 1;;',
    // One manifest per line: applyManifest sends a single JSON object with no trailing
    // newline, so the log would otherwise concatenate every apply into one unparsable line.
    `  apply) cat >> '${probe}.apply'; printf '\\n' >> '${probe}.apply';;`,
    // One line per patch: `patch <kind> <name> <body>`. src/clients/k8s.ts sends a merge
    // patch through --patch-file, and the body it builds is single-line JSON, so a line per
    // call survives the read back below.
    '  patch)',
    '    prev=""',
    '    body=""',
    '    for a in "$@"; do',
    '      if [ "$prev" = "--patch-file" ]; then body="$(cat "$a")"; fi',
    '      prev="$a"',
    '    done',
    `    printf 'patch %s %s %s\\n' "$2" "$3" "$body" >> '${probe}.patch';;`,
    'esac',
    'exit 0',
  ].join('\n');
  const helm = [
    '#!/bin/sh',
    `printf 'helm %s\\n' "$*" >> '${probe}.cmd'`,
    `if [ "$1" = get ]; then cat '${dir}/values.json'; exit 0; fi`,
    'if [ "$1" = upgrade ]; then',
    '  prev=""',
    '  for a in "$@"; do',
    `    if [ "$prev" = "-f" ]; then cat "$a" | tr -d '\\n' >> '${probe}.upgrades'; printf '\\n' >> '${probe}.upgrades'; fi`,
    '    prev="$a"',
    '  done',
    'fi',
    'exit 0',
  ].join('\n');
  for (const [name, body] of [
    ['kubectl', kubectl],
    ['helm', helm],
  ] as const) {
    const bin = join(dir, name);
    writeFileSync(bin, `${body}\n`, { mode: 0o755 });
    chmodSync(bin, 0o755);
  }

  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PATH = `${dir}:${path}`;
  try {
    await run();
  } finally {
    process.env.PATH = path;
  }

  const lines = (file: string) =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => line.trim() !== '')
      : [];
  return {
    commands: lines(`${probe}.cmd`),
    applied: lines(`${probe}.apply`),
    upgrades: lines(`${probe}.upgrades`).map((line) => JSON.parse(line) as Record<string, unknown>),
    patches: lines(`${probe}.patch`),
  };
}
