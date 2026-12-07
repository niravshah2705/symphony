import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { config } from '../config.ts';
import { run } from '../clients/k8s.ts';

// The cluster leg of a split control plane: the hosted BFF (role=edge) holds no kube
// credential at all and asks this endpoint to invoke a binary on its behalf. It is therefore
// the highest-privilege route in the system — it runs as a ServiceAccount that can create,
// patch and delete tenant objects — so it is guarded three ways rather than one:
//
//   1. a bearer token, compared without leaking its length or contents through timing;
//   2. an allowlist of binaries, so the body is not a general `exec`;
//   3. an allowlist of the first argument of each binary, so a leaked token buys the verbs
//      this BFF actually uses and not `kubectl run`/`--kubeconfig`/`helm plugin`.
//
// The verb list is derived from src/clients/k8s.ts, which is the only caller. When a new
// helper is added there, it lands here too — and that coupling is the point: it is short
// enough to read, unlike a cluster-admin SA whose reach is decided by nothing.

const ALLOWED_CMDS: Record<string, readonly string[]> = {
  kubectl: ['apply', 'get', 'patch', 'label', 'delete', 'wait'],
  helm: ['upgrade', 'get', 'uninstall'],
};

// A name, not a path — mirrored from clients/k8s.ts, where `@file:<name>` placeholders in argv
// are replaced by paths inside this process's own temp dir. The two lists must agree or a
// delegated patch fails validation on one side only, which reads as a broken rotation loop
// rather than as a contract mismatch.
const FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

interface ExecBody {
  cmd?: unknown;
  args?: unknown;
  stdin?: unknown;
  files?: unknown;
}

// Hashed before comparing so an absent or short token costs the same time as a long one:
// timingSafeEqual throws on unequal lengths, and the usual `if (len !== len) return false`
// shortcut tells an attacker how many characters they have right.
function tokenAccepted(header: string | undefined): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const presented = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(config.provisionerToken).digest();
  return timingSafeEqual(presented, expected);
}

// reason names the rule, never the value: the body carries tenant manifests and Secret bytes,
// and a validation error that echoes them would put them in the access log.
function rejected(reply: FastifyReply, status: number, reason: string) {
  return reply.code(status).send({ error: reason });
}

export async function internalRoutes(app: FastifyInstance): Promise<void> {
  app.post('/internal/cluster/exec', async (request, reply) => {
    if (!tokenAccepted(request.headers.authorization)) {
      return rejected(reply, 401, 'unauthorized');
    }
    const body = (request.body ?? {}) as ExecBody;
    // hasOwn rather than a truthy lookup: ALLOWED_CMDS['constructor'] is the Object
    // constructor, and a guard that reads that as a verb list throws instead of rejecting.
    const cmd = typeof body.cmd === 'string' && Object.hasOwn(ALLOWED_CMDS, body.cmd) ? body.cmd : undefined;
    const verbs = cmd ? ALLOWED_CMDS[cmd] : undefined;
    if (!cmd || !verbs) {
      return rejected(reply, 400, 'cmd must be kubectl or helm');
    }
    if (!Array.isArray(body.args) || body.args.some((a) => typeof a !== 'string')) {
      return rejected(reply, 400, 'args must be an array of strings');
    }
    const args = body.args as string[];
    const verb = args[0];
    if (typeof verb !== 'string' || !verbs.includes(verb)) {
      return rejected(reply, 400, `${cmd} ${verb ?? ''} is not an allowed verb`);
    }
    if (body.stdin !== undefined && typeof body.stdin !== 'string') {
      return rejected(reply, 400, 'stdin must be a string');
    }
    if (body.files !== undefined) {
      if (typeof body.files !== 'object' || body.files === null || Array.isArray(body.files)) {
        return rejected(reply, 400, 'files must be an object of name to contents');
      }
      const names = Object.keys(body.files as Record<string, unknown>);
      if (names.some((name) => !FILE_NAME.test(name))) {
        return rejected(reply, 400, 'file names must be flat, and match [a-z0-9][a-z0-9._-]');
      }
      if (Object.values(body.files as Record<string, unknown>).some((v) => typeof v !== 'string')) {
        return rejected(reply, 400, 'file contents must be strings');
      }
    }

    try {
      const { stdout, stderr } = await run(cmd, args, {
        stdin: body.stdin as string | undefined,
        files: body.files as Record<string, string> | undefined,
      });
      return { stdout, stderr };
    } catch (err) {
      // 200 by contract: callers sniff the MESSAGE (waitForGone reads "timed out",
      // helmUninstall reads "release: not found"), so the transport must not rewrite it. A
      // non-2xx here would arrive as an HttpError and every one of those sniffs would miss.
      return { failure: err instanceof Error ? err.message : String(err) };
    }
  });
}
