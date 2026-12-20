# CLAUDE.md — AI agent guide for the Organization Management Service

Read before changing `services/org`. Encodes the invariants that keep the service correct
and secure.

## What this is

Multi-tenant FastAPI backend: **Organizations → Projects → Tasks** with RBAC. Stack:
FastAPI, **Firestore-backed dataclass models** (`app/models/*`: `to_doc`/`from_doc`), a
backend-agnostic `Db` + `InMemoryDb` fake (`app/core/firestore.py`), a `Uow` unit-of-work
(`app/core/database.py`), Pydantic v2, PyJWT, passlib[argon2], slowapi. Python 3.11+.

> ⚠️ The old SQLAlchemy/asyncpg/Alembic stack is gone (and `docker-compose.yml` is stale —
> ignore it): persistence is Firestore document CRUD via `Db` + `Uow`; org-owned data lives
> under `organizations/{org_id}/...` (`app/repositories/base.py`).

Product spec / rationale: `README.md`; this file is the *how to work in the code* companion.

## Commands

```bash
# JWT_SECRET (>=32 chars) required; without GCP_PROJECT_ID the app uses InMemoryDb.
JWT_SECRET=... uvicorn app.main:app --reload   # serve (http://localhost:8000/docs)
pytest                                         # full suite (InMemoryDb; no emulator/GCP)
pytest tests/integration/test_auth.py::test_login_success_and_generic_failure  # single test
pytest --cov=app --cov-report=term-missing     # coverage
```

## Architecture & request flow

```
HTTP → AuthContextMiddleware (authn) → router (api/v1/*) → guard deps (authz)
     → service → repository (org-scoped Firestore) → model (to_doc/from_doc)
```
Keep dependencies pointing one direction.

- `app/middleware/auth.py` — **pure ASGI** auth middleware. Authenticates every
  `/api/v1/*` route except `PUBLIC_PATHS` (register, login, refresh, verify-email, health,
  health/ready); sets an immutable `Principal` on `request.state`; resolves exact
  `X-AI-Fleet-Organization-Id` / `X-AI-Fleet-Project-Id` headers against live membership.
  Default-deny: unknown/new paths require auth.
- `app/authz/` — `principal.py`, `policy.py` (capability predicates), `guards.py`
  (`require_super_admin`, `require_org_admin`, `require_org_member`,
  `get_project_context`, `require_project(predicate)`), `project_access.py`.
- `app/api/v1/` — one router per resource; register in `__init__.py`.
- `app/services/` — business logic; the only place that composes repositories.
- `app/repositories/` — data access; **every read org-scoped**. `base.py` owns collection
  paths + pagination: org data under `organizations/{org_id}/...`; top-level `users`,
  `refresh_tokens` and atomic guard docs (`unique_emails`, `unique_external_subjects`,
  `unique_linked_identities`, invitation docs, `email_invitation_index`,
  `project_owner_index` → owner org for cross-org collaborators; personal projects under
  `users/{owner}/projects` are never indexed).
- `app/schemas/` — Pydantic DTOs (field allowlists).
- `app/models/` — dataclasses with `to_doc`/`from_doc`; relationships (e.g. `tags`) are
  transient, repo-populated from stored id arrays, never serialized.
- `app/core/database.py` — `Uow`: identity map + dirty tracking. **Reads MUST go through
  `Uow.get/query/count`** (they flush dirty objects first); `add()` and repo deletes apply
  immediately; `commit()` flushes. Atomic multi-step ops (refresh-token rotation) use
  `Uow.db.run_transaction`. `get_session` (FastAPI dependency) yields a request-scoped
  `Uow`; outside-request callers (bootstrap, auth middleware) use `new_uow()` and must
  `await uow.commit()`.
- `app/core/firestore.py` — `Db` + `InMemoryDb`; `get_db()` returns the fake when
  `GCP_PROJECT_ID` is unset (`set_db(InMemoryDb())` in tests).

## Invariants — DO NOT BREAK

