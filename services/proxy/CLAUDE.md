# CLAUDE.md — AI agent guide for proxy-owned security capabilities

Read before changing `services/proxy` — it encodes the invariants that keep credential
isolation correct.

## What this is

An **authenticating reverse proxy** running as a Cloud Run sidecar beside each agent
runtime (planner / coder-control / coder-worker): the agent sends every third-party call to
`http://127.0.0.1:4030/<prefix>` over shared loopback; the proxy holds/resolves the real
credential (possibly per-org), injects it, and re-originates TLS to the true upstream — so
the agent container carries NO raw provider key.

Reverse proxy only (base-URL + git-remote rewrite), **not** a transparent MITM/`HTTP_PROXY`:
SDK/fetch base URLs already point here (via `CONFIG.*` when `EGRESS_PROXY_URL` is set), so
no CA distribution or TLS interception is needed.

`src/stream-token-server.js` is a separate broker-only entrypoint (own Cloud Run service +
service account): health + stream-token mint/verify RPCs only, never the egress relay;
Cloud Run IAM authenticates remote callers, local dev binds loopback by default.

## Files

- `src/index.js` — HTTP server (`PROXY_PORT`, default 4030) + `/healthz`; loopback by
  default, Cloud Run sets `PROXY_BIND_HOST=0.0.0.0` for the startup probe; other bind
  hosts fail closed. Port 4030 is not the ingress port.
- `src/stream-token-server.js` — standalone broker (`PORT`, default 8080), no
  provider-egress surface; Cloud Run sets `STREAM_TOKEN_BIND_HOST=0.0.0.0`; local default
  loopback.
- `src/proxy.js` — core: `matchRoute` (longest-prefix), upstream URL, strip inbound auth +
  retarget Host, inject credential, **stream** both ways (SSE-safe, never buffer). Pure
  header/URL helpers exported and unit-tested (`proxy.test.js`, `server.test.js`).
- `src/credentials.js` — resolves every credential via the settings service: managed
  platform key vs customer key (per-org/project vault); env fallback for provider keys is
  forbidden. **Fail closed** when a selected key is missing. `llm-gateway` auth family
  (`/llmgw` → LangSmith LLM Gateway) is stricter: missing `langsmithGatewayApiKey` always
  fails closed, and injection stamps `x-fleet-org-id: <PROXY_ORG_ID>` for per-org
  spend/rate policy (omitted on the shared stack). `basic-pair` auth family (`/langfuse`
  → Langfuse Cloud) authenticates `Basic base64(<usernameKey>:<secretKey>)` where BOTH
  halves are vault keys (`langfusePublicKey` / `langfuseSecretKey`) — unlike `git`/`jira`
  (constant or org-config username); either missing fails closed (public key is
  non-secret, secret half is always the sentinel in the agent).
- `src/secrets-client.js` — S2S vault resolver call (`/internal/s2s/orgs/{orgId}/secrets`,
  org-bound internal token + Cloud Run OIDC; shared managed resolution uses the shared
  internal token).
- `src/oauth-manager.js` — Claude/Codex OAuth: per-namespace store token sets, refresh near
  expiry (reuses `packages/shared/src/agent/oauth-tokens.js`, single in-flight refresh).

Prefix→upstream→credential contract is shared with `packages/shared/src/egress.js`
(`EGRESS_ROUTES`) — change it there, not here.

## Invariants — DO NOT BREAK

1. **No open relay / SSRF.** Upstream ONLY from `EGRESS_ROUTES`; unmatched path → 404;
   never honor a caller-supplied host.
2. **Strip inbound auth.** The sentinel is never forwarded upstream; replaced wholesale.
3. **Fail closed.** Missing customer key or failed resolve → 5xx; never forward
   unauthenticated or with a wrong key (do NOT copy the settings-client's fail-open
   posture).
4. **Never log secrets.** Route prefixes + generic errors only; never bodies, headers or
   the S2S response.
5. **Stream, don't buffer.** LLM SSE + git packfiles are long-lived.
6. **Narrow broker authority.** Only the broker service account may read
   `STREAM_TOKEN_SECRET`; gateways get only `roles/run.invoker`; never add provider routes
   or credentials to the broker.

## Per-org scope

One org per sidecar: `PROXY_ORG_ID` (injected by the provisioner for per-tenant stacks;
unset on the shared stack ⇒ managed-only via settings). `STORE_NAMESPACE` selects the
tenant's OAuth token store.

## Tests

`npm test` (node --test): credential injection, fail-closed, routing, header stripping and
the streaming server path, no live upstream (stub `fetchImpl` / `oauthManager` injected
into `createProxyHandler`).