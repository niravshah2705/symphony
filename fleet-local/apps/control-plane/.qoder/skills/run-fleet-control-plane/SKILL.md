---
name: run-fleet-control-plane
description: Run, start, build, debug, and smoke-test the fleet-local control plane (the fleet BFF) — boots the real server on a socket against a throwaway Postgres, drives the org API and the onboarding SSE tail with curl, exercises the per-org advisory lease from a second process, and checks the SPA's stream reader. Use when asked to run fleet-local/apps/control-plane, verify an org route end-to-end, or reproduce onboarding behavior without a cluster.
---

# Running the fleet control plane

`fleet-local/apps/control-plane` is a Fastify API over Postgres that streams onboarding progress.
It is a server, so it is driven over HTTP. Two committed harnesses live in this directory:

- **`serve.mts`** boots the *real* `src/server.ts` (every route, CopilotKit mount included) so you can
  drive it with `curl`. **`session.mts`** prints a valid session cookie for it, and
  **`lease-holder.mts`** holds one org's onboarding lease from a second process.
- **`driver.mts`** boots the same `authPlugin` + `orgRoutes` scopes in-process and asserts the
  watch/lease behavior frame by frame — 21 checks, ~25 s, exit code 0 on pass. Use it when you need
  assertions, not a socket.

## Prerequisites

- Node 24+ (developed on 26; the harnesses rely on native TypeScript type-stripping of `.mts` and
  `src/*.ts`).
- Docker, for the throwaway database. No Postgres on the host is needed or assumed.
- Workspace dependencies installed:

```bash
cd fleet-local && npm install --no-audit --no-fund
```

  Without this the app's modules cannot import `@fleet-local/shared`, and `src/server.ts` cannot
  import `@copilotkit/runtime` (it lands in `apps/control-plane/node_modules`, not the root one).

## Run the real server (agent path)

```bash
docker run -d --name fleet-run-smoke -e POSTGRES_USER=fleet -e POSTGRES_PASSWORD=fleet \
  -e POSTGRES_DB=fleet_control -p 127.0.0.1:55432:5432 postgres:17
cd fleet-local/apps/control-plane/.qoder/skills/run-fleet-control-plane
(node --disable-warning=ExperimentalWarning serve.mts > /tmp/serve.log 2>&1 &)
until grep -q 'Server listening' /tmp/serve.log; do sleep 2; done
curl -s http://127.0.0.1:8099/healthz
```

```
{"ok":true}
```

`serve.mts` calls `setDefaultEnv()` (from `env.mts`) then waits for `SELECT 1` before importing
`src/server.ts`, so `config.ts` sees its required values and `migrate()` does not race the container's
`initdb`. Cold-start to listening is ~30 s (image pull aside); the wait is inside the harness, so the
`until` loop is belt-and-braces rather than the mechanism.

Then drive it. `session.mts` mints a cookie with the app's own `mintSession()` against the same
database — Node has no cookie jar and no Google login to sit through:

```bash
COOKIE=$(node --disable-warning=ExperimentalWarning session.mts)
curl -s http://127.0.0.1:8099/healthz
curl -s -X POST http://127.0.0.1:8099/api/orgs -H "Content-Type: application/json" \
  -H "Cookie: $COOKIE" -d '{"name":"Serve Smoke","dedicatedPool":true}'
```

```
{"ok":true}
{"org":{"id":"e4228af3-6ec3-4dfb-bce2-50c100d9efc1","slug":"e4228af3-6ec3-4dfb-bce2-50c100d9efc1","name":"Serve Smoke","status":"active","dedicated_pool":true,"agent_ids":[]}}
```

Unauthenticated `/api/orgs` and the watcher both answer `401`; an org id the session does not belong
to answers `403`.

To watch a run without an executor, write the rows from outside the process — which is exactly what
the watcher is for, since the run lives on a *different* instance:

```bash
ORG=e4228af3-6ec3-4dfb-bce2-50c100d9efc1      # the id POST /api/orgs returned
docker exec fleet-run-smoke psql -U fleet -d fleet_control -q -c \
  "INSERT INTO onboarding_runs (org_id, step, status, attempt, idempotency_key, updated_at)
   VALUES ('$ORG','org','done',1,'$ORG:org',clock_timestamp()-interval '5 min'),
         ('$ORG','project','running',1,'$ORG:project',clock_timestamp())
   ON CONFLICT (org_id,step) DO UPDATE SET status=EXCLUDED.status, updated_at=EXCLUDED.updated_at;"
curl -sN --max-time 4 -H "Accept: text/event-stream" -H "Cookie: $COOKIE" \
  "http://127.0.0.1:8099/api/orgs/$ORG/onboard/events" | head -8
```

```
id: 1796704118025.55
event: step
data: {"step":"org","status":"done","attempt":1,"idempotencyKey":"e4228af3-…:org","updatedAtMs":1796704118025.55}

id: 1796704418027.929
event: step
data: {"step":"project","status":"running","attempt":1,"idempotencyKey":"e4228af3-…:project","updatedAtMs":1796704418027.929}
```

No `done` frame — a `running` row is in flight, and `--max-time` cut the poll short. Flip the row and
the same stream settles:

```bash
docker exec fleet-run-smoke psql -U fleet -d fleet_control -q -c \
  "UPDATE onboarding_runs SET status='done', updated_at=clock_timestamp() WHERE org_id='$ORG' AND step='project';"
curl -sN --max-time 6 -H "Accept: text/event-stream" -H "Cookie: $COOKIE" \
  "http://127.0.0.1:8099/api/orgs/$ORG/onboard/events" | tail -3
```

```
event: done
data: {"complete":false,"states":{"org":{…},"project":{…}}}
```

`complete:false` is honest: 2 of 10 steps are done and nothing is running. `Last-Event-ID` replays
only what moved at or after that cursor:

```bash
curl -sN --max-time 3 -H "Accept: text/event-stream" -H "Last-Event-ID: 1796704418027" \
  -H "Cookie: $COOKIE" "http://127.0.0.1:8099/api/orgs/$ORG/onboard/events" | grep -c 'event: step'
```

```
1
```

One frame, not two — the `org` row (written 5 simulated minutes earlier) is below the cursor.

The lease, over the same socket (`$COOKIE` and `$ORG` are from the blocks above; re-mint the cookie
with `session.mts` if you opened a new shell):

```bash
(node --disable-warning=ExperimentalWarning lease-holder.mts $ORG 12 > /tmp/holder.log 2>&1 &)
sleep 6 && cat /tmp/holder.log        # ACQUIRED
curl -sN --max-time 4 -X POST -H "Content-Type: application/json" -H "Cookie: $COOKIE" \
  -d '{}' "http://127.0.0.1:8099/api/orgs/$ORG/onboard" | head -2
docker exec fleet-run-smoke psql -U fleet -d fleet_control -tAc \
  "SELECT count(*) FROM onboarding_runs WHERE org_id='$ORG'"
sleep 7
docker exec fleet-run-smoke psql -U fleet -d fleet_control -tAc \
  "SELECT count(*) FROM pg_locks WHERE locktype='advisory'"
```

```
ACQUIRED
event: watching
data: {"message":"another onboarding run holds this organisation — following it"}
2
0
```

The refusing POST left the row count at 2 — the loser did not reset the winner's steps — and the lock
count is 0 once the holder exits: the lease is a session lock, so a dead process cannot strand an org.

Stop it with `kill -INT $(pgrep -f 'node.*serve.mts')` (the app's own handler closes the pool and
timers), then `docker rm -f fleet-run-smoke`.

## Run the assertions instead

```bash
cd fleet-local/apps/control-plane/.qoder/skills/run-fleet-control-plane
node --disable-warning=ExperimentalWarning driver.mts --docker --down
```

`--docker` starts (or reuses) `fleet-run-smoke` on `127.0.0.1:55432`; `--down` removes it at the end.
Drop `--down` to keep the database for follow-up pokes. Point it elsewhere with `SMOKE_PG_PORT` /
`SMOKE_PORT` / `FLEET_DATABASE_URL`. It also imports `apps/spa/src/api.ts` and drives its
`watchOnboard` → `readSSE` against the frames this server produced.

## Gotchas

- **`src/server.ts` needs a complete `npm install`.** It imports `src/copilot/mount.ts` →
  `@copilotkit/runtime`; from a partial install the whole entry dies with `ERR_MODULE_NOT_FOUND`
  before it listens. `serve.mts` is that same entrypoint (what `npm run dev` runs) plus the env and
  the readiness gate; `driver.mts` registers the route scopes itself, so it works either way.
- **`FLEET_ROLE=edge` refuses to boot without a delegate** — `FLEET_PROVISIONER_URL` plus a
  `FLEET_PROVISIONER_TOKEN` of ≥32 chars. Deliberate ("an edge with no delegate is a BFF that creates
  an org row and then cannot render it"). `env.mts` sets `all`.
- **`FLEET_SWEEP_MODE` is `interval|job`, not `timer`.** A typo is a boot refusal, by design.
- **TCP accept is not Postgres readiness.** `docker run -p` binds the port before `initdb` finishes,
  and `src/server.ts` calls `migrate()` on boot — so a cold container gives
  `fatal: Error: Connection terminated unexpectedly` at `src/db/client.ts:28`. A fixed sleep is not a
  fix (it lost on a cold pull here); both harnesses poll `SELECT 1` instead.
- **Relative URLs are a browser feature.** `apps/spa/src/api.ts` fetches `/api/...`; in Node you must
  wrap `fetch` with a base origin and a `Cookie` header. `driver.mts` does both around the SPA import.
- **`apps/spa` cannot be built here** — `vite build` dies on `@tailwindcss/vite`,
  `@copilotkit/react-core`, `@a2ui/*`. The driver checks the SPA's *stream reader*, not its render.
- **`pg` type parsing:** `timestamptz` arrives as a `Date` and `int8` as a `string`. Anything used as
  an SSE cursor must be cast in SQL (see `updatedAtMs` in `src/db/onboarding.ts`) or the comparison
  becomes `NaN` and a finished run never settles. Note the ids on the wire are fractional
  (`1796703917167.276`) — `extract(epoch …) * 1000` is float8, and that is what makes them comparable.
- **The executors never run.** No `kubectl`, `helm`, LiteLLM, or Flexprice call happens, so no tenant
  side effects occur; the rows you see are the ones you wrote.

## Test

```bash
cd fleet-local/apps/control-plane
node --test --import ./test/setup.ts test/onboard-tail.test.ts test/onboard-lease.test.ts test/onboarding.test.ts
```

35/35. `test/setup.ts` defaults the same env to dummies. Suites that reach `src/db/client.ts` need a
database at `FLEET_DATABASE_URL` (default `127.0.0.1:5432`, not the harness's `55432`). The full
`node --test test/` run exceeds a 10-minute shell budget here; name the suites you changed.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `no postgres on 127.0.0.1:55432` | `docker run` the container above, or set `FLEET_DATABASE_URL` |
| `Connection terminated unexpectedly` on boot | the harness polled `SELECT 1` and the database never answered — the container is gone or `FLEET_DATABASE_URL` points elsewhere |
| `Cannot find package '@copilotkit/runtime'` | `npm install` in `fleet-local/` (it hoists to `apps/control-plane/node_modules`), or use `driver.mts` |
| `FLEET_SWEEP_MODE must be one of interval\|job` | env typo; see Gotchas |
| `role=edge needs FLEET_PROVISIONER_URL and FLEET_PROVISIONER_TOKEN` | use `FLEET_ROLE=all` |
| `EADDRINUSE 127.0.0.1:8099` | `serve.mts` and `driver.mts` share the port — stop one, or set `SMOKE_PORT` |
| a check hangs ~6 s and the run still passes | intended: those are SSE reads bounded by `maxMs`, since an in-flight run has no terminal frame |