1. **Org isolation.** Every query touching org-owned data MUST filter by
   `principal.org_id`; never trust an org/tenant/owner id from path or body for
   authorization — derive scope from the middleware-validated principal. Cross-org or
   no-access resources return **404** (not 403) — no existence oracle. See
   `cross-tenant-isolation` rules; `guards.get_project_context` is the model.
2. **Authorize every endpoint.** Middleware authenticates, but every route needs an
   explicit authorization dependency (`require_*` / a `policy.py` predicate). Adding to
   `PUBLIC_PATHS` bypasses authn — only for genuinely public endpoints.
3. **Capabilities live in `policy.py`.** New permissions are predicates over the effective
   `ProjectRole` — never ad-hoc `if role == ...` in routes, never a linear role ordering.
   ORG_ADMIN elevates to PROJECT_ADMIN in `get_project_context`; SUPER_ADMIN is the only
   cross-org identity.
4. **No mass assignment / no leakage.** Explicit create/update schemas only. Regular users
   must never set `is_super_admin` or `org_role` (enforced in `user_service.update_user`);
   responses must never include `password_hash`.
5. **Reads go through the `Uow`.** Never query the raw Firestore client while a `Uow`
   exists — `Uow.get/query/count` is what flushes pending mutations.
6. **Tokens & secrets.** JWT algorithm from `JWT_ALGORITHM` (default `HS256`), never from
   the token; `exp/iat/iss/aud` required; `JWT_SECRET` >= 32 chars from env. Refresh tokens
   stored hashed, rotated on use, reuse revokes the family. Password change / deactivation
   must invalidate sessions (bump `password_changed_at` and/or revoke refresh tokens).
7. **Tag org-matching.** Attaching a tag to an org/project/task must validate it belongs to
   the same org (`tag_service.resolve_org_tags` / `tag_repo.get_in_org`).

## Data model (UUID PKs, timestamps on all)

`Organization` · global `User` (`org_id`/`org_role` = legacy default context) ·
`OrganizationMembership` (authoritative many-org relation) · `Project` (owned by an org) ·
`ProjectMembership` (developer↔project M2M with role) · `Task` · `Tag` · `RefreshToken` ·
`LinkedIdentity` · `OrganizationInvitation` / `ProjectInvitation` ·
`ProjectExternalOrgGrant` · `PersonalProject` · `EnvironmentRun`. Relationships are
transient (repo-populated); security-relevant uniqueness (email, external subject, linked
identity) uses atomic guard docs (`repositories/base.py`).

## Uow gotchas (these caused real bugs)

- Mutate loaded objects in place: the `Uow` diffs each tracked `to_doc()` against its
  snapshot and flushes dirty ones before reads and on `commit()`.
- A change that must persist *before* raising (refresh-token reuse revocation) needs a
  transaction (`Uow.db.run_transaction` — see `auth_service.refresh`); rollback drops it.
- `new_uow()` outside the request lifecycle (bootstrap, auth middleware): `await
  uow.commit()` or mutations are lost.

## Adding a new resource

model (dataclass, `to_doc`/`from_doc`) → schema(s) → repository (org-scoped; collection
path in `repositories/base.py`) → service → router → register in `app/api/v1/__init__.py`
→ tests (integration authz matrix + direct service unit tests).

## Testing conventions

- `tests/conftest.py`: `client` (httpx ASGI + `InMemoryDb`) and `db_session` (direct
  service-layer `Uow`); helpers in `tests/helpers.py`.
- Use real-looking emails ending in `.com` — `.test`/`.example` are rejected.
- **Coverage caveat:** `coverage.py` cannot trace async frames through the httpx ASGI
  transport, so HTTP-only code shows uncovered though it runs. Add **direct service-layer
  unit tests** (`tests/unit/test_services.py`) for accurate coverage; integration tests
  still validate behavior end-to-end.

## Security reference

Changes touching auth, endpoints, tenant scoping or CI follow the
`security:tribal-knowledge` checklists (authentication-failures, api-security,
cross-tenant-isolation, injection-attacks, oauth-oidc, cicd-pipeline); `README.md`
"Security highlights" maps controls to those rules.