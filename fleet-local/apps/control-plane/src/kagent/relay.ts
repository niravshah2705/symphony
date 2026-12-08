import { config } from '../config.ts';
import { holdsClusterAccess } from '../roles.ts';

// Why the A2A dial needs a relay at all: kagent's :8083 is not credentialed at the edge. The
// controller's trusted-proxy authenticator PARSES the Bearer JWT without verifying its
// signature, so deploy/networkpolicy/kagent-controller.yaml admits that port from three
// namespaces only — kagent, fleet-system, and the atenet-egress pods. A Cloud Run instance is
// none of them: Direct VPC Egress gives it a source IP inside the VPC, not pod ownership, so
// the packet is dropped by that policy. An ILB in front of :8083 would fix the routing and
// leave the forged-identity problem exactly where it was, which is the wrong trade for P2's
// fronts — those front services that authenticate the caller (flexprice, litellm, langfuse).
//
// So the A2A dial stays where the policy already admits it — the provisioner pod, which lives
// in fleet-system — and the edge asks that pod to make the call. This module is the caller
// half; `POST /internal/cluster/a2a` in routes/internal.ts is the listener half.
//
// What the relay must NOT become is a general proxy. The provisioner fixes the upstream
// scheme://host and port from its own KAGENT_CONTROLLER_URL, and only the path is the edge's —
// validated against two DNS-label groups. That is the line this file has to hold, because it is
// the same argument that killed the SNI passthrough for MCP: an origin the caller supplies is
// a port-scanner with a valid token, and this token is deliberately the long-lived one.

/** The relay route. One spelling for both halves, so a rename is one edit and not a 404. */
export const A2A_RELAY_PATH = '/internal/cluster/a2a';

/** The two verbs `agentUrl()` can produce a request for: the RPC POST and the card GET. */
export const A2A_RELAY_METHODS: readonly string[] = ['GET', 'POST'];

// The provisioner's half of the envelope. The app-wide JSON limit is 4 MB (server.ts:20) and the
// browser's turn route raises it to 16 MB (routes/agui.ts:64) because an inline image part is
// base64; the relay carries that SAME payload a second time over the internal hop, so the lower
// number would refuse an attachment that already passed the public route — with an error naming a
// limit nobody configured.
export const A2A_RELAY_BODY_LIMIT = 16 * 1024 * 1024;

/**
 * `/agents/{namespace}/{name}`, optionally followed by the well-known card. Both segments are
 * DNS-1123 labels — `[a-z0-9]` at each end, at most 63 characters — so neither can carry `..`,
 * a scheme, an `@`, or a host, and the anchored regex means the upstream path is exactly two
 * (or four) segments long. A kagent Agent name is an object name and an org namespace is
 * derived from an org slug, so both are labels in practice; a dotted name that ever needed
 * relaying would fail closed here, which is the right direction for an allowlist.
 */
