import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import { run } from '../clients/k8s.ts';
import { flexprice } from '../clients/flexprice.ts';
import {
  A2A_RELAY_BODY_LIMIT,
  A2A_RELAY_METHODS,
  A2A_RELAY_PATH,
  A2A_RELAY_PATH_SHAPE,
  a2aHeaderAllowed,
  a2aHeaderSafe,
} from '../kagent/relay.ts';

// The cluster leg of a split control plane: the hosted BFF (role=edge) holds no kube
// credential at all, and everything it mutates crosses one of the two routes in this file —
// `/exec` invokes a binary on its behalf, `/a2a` performs an HTTP call it is not allowed to make
// itself. They are the highest-privilege routes in the system: this process runs as a
// ServiceAccount that can create, patch and delete tenant objects, and it sits inside the
// network allow-set for kagent's unauthenticated A2A port. Both therefore take the same bearer,
// and `/exec` is guarded three ways rather than one:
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

/** The envelope kagent/relay.ts builds: one A2A request, described rather than performed. */
interface RelayBody {
  method?: unknown;
  path?: unknown;
  headers?: unknown;
  body?: unknown;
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

// The wallet route's own check, and deliberately NOT tokenAccepted: that bearer is
// cluster-admin (see the file header), and this route's caller is the LiteLLM pod, which
// model-generated code can reach. An unset FLEET_USAGE_GATE_TOKEN must refuse rather than
// fall back to the provisioner token — a fallback here would silently widen the most
// privileged credential in the system to the busiest pod in the fleet.
function usageGateTokenAccepted(header: string | undefined): boolean {
  if (!config.usageGateToken) return false;
  if (!header?.startsWith('Bearer ')) return false;
  const presented = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(config.usageGateToken).digest();
  return timingSafeEqual(presented, expected);
}

// The org id is the FlexPrice external customer id verbatim — `customerId()` is the
// identity function (fleet-local/packages/shared/src/index.ts). Pinning the shape is what
// rejects the vendor guide's `litellm-org:<uuid>` spelling outright instead of turning it
// into a customer lookup that 404s and reads as "balance unknown".
const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The four states usage_guardrail.py understands. They are gate.js's STATE, not a local
// vocabulary: an org whose wallet reads one thing at the orchestrator and another at the
// proxy is worse than no gate at all.
type WalletState = 'available' | 'exhausted' | 'negative' | 'unknown';

/**
 * One org's wallet verdict, resolved from FlexPrice on every call.
 *
 * This is a second implementation of the read packages/shared-core/src/billing/gate.js
 * performs, and that duplication is a deliberate consequence of where it has to live:
 * the LiteLLM pod can only reach this process, this process does not depend on
 * shared-core, and gate.js's own comment warns that a second implementation is a second
 * answer to "which wallet". The way that hazard is avoided here is by NOT caching a
 * wallet id at all — the customer is resolved from the org id and the wallet is filtered
 * out of that customer's own list on every request, so there is no stored id that could
 * belong to somebody else. gate.js verifies a CACHED id; this route never has one.
 *
 * `unknown` is returned, never guessed, for every state that is not a number: no
 * customer, no INR prepaid wallet, an unreadable balance, or a FlexPrice failure. A
 * wallet that does not exist yet is a provisioning state, and blocking on it would stop
 * every org that has not been onboarded.
 */
async function walletVerdict(orgId: string): Promise<{ state: WalletState; balance: number | null }> {
  const customer = await flexprice.findCustomer(orgId);
  if (!customer?.id) return { state: 'unknown', balance: null };
  const wallets = await flexprice.listWallets(customer.id);
  // createWallet only ever makes INR/PRE_PAID, so this normally selects the single
  // wallet — but the filter is what keeps a future currency or wallet type from being
  // read as this org's credit.
  const wallet = wallets.find(
    (w) => String(w.currency ?? '').toUpperCase() === 'INR',
  );
  if (!wallet?.id) return { state: 'unknown', balance: null };
  const balance = await flexprice.walletBalance(wallet.id) as {
    real_time_credit_balance?: string | number;
  };
  const raw = balance?.real_time_credit_balance;
  if (raw === undefined || raw === null || raw === '') return { state: 'unknown', balance: null };
  const credits = Number(raw);
  if (!Number.isFinite(credits)) return { state: 'unknown', balance: null };
  // Mirrors gate.js stateForTokenCredits exactly, including the distinction between a
  // zero wallet (exhausted) and an overdrawn one (negative).
  const state: WalletState = credits > 0 ? 'available' : credits < 0 ? 'negative' : 'exhausted';
  return { state, balance: credits };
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

  // The A2A relay: the hosted edge cannot reach kagent's :8083 at all, and must not be the one
  // that authenticates to it either — the controller's trusted-proxy authenticator PARSES the
  // Bearer JWT without verifying its signature, which is why
  // deploy/networkpolicy/kagent-controller.yaml admits that port from three namespaces only
  // (kagent, fleet-system, ate-system/atenet-egress). This pod is in fleet-system, so it is
  // already inside the allow-set: the relay adds no network path that the policy does not
  // already carry, and kagent sees the same caller it saw before the split.
  //
  // It is a path translator, not a proxy. The scheme, host and port come from this process's own
  // KAGENT_CONTROLLER_URL and only the /agents/... path is the caller's, constrained to two
  // DNS-label segments plus the card suffix. That is the whole difference between this and the
  // MCP SNI passthrough that was rejected: an origin the caller supplies is a port scanner for
  // anything the node can route to, and FLEET_PROVISIONER_TOKEN is deliberately a long-lived
  // bearer with no expiry.
  app.route({
    method: 'POST',
    url: A2A_RELAY_PATH,
    bodyLimit: A2A_RELAY_BODY_LIMIT,
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      // Its own reason, not exec's `unauthorized`: a relay refusal and a kagent 401 forwarded
      // through this same route must read differently at the edge, because both are 401.
      if (!tokenAccepted(request.headers.authorization)) {
        return rejected(reply, 401, 'delegation_unauthorized');
      }
      const body = (request.body ?? {}) as RelayBody;
      const method = typeof body.method === 'string' ? body.method.toUpperCase() : '';
      if (!A2A_RELAY_METHODS.includes(method)) {
        return rejected(reply, 400, 'method must be GET or POST');
      }
      const path = typeof body.path === 'string' ? body.path : '';
      if (!A2A_RELAY_PATH_SHAPE.test(path)) {
        return rejected(reply, 400, 'path must be /agents/<namespace>/<name>, optionally ending in /.well-known/agent-card.json');
      }
      if (body.body !== undefined && typeof body.body !== 'string') {
        return rejected(reply, 400, 'body must be a string');
      }
      if (method === 'GET' && body.body !== undefined) {
        return rejected(reply, 400, 'a GET relay carries no body');
      }
      const forwarded: Record<string, string> = {};
      if (body.headers !== undefined) {
        if (typeof body.headers !== 'object' || body.headers === null || Array.isArray(body.headers)) {
          return rejected(reply, 400, 'headers must be an object of name to value');
        }
        for (const [name, value] of Object.entries(body.headers as Record<string, unknown>)) {
          if (typeof value !== 'string') {
            return rejected(reply, 400, 'header values must be strings');
          }
          // Unlisted names are dropped, not refused: the caller's hop adds cookie, user-agent and
          // sec-fetch-* on the way here, and none of them are the edge trying to smuggle a header.
          // A listed name with a CR or LF in it is the opposite — that is request splitting — so
          // it fails closed with a reason instead of reaching fetch().
          if (!a2aHeaderAllowed(name)) continue;
          if (!a2aHeaderSafe(value)) {
            return rejected(reply, 400, 'header values must not contain CR or LF');
          }
          forwarded[name.toLowerCase()] = value;
        }
      }

      // A caller that stops reading has to stop the agent. Registered before the dial, because
      // 'close' has already fired by the time a listener is attached to a request that vanished
      // during connect — the same shape as a2a/facade.ts watchAbort. On this hop it matters twice:
      // the upstream stream, and the provisioner socket the relay is holding open.
      const controller = new AbortController();
      request.raw.once('aborted', () => controller.abort());
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) controller.abort();
      });

      let upstream: Response;
      try {
        upstream = await fetch(`${config.kagentControllerUrl.replace(/\/+$/, '')}${path}`, {
          method,
          headers: forwarded,
          ...(method === 'POST' && body.body !== undefined ? { body: body.body as string } : {}),
          signal: controller.signal,
        });
      } catch {
        // No err.message: undici puts the target URL in there, and this body is readable by
        // whoever holds the token. The in-cluster address is ours to keep out of their log.
        return rejected(reply, 502, 'a2a_upstream_unreachable');
      }

      // Pipe, never buffer. SendStreamingMessage is an SSE turn that runs for minutes, and
      // a2a/facade.ts classifies a turn from the frames as they arrive — buffering here would
      // hold the whole reply, so a stalled agent would look like a slow one and an abandoned
      // browser would keep a provisioner instance warm for nothing.
      reply.hijack();
      reply.raw.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      if (!upstream.body) {
        reply.raw.end();
        return;
      }
      const stream = Readable.fromWeb(upstream.body as never, { signal: controller.signal });
      stream.once('error', () => reply.raw.destroy());
      stream.pipe(reply.raw);
    },
  });

  // The relay is POST-only even when the call it carries is a GET: the inner verb rides in the
  // envelope. Answering 405 here rather than letting Fastify 404 a registered path is the
  // difference between "wrong shape" and "this route does not exist" for whoever is debugging a
  // card fetch from the edge.
  app.get(A2A_RELAY_PATH, (_request, reply) => rejected(reply, 405, 'the a2a relay is a POST carrying the inner method'));
}

