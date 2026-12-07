# services/admin — Platform Admin Console API

Backend for **admin.archagentix.com** (static UI lives in `admin/` at the repo
root, deployed as the `admin` Firebase Hosting target). It is a thin,
fail-closed orchestration layer: every fact it shows comes from an existing
service over the internal S2S boundary, and it stores nothing.

## Security posture

- **Auth (fail closed):** browser signs in with Firebase/Identity Platform
  (Google SSO); the ID token rides as `Authorization: Bearer`. The server
  verifies it and requires the email to be on `ADMIN_ALLOWED_EMAILS`
  (`src/auth.js`). An empty/unset allowlist denies **everything** — the
  opposite of the gateway's permissive default. `email_verified` is required;
  the `role` claim is recorded as a signal only, never a grant.
- **CORS:** only `ADMIN_UI_ORIGIN` (the console's hosting origins: the
  `<project>-admin` `web.app`/`firebaseapp.com` defaults plus the attached
  custom domain) is reflected.
- **Upstream:** every call carries `x-internal-token: INTERNAL_API_TOKEN`
  (org/settings/billing internal guards) and, in `MESSAGING_MODE=pubsub`, an
  OIDC ID token for Cloud Run IAM (`src/s2s.js`). No raw provider credential
  ever crosses this boundary toward the browser — key rotation only answers
  the masked status (version name, created, last4).
- **Audit:** every mutation logs `admin_action {action, actor, target}`
  (never secret material). Self-disable of the signed-in admin's own uid is
  refused (`src/users.js`).

## Routes

| Route | Upstream | Notes |
|---|---|---|
| `GET /healthz` | — | probe |
| `GET /api/admin/config` | — | public non-secret Firebase bootstrap |
| `GET /api/admin/organizations` | org `GET /api/v1/internal/orgs` | paged walk; split on `is_default` |
| `GET /api/admin/organizations/:id/recharge` | billing summary + flexprice overview/log | **GETs only** — view-only recharge |
| `GET /api/admin/users` | Firebase Auth `listUsers` | projected fields only |
| `POST /api/admin/users/:uid/{disable,enable}` | Firebase Auth `updateUser` | self-lockout guard |
| `GET /api/admin/actors` | substrate `ListActors` per org atespace | bounded fan-out; unknown ≠ zero |
| `GET /api/admin/keys` | settings managed-key status | masked; LiteLLM reported deferred |
| `POST /api/admin/keys/openrouter/rotate` | settings S2S rotate (PUT) | CAS via `expectedVersionName`; 409 surfaced |

LiteLLM rotation is intentionally **not** wired: no platform-managed LiteLLM
key exists in this deployment (`litellmApiKey` is per-org, operator-minted) and
the fleet `/litellm` egress mode was retired 2026-12.

## Env

| Var | Meaning |
|---|---|
| `PORT` | listen port (default 8090) |
| `ADMIN_ALLOWED_EMAILS` | comma-separated allowlist (required; unset ⇒ deny all) |
| `ADMIN_UI_ORIGIN` | comma-separated CORS allowlist |
| `FIREBASE_PROJECT_ID` / `FIREBASE_API_KEY` / `FIREBASE_AUTH_DOMAIN` | token verification + public bootstrap |
| `ORG_URL` / `SETTINGS_URL` / `BILLING_URL` | upstream service bases |
| `INTERNAL_API_TOKEN` | shared S2S token |
| `MESSAGING_MODE` | `pubsub` ⇒ also mint OIDC ID tokens per upstream |
| `SUBSTRATE_*` (via shared-core) | actor list control plane (resolved through settings S2S) |

## Running & testing

```bash
npm start        # from this directory (reads ../../.env if present)
npm test         # node --test src/ — all deps are injected; no network
```

Every module takes its effects as options (`createAdminApp({...})`), so the
unit suites run without GCP, Firebase credentials, or the other services.