export const A2A_RELAY_PATH_SHAPE =
  /^\/agents\/[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\/[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(?:\/\.well-known\/agent-card\.json)?$/;

// The headers a kagent turn carries (src/kagent/a2a.ts `a2aHeaders`): the A2A version, the
// JSON-RPC content type, the SSE or JSON accept, the agent's own JWT, and the trace context
// plus the fleet identity the billing event is built from.
//
// `authorization` is on the list because the inner value is the AGENT's token, not the edge's:
// the edge authenticates to the relay with FLEET_PROVISIONER_TOKEN in the relay request's own
// Authorization header, and forwards the agent JWT inside the envelope. The provisioner sets
// the header it dials kagent with from the envelope, so a caller cannot reach the provisioner's
// credential through this route, and kagent sees only an agent token.
//
// Anything unlisted is DROPPED rather than rejected: the browser's hop adds `user-agent`,
// `cookie`, `sec-fetch-*`, and a relay that answered 400 for those would fail requests whose
// caller had no opinion about them. `host`, `content-length` and `connection` are absent on
// purpose — forwarding a caller's value for any of them corrupts the hop the provisioner is
// about to make, and undici recomputes all three.
const A2A_RELAY_HEADER = /^(a2a-version|content-type|accept|authorization|traceparent|baggage|x-fleet-[a-z0-9-]+)$/;

export function a2aHeaderAllowed(name: string): boolean {
  return A2A_RELAY_HEADER.test(name.toLowerCase());
}

// A CR or LF inside a copied header value is request splitting at the provisioner's upstream.
// fetch() rejects it too, but only for values it is handed as a string — the check belongs on
// the side that received the JSON, so the reason says "header" instead of surfacing a TypeError.
export function a2aHeaderSafe(value: string): boolean {
  return !/[\r\n]/.test(value);
}

/** True when this process can actually reach the cluster leg; the boot guard makes it true for every edge. */
export function relayConfigured(): boolean {
  return config.provisionerUrl.trim() !== '' && config.provisionerToken.trim() !== '';
}

function headerRecord(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  // Lower-cased on the way in so the envelope has one canonical spelling. HTTP/2 requires it, the
  // route's allowlist compares in lowercase, and mixed-case keys would make the two halves of
  // this contract differ depending on how a2aHeaders happened to spell a name.
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { out[key] = value; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[String(key).toLowerCase()] = String(value);
    return out;
  }
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) out[key.toLowerCase()] = String(value);
  }
  return out;
}

/**
 * Every A2A request goes through here, and this is the only place the two deployment shapes
 * differ. A process that holds cluster access (`all` on kind, `cluster` on the provisioner)
 * dials kagent exactly as it always did; the hosted edge hands the request to the provisioner
 * and returns the relay's Response unchanged, which is what keeps the SSE callers working —
 * `a2a/facade.ts` pipes `upstream.body` through `Readable.fromWeb`, and the relay pipes the
 * controller's bytes into that body, so a frame is parsed once, at the browser's end.
 *
 * The relay's refusals are their own statuses with their own reasons
 * (`delegation_unauthorized`, `a2a_path_not_allowed`, `a2a_upstream_unreachable`) so they are
 * distinguishable from a FORWARDED kagent 401 or 404 — the relay passes the controller's
 * status through verbatim, and both halves of this pair would otherwise read the same.
 */
export async function a2aFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (holdsClusterAccess(config.role)) return fetch(input, init);
  if (!relayConfigured()) {
    // The boot guard refuses FLEET_ROLE=edge without both values, so this is a test harness or a
    // future config path — and an unhelpful network error is worse than a named reason.
    throw new Error('a2a relay is not configured: FLEET_ROLE=edge needs FLEET_PROVISIONER_URL and FLEET_PROVISIONER_TOKEN');
  }
  // The base is a throwaway: `input` is absolute whenever KAGENT_CONTROLLER_URL is set, and the
  // relay carries a path only, so an edge whose URL is empty still reaches the right agent. The
  // fake host is not a trust decision — the provisioner validates the path against
  // A2A_RELAY_PATH_SHAPE and dials its OWN host, so nothing the edge parses can choose a target.
  const { pathname, search, hash } = new URL(input, 'http://a2a-relay.invalid');
  if (search || hash) {
    // A2A has no query-parameter surface, so dropping one silently would turn a future
    // `?pageSize=` into a request for something else. Fail where the omission happened.
    throw new Error('the a2a relay forwards no query string');
  }
  const envelope: Record<string, unknown> = {
    method: init.method ?? 'POST',
    path: pathname,
    headers: headerRecord(init.headers),
  };
  // Every A2A body is a JSON-RPC envelope this module just stringified; a non-string body is
  // not something the relay carries, and saying so beats forwarding `undefined`.
  if (init.body !== undefined && init.body !== null) envelope.body = String(init.body);
  return fetch(`${config.provisionerUrl.replace(/\/+$/, '')}${A2A_RELAY_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.provisionerToken}` },
    body: JSON.stringify(envelope),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}