/**
 * The wallet allowance the LiteLLM usage guardrail reads before it lets a call through.
 *
 * This is its own plugin rather than a route inside internalRoutes because the two halves
 * have different owners: the cluster API is refused by role `all` (see roles.ts, the
 * cluster-exec reasoning), while the gate has to be reachable from the proxy pod on the
 * shape every stack actually runs — kind's single fleet-bff Deployment and terraform-fleet's
 * in-cluster control plane, both in role `all`. A name nobody applies cannot be the URL a
 * Helm values file ships, so the two predicates are separate and server.ts mounts each one.
 * Declaring the route in exactly one plugin is also a hard requirement, not tidiness: Fastify
 * throws on a duplicate method-and-path, so the cluster leg composes both plugins rather than
 * getting the route twice through nesting.
 *
 * Read-only by construction: it resolves a customer, reads one balance, and writes nothing.
 * It is not a spend path — a caller that could debit a wallet through this route would be
 * a caller that can move money from the pod every model call crosses. Nor is it the route
 * services/billing could answer instead: that service's trusted-caller proofs
 * (x-internal-token, a Google OIDC ID token, or loopback) are satisfiable by no proxy pod,
 * and an unproven caller there is SCOPED rather than rejected, so it would answer with a
 * degraded envelope and zero FlexPrice calls.
 */
export async function usageGateRoutes(app: FastifyInstance): Promise<void> {
  app.get('/internal/usage-gate/:orgId', async (request, reply) => {
    // Its own reason, like the relay's: a 401 from this route and a 401 forwarded from
    // somewhere else must read differently for whoever is debugging a blocked fleet.
    if (!usageGateTokenAccepted(request.headers.authorization)) {
      return rejected(reply, 401, 'usage_gate_unauthorized');
    }
    const { orgId } = request.params as { orgId?: string };
    if (typeof orgId !== 'string' || !ORG_ID.test(orgId)) {
      return rejected(reply, 400, 'orgId must be a bare org uuid');
    }
    try {
      const verdict = await walletVerdict(orgId);
      return {
        state: verdict.state,
        balance: verdict.balance,
        asOf: new Date().toISOString(),
        // What the guardrail should treat this answer as worth. It caches for its own
        // configured TTL regardless; this is the number to align that with.
        ttlMs: 5000,
      };
    } catch {
      // 200 with `unknown`, not 5xx: the guardrail's contract distinguishes "could not read"
      // from "read, and there is nothing left", and a transport status would collapse the
      // first into the second — which is the difference between failing open on a FlexPrice
      // blip and locking out a solvent org. The error itself is deliberately not echoed: it
      // carries the in-cluster FlexPrice URL.
      return { state: 'unknown', balance: null, asOf: new Date().toISOString(), ttlMs: 5000 };
    }
  });
}
