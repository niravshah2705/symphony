# fleet-local — next actions plan

Updated 2026-11-21 ~10:00 UTC. **T-08 is RESOLVED** — root cause was the
`kagent-controller-ingress` NetworkPolicy not admitting the atenet-egress
gateway pods (ns `ate-system`, app `atenet-egress`) on :8083, so every
actor→controller bootstrap upstream connect was packet-dropped and burned the
gateway's ~3 s connect deadline. See TROUBLESHOOTING.md T-08 attempts 13–15.
Fix: `scripts/fixes/t08-egress-np-fix.sh` (idempotent).

**2026-11-21 later: final setup deliverable landed** — `scripts/setup-env.sh`
(11 steps, helm-first, idempotent, reuses every existing script unchanged) +
`scripts/setup/s0X-*.sh` + `deploy/{setup,litellm,substrate,kagent,observability}`
values/manifests (sanitized, no plaintext creds) + docs
`SETUP-ENVIRONMENT.md` / `AUTH-CONFIGURATION.md`. The T-08 ate-system NP entry
is now part of `deploy/networkpolicy/kagent-controller.yaml` itself.
NOTE: `helm -n ate-system list` showed substrate `pending-upgrade` at
recon time (user ran an upgrade in another thread) — confirm it reached
`deployed` before the next timing-sensitive test.

**2026-12-03: tenant naming landed** — `orgs.slug = orgs.id` (uuid, never typed), three
detected modes (legacy / shared / dedicated, `onboarding/names.ts`), the chart composes
`<namePrefix><kind>-<name><nameSuffix>`, and `tenant-common` + `pool-common` + `sa-common`
+ their substrate gate are **cluster infrastructure** from the new
`scripts/setup/s07b-shared-tenant.sh` (step 7b) that shared-mode onboarding only verifies
and offboarding never deletes. The UI asks for a name plus an optional "Dedicated worker
pool" checkbox. Details: SETUP-ENVIRONMENT.md "Tenant naming: three modes"; the defects
found on the way: TROUBLESHOOTING.md T-21. Existing orgs (`org-aaa`, `org-apple`,
`org-final`) were deliberately left on legacy names — no backfill, detection covers them.

**2026-12-24: the create dialog is one harness answer** — supersedes the "name plus an optional
Dedicated worker pool checkbox" sentence above. `Shell.tsx` now asks for a name, one harness × model,
which plugin/MCP servers to bind, whether the runner may pause for approvals, and the system prompt;
`deriveCatalogSelection` turns that into exactly one `FLEET_MODELS` row and an ordinary
`OrgOnboardConfig`, so the Harness tab is the fine-tuning surface rather than the only place those
fields exist. The pool is no longer a question: `POST /api/orgs` derives it (`dedicatedPool` from an
API caller, else the `sharedTenantStatus()` probe) and reports a fallback in `setupNotes`. Deployment
skew stopped presenting as a mystery: `http/spa.ts` answers an unmatched `/api` route with a `message`
naming the rebuild, `/healthz` carries `apiVersion`, and `api.ts`'s `friendlyError` is the one place a
failed response becomes the sentence every panel prints. kagent 1.1.0 parity closed on the values
side: `kagent-tenant` appVersion 1.1.0 and the `sandbox-guest` digest pinned on both planes,
cross-checked by `deploy/gcp/kagent-infra.test.js` (the GKE apply is still open). Details:
SETUP-ENVIRONMENT.md "Tenant naming: three modes", KAGENT_LOCAL_TO_GKE.md §1. `apps/spa/src/agentChoices.ts`
is gone: `GET /api/onboard/create-options` renders `config.modelCatalog`, so the dialog has no fixed
list to track `FLEET_MODELS` and the create-time 400 that guarded that drift is now only for the
`agents` callers (scripts, curl). One live side effect to clear: the local rebuild loop ran while the
session's `current-context` was the hosted one and pointed production `deploy/fleet-bff` at
`fleet-bff:local` — inert only because that cluster is parked. TROUBLESHOOTING **T-32** has the
verified scope (ConfigMap/rbac/service unchanged, one minted gate token) and the two restore commands;
`50-bff-spa.sh` now refuses a non-kind context and `deploy-script-context.test.ts` holds it.
One derivation defect the live round trip caught: the shrinking row search emitted a note for every
requirement its *search prefix* gave up, so an org that landed on `claude-hitl` was told it
auto-approves tool calls. The notes now describe the row the tenant actually gets
(`harness-derive.test.ts` pins it). Verified end to end on kind: create → `onboard/preview` →
`apply --dry-run=server` renders 10 documents the 1.1.0 CRDs accept, and that document is
byte-identical to the same config saved afterwards from the Harness tab.

## State snapshot (current)

- NetworkPolicy `kagent -n kagent get networkpolicy kagent-controller-ingress`
  now allows kagent + fleet-system + (ate-system AND app=atenet-egress) on 8083.
- kagent-controller `server.auth.mode` = **`trusted-proxy`** (`userIdClaim:
  email`) — reverted from the temporary `insecure` test; confirmation build in
  progress (`org-demo/demo-agent-worker`, retry 1 — first attempt hit a cold
  4 s upstream right after the controller restart).
- Egress cm `atenet-egress-agentgateway-config` restored **verbatim** with the
  `substrateEgress` policy (the bypass test proved the policy is load-bearing:
  it injects the bootstrap `Authorization` header; without it the gateway
  rejects with "missing substrate egress request policy" in ~1 ms).
- Workerpools: org-demo=1, org-prod=1, org-nirav=0, kagent-default=1.
- Agents: org-demo Ready=True and org-prod Ready=True under `insecure`;
  org-nirav Ready. Beyla up with 1Gi limit (verify /metrics under load — T-14).
- Node: load was 5–8 earlier; recheck before heavy tests (quiet-window rule).

## Next: plan verification gate (tasks #9–#10)

0. **Headless wake verified (10:12 UTC):** port-forward :8083 → MCP
   `initialize`/`tools/list`/`invoke_agent` with a self-signed trusted-proxy
   JWT (email claim) → actor Restore from golden snapshot (12.6 s), LiteLLM
   `openai/mock-gpt` 200 OK, `TASK_STATE_COMPLETED`, Checkpoint gen-2 in 1.4 s.
   Reuse: `scripts/fixes/t08-egress-np-fix.sh` verify block + this flow.
1. Task #9 cluster-side gate: **DONE** — trusted-proxy confirmation build
   reached Ready=True (retry 2, 09:58 UTC; `demo-agent-worker` golden snapshot
   taken with `server.auth.mode=trusted-proxy`). The single failed attempt in
   between was the T-12 starvation burst (`no children to pick from`), not a
   regression. Remaining for #9: Google OAuth edge verification (login →
   identity headers via app.fleet.dev / kagent.local).
2. Wizard run: onboard org-demo end-to-end via https://app.fleet.dev, re-run →
   zero duplicates, UUID parity check (org/team/customer/labels same UUID).
3. `scripts/verify-e2e.sh` 12-point gate: chat SSE, llm-mock baggage echo,
   Flexprice ai.usage + fleet.actor_compute read-backs, Langfuse trace link,
   limits 429 test, spoofed-header strip test.
4. T-14 close-out: scrape Beyla /metrics under agent traffic with the 1Gi
   limit; if populated, keep for future latency work; if not, uninstall
   (`helm -n monitoring uninstall beyla`) — it cost a node-pressure episode.
5. Housekeeping:
   - demo harness snapshot scheme: chart `s3://` vs hand-patched `gs://` —
     reconcile in values so a helm re-render doesn't revert it.
   - `seed-demo-snap` sidecar: keep or remove deliberately.
   - Persist workerpool replicas in values if keeping org-nirav dormant.
   - Consider folding the NP allow-entry into the tenant-onboarding steps
     (BFF gate script) so future org-* namespaces get the same rule — note:
     the NP lives in the `kagent` ns and is cluster-shared, so one patch
     covers all tenants; no per-org action needed.

## Capacity guardrails (from T-12, still active)

- Keep org-nirav pool at 0 unless testing it; one tenant ≈ 1 CPU / 1 Gi.
- Watch for poll storms: any NotReady agent with retry backoff hammers
  `GetActorTemplate`; pause the pool instead of deleting the agent.
- Before any timing-sensitive test: quiet-window rule (load < 6, no probe
  failures for 2 min, ate-idp-server stable).
- If OOM recurs: Docker Desktop memory first, then trim flexprice-frontend /
  langfuse-web requests+limits.

## T-31 chat: BFF as an A2A facade (in progress, 2026-11-23)

Root cause write-up lives in TROUBLESHOOTING.md T-19 (`(no output)` + the
billing blind spot). Four PRs, one seam:

- **PR 1 — facade (landed; the shared gate now runs 29, see PR 2).** `apps/control-plane/src/a2a/`
  (`contract.ts` classification + settlement policy, `translate.ts` wire reading
  + card rewrite, `facade.ts` orchestration + SSE pump) and `routes/a2a.ts`
  (one wildcard per project under `/api/a2a/orgs/{orgId}/projects/{projectId}`,
  `application/a2a+json` parser, A2A-shaped error handler). `sessions` gains
  `outcome`, `close_reason`, cumulative `meter_seconds`, `billed_seconds`,
  `awaiting_since`, `turn`, `metered_seconds`, `metered_outcome`; the sweeper
  bills the **delta** per turn and writes off a platform-fault turn at 0.
  Two rules the live cluster forced into the open: a dead provider key arrives
  as an ordinary `TASK_STATE_FAILED` with the provider's text, so
  `isPlatformFault` re-labels it `upstream_error` (never billed) while any
  failure it cannot name stays billable; and a task can complete with **no
  artifact at all** (the offline mock stub did until it learned to stream), which
  is now recorded as
  `the agent completed the turn without producing any output` instead of an
  unexplained empty bubble. Rotating the key then exposed a THIRD member of the
  same class, and it was being billed: a **retired model id** (`404 … is no
  longer available on OpenRouter`) and a run the controller **refused to start**
  (`input was not accepted; retry after the session becomes available`) both
  settled as `failed` and billed 49-82 s of harness retry for a turn that never
  reached a model. `MODEL_UNAVAILABLE` + `RUN_NOT_STARTED` now cover them — a
  bare `404` is deliberately not matched, because an agent's own tool can hit
  one and that compute is real. The card GET needs the identity headers too — the
  controller 401s a bare one, which is how `agentCard()` lost discovery.
  Legacy `/chat` was still working here — the relay shared the same pump — and PR
  3 deleted it once nothing on the browser side called it.
  Gate: `scripts/fixes/t31-a2a-facade-check.sh` (read-only; `REBUILD=1` to roll;
  waits for `/healthz` because a 1-replica rolling update can leave zero ready
  endpoints for minutes and every curl then answers `000`).
- **PR 2 — SPA switch (landed, then re-spoken by PR 3).** `apps/spa` now runs the
  real library runtime (`@assistant-ui/react@0.15.37` + `@assistant-ui/react-a2a@0.2.54`, headless
  primitives on our own `styles.css` — no Tailwind/shadcn):
  **Everything below about the A2A *client* is history**: PR 3 moved the browser
  leg to `@assistant-ui/react-ag-ui`, so `src/a2a/useFleetA2A.ts`,
  `src/a2a/artifacts.ts` and `ThoughtPanel.tsx` are deleted and
  `src/a2a/FleetA2AClient.ts` moved to `scripts/fixes/` (the live gate still
  drives it, and the A2A wire it proves is unchanged). What the library forced
  into the open still holds — it is the reason the facade reads the model from
  the message and refuses a run input with no thread handle.
  What runs today: `src/agui/{FleetAgUiAgent.ts,useFleetAgUi.ts}` inside
  `src/assistant-ui/{Thread,ui/ThreadView,TaskStatusBar,FailureNotice}.tsx`
  (library-styled markup + the vendored `.aui` stylesheet, mounted by `Shell.tsx`).
  A provider 401 is still an `incomplete (error)` bubble carrying the
  controller's own words plus Retry, never `(no output)`. What the library forced
  into the open, all of it verified against shipped source and the live facade:
  * it calls `streamMessage(message, configuration, void 0, signal)`, so
    per-message **metadata** is the only place the model choice can ride — and
    that is now proven end-to-end (gate 8), so the `x-fleet-model` header
    fallback is **deleted** rather than kept as a second path that can drift;
  * the agent-card parser is strict and card discovery gates every run, and a
    stream whose frames the client cannot type throws `…ended without any
    events` — the exact shape the old `(no output)` had, which is why the gate
    asserts typed events, not just HTTP 200;
  * its A2A role spelling is lowercase (`toWireMessage` maps `"user"` →
    `ROLE_USER`, anything else → `ROLE_UNSPECIFIED`). A mis-spelled role is
    refused by the facade with `400 INVALID_ARGUMENT` instead of silently
    starting a bad turn;
  * changing the client identity rebuilds its controller, so the client is
    pinned per conversation and switching sessions means a new client — not a
    new option on a stale one;
  * artifacts are NOT merged into message content (they live on
    `message.metadata.custom.a2a.artifacts`), which is why PR 2 needed a
    `ThoughtPanel` reading `useA2AArtifacts()` and an interim artifact bridge at
    all. AG-UI removed the need: the encoder turns answer text and thoughts into
    `TEXT_MESSAGE_*` / `REASONING_*` events server-side, so both bridge files are
    gone and the library renders the parts. The thought half was contract +
    plumbing only: nothing in the harness emitted a thought part until the Go
    runtime event model grew `ReasoningDelta` (2026-12), which `opencode` and
    `deepseek` now feed.
  Cost of the switch: the SPA bundle went 240 kB → 698 kB (211 kB gzip) and now
  trips Vite's 500 kB chunk warning; the AG-UI leg costs more again — `@ag-ui/client`
  brings rxjs, and `@assistant-ui/react-ag-ui` peers on zod v4 — for
  1 334 kB (378 kB gzip). Chunking it is open work, not a gate. Not yet rewritten: the card's
  `capabilities`, which advertises `pushNotifications` / `extendedAgentCard`
  while the facade answers both with `501`. `message:send` exists server-side
  and the SPA never uses it (it streams). Browser click-through is still manual:
  a normal answer, an inline 401 with Retry, a >60 s turn, an `input-required`
  pause. Gate 8 asserts answer *content* when `ANSWER_MODEL` names a model that
  actually generates, and the gate's own assertion passes for each of the three
  healthy catalog entries — `nemotron`, `nemotron-claude` and `nemotron-codex`
  (the claude harness delivers its text in `artifactUpdate` frames, the other two
  in the task's status message; all three reach the client). `mock` streams two
  SSE deltas through LiteLLM now, so it reaches the client as artifact text too;
  the silent-completion case the notice exists for is left to a model that
  settles a turn without parts, which unit tests cover rather than the stub.
- **PR 3 — the browser leg is AG-UI, and the bespoke relay is gone (landed).**
  Northbound stays A2A; only the southbound protocol changed.
  *server*: `apps/control-plane/src/agui/{encode,runinput,server}.ts` +
  `routes/agui.ts` — `POST /api/agui/orgs/{orgId}/projects/{projectId}/agent`, its
  own Fastify scope so a refusal is plain `{error:{message,code,reason}}` JSON
  instead of an `A2AError` body an AG-UI client would report as a transport
  failure. `encode.ts` is pure (A2A frames in, `RUN_STARTED` / `TEXT_MESSAGE_*` /
  `REASONING_*` / one terminal event out) and unit-tested without a cluster;
  `runinput.ts` reads the `RunAgentInput` and hands `openTurn` the SAME `RestTurn`
  the A2A leg builds, so conversation resolution, model selection, ownership and
  metering cannot drift into two ideas of a turn. A pause becomes
  `RUN_FINISHED{outcome:interrupt}` whose `interrupt.id` IS the paused A2A task,
  and a `resume` entry answers it.
  *browser*: `apps/spa/src/agui/{FleetAgUiAgent.ts,useFleetAgUi.ts}`. The thread
  handle is the client's own (`crypto.randomUUID()` per conversation, stored as
  `sessions.thread_id`) because the app must never name kagent's context id;
  `FleetAgUiAgent` overrides `prepareRunAgentInput` to put the model on
  `forwardedProps`, the one channel `UseAgUiRuntimeOptions` does not expose. A
  conversation switch is a React remount (`key={projectId:threadId}`), not an
  agent option — `useAgUiRuntime` builds its controller once and `updateOptions`
  never clears the transcript.
  *deleted*: `/chat` + `kagent/proxy.ts` + `Chat.tsx` + `api.chat`/`api.agentCard`
  + the private `event: session` frame + the chat's bespoke CSS (`.bubble`,
  `.composer`, `.messages`, `.thought`). `verify-e2e.sh` §4 wording followed.
  Gates: 6 asserts `POST /chat → 404` (a route that comes back, or an SPA fallback
  swallowing `/api`, both fail it); 9 drives the AG-UI run end-to-end and reads
  `sessions.thread_id` + `outcome` back off the row.
  Gates 6 and 9 pass live against `kind-flexprice-local` (BFF rebuilt from this
  tree, 2026-11-24). Still manual: the browser click-through — a normal answer, an
  inline 401 with Retry, a >60 s turn, an `input-required` pause answered by
  typing into the composer.
- **PR 4 — landed for the reachable half, and its remaining gap is upstream, not
  in this list.** `requireApproval` is a real chart field
  (`kagent-tenant/templates/agenttemplate.yaml:39-51`) bound to a catalog row
  (`onboarding/tenant-values.ts:441-443`), the harness emits the approval request
  and parses the response, and a pause now carries a deadline: `hitl/timeout.ts`
  sweeps an `awaiting_input` row past `sessions.awaiting_until` and posts a
  **denial** — never an approval — so an unanswered request cannot park a task
  forever, and the wait is not billed. Thought-part emission, which used to head
  this list, landed with `runtime.EventSink.ReasoningDelta`: `opencode` and
  `deepseek` mark their thinking blocks with `kagent.dev/a2a/thought`, and the claude
  dialect now does the same for `claude`/`qoder` — the reader dropped the `thinking_delta`
  and the `assistant` envelope's `thinking` block, so a run that thought all along showed
  only a token count. `codex` still carries only the reasoning token count and `gemini`
  reports neither.
  The *source* for the ask list on the `byo` door is now `QODER_ASK_TOOLS` (`config.ts` defaults it
  to `AskUserQuestion` → `tenant-values.ts` → the qoder harness env; an explicitly empty value opts
  out and the run is unattended, and a harness that receives nothing applies the same built-in
  default). Two halves of the original plan measured out:
  durable parks for qoder are unreachable — the CLI schema carries `deferred_tool_use` as one
  untyped optional field nothing in the bundle produces, and it refuses
  `--permission-prompt-tool stdio` alongside `--input-format stream-json`, so the only way to
  "resume" a lost ask would be to re-run a turn the human never saw — and no `byo` harness
  materializes `agent.http_tools` into its CLI's MCP config, so there is still no server for a
  risk-only gate to gate; `templates[].mcp.requireApproval` is therefore marked only on a
  `durable` row, because `requireApproval` is read by the claude harness alone
  (see `docs/HARNESS_CAPABILITY_MATRIX.md`).

The OpenRouter key behind LiteLLM was dead and **was rotated 2026-11-23** into
`litellm-fleet-secrets` `OPENROUTER_API_KEY` (+ `rollout restart deploy/litellm`);
`nemotron`, `nemotron-claude` and `nemotron-codex` now answer real text through
the facade and the browser client. What was still broken was a **retired model id**:
the `claude` catalog entry mapped to `openrouter/anthropic/claude-sonnet-4`, which
OpenRouter no longer serves at all (`404 … is no longer available … no provider
serves this model anymore`). **Fixed in `deploy/litellm/values-base.yaml`**: the
upstream `model:` moved to the live `openrouter/anthropic/claude-sonnet-4.6` while
`model_name` stays `claude-sonnet-4`, because LiteLLM matches `model_name` verbatim
and every provisioned tenant's ModelConfig already carries that name — retargeting
the upstream heals them all, whereas renaming would have moved `FLEET_MODELS`,
`MODELS.claude` and every stored ModelConfig together. Takes effect on the next
`helm upgrade` of the gateway, not on a BFF roll.

## Picker honesty, the abort leak, and harness attachments (2026-12-03)

- **`/models` now answers for the tenant, not the catalog.** `GET
  /api/v1/models` previously returned the whole platform catalog with `mock`
  marked default, so a tenant with one installed agent was shown six models and
  offered one that could not start. `apps/control-plane/src/onboarding/availability.ts`
  reads the installed set from the **onboarding record** (the `agent` step's
  `{agentNames, namespace}`) rather than `kubectl`: measured from inside the BFF
  pod, a namespaced `kubectl get agents` costs 3.4–5.2 s, and a picker request may
  not pay that. `chatModels()` intersects the catalog with it and makes the
  project's own agent the default; `assertTenantModel()` in the facade refuses an
  explicit out-of-set choice **before** dialing, with
  `reason: model_unavailable` and the available ids in the metadata, so the browser
  shows a real reason instead of a turn that dies at the first generation.
  `GET /api/v1/models` still cannot prove a model *answers* — only generation does
  — but it no longer lists what the tenant cannot dial. Live-verified: the codex
  tenant returns exactly `[nemotron-codex (default)]`, the mock tenant still
  returns all six.
- **The metering leak had two halves, and both were the same bug class.**
  *Forward-looking:* `watchAbort` only consulted `request.raw.aborted` **between
  frames**, so a client that left during agent silence — normal for a thinking
  agent, which sends no frames for a minute at a time — left the row `running` and
  the pump reading a body nobody wanted. `watch.signal` is now an `AbortSignal`
  handed to `Readable.fromWeb`, and the abandoned turn settles as `client_abort`
  with its measured seconds. Regression test:
  `test/agui-pump.test.ts` "a client that leaves during agent silence still
  settles" (passes in ~8 ms; it hangs against a hung stream without the fix).
  *The row already wedged:* `sweepOnce` only reads **settled** rows, so a turn whose
  reader died with the process — a rollout, an eviction, an OOM — was never metered
  **and** held `waitForIdleSessions` (offboarding needs zero `running` sessions)
  open forever. `sessions.turn_started_at` is new because `started_at` is the
  *conversation's*: a row open for days with a turn that started ten seconds ago is
  not a leak, and only the second kind is. `abandonStaleTurns()` closes a `running`
  turn older than the transport's own ceiling (ingress + oauth2-proxy both carry
  `upstream-timeout=1800s`, plus a 900s margin) as the caller-supplied
  `ABANDONED_OUTCOME`, and it writes **no** `meter_seconds` — the elapsed window is
  time the platform lost, not compute an agent ran. Live-verified against the
  11-day row `87881c52-…`: the next sweep closed it, stamped `metered_at`, emitted
  `metered_seconds = 0`, and `count(*) where status='running'` went to 0.
  Accepted consequence: a row that still owed compute from an *earlier* turn (a
  pause whose emit kept failing) is written off with the turn that died, because
  `outcome` is per-row and `upstream_error` means "charge nothing".
- **BYO harnesses can open an attachment.** `runtime.Turn` carries
  `Attachments []Attachment` and `internal/attachments` is the one place that
  decides where they land: `<workspace>/.fleet/attachments/` at `0600` (the other
  processes in that sandbox are model-generated code), with a `path.Base` +
  control-char + rune-safe-truncation sanitizer, and the resolved path re-verified
  against the workspace rather than trusted. A part that arrived as a URL **is not
  fetched** — an actor's egress is a capability, and a signed URL into another
  tenant's storage is exactly the address model-generated code should not be talked
  into opening; the prompt says the file was referenced and is unreachable here.
  **Every** driver now declares `SupportsAttachments()` and runs its turn through
  `attachments.Prepare`, so no harness silently degrades to `attachments.Describe()` (which stays
  as the fallback for a future driver that truly has no filesystem). No CLI attachment flag is
  passed: `codex exec -i` and `opencode run -f` exist on a laptop's current build but
  drift from the pinned image, and an unknown option ends the turn. `internal/attachmentstest`
  proves the wiring per driver — declaring support without calling `Prepare` is the silent failure,
  because the executor stops describing the file the moment support is declared. The A2A executor
  no longer rejects a multi-part message ("exactly one user text part" was the old
  hard gate) and caps one turn at 20 MB per file and in total.
  **Not shipped:** a Go adapter change reaches no actor until
  `.github/workflows/build-runtime-images.yml` runs with `rebuild: all` and the
  `@sha256` digests in `deploy/bff/configmap.yaml` and the chart's `harness.yaml`
  are bumped — `runtime-images.csv` is the coupling, and until then the cluster
  runs the previous images.

## Per-tenant OpenRouter BYOK (2026-12-06)

A tenant that pasted its own OpenRouter key kept failing on the **platform** key: the Credentials tab
had one writer (`POST /api/orgs/:orgId/secure-credential`) and **zero readers**, because
`openrouter/*` is the tenant LiteLLM's alias prefix and the proxy dials OpenRouter with
`secret/litellm-fleet-secrets`. Symptom path: TROUBLESHOOTING.md **T-24**; design:
AUTH-CONFIGURATION.md §8.

**Landed** (`packages/shared` 44/44, `apps/control-plane` 363/363, `tsc` clean):
- `isLiteLlmOpenRouterAlias()` / `openRouterModelId()` in `packages/shared/src/index.ts`, plus
  `cfg.openRouterModelBaseUrl` / `openRouterApiKeyEnv` / `tenantOpenRouterKey`.
- The render: `onboarding/tenant-values.ts` flips a **BYO-only** row set — ModelConfig `baseUrl` to
  openrouter.ai, alias prefix stripped, `OPENROUTER_*` harness env flipped with the value still the
  inert `kagent-egress-placeholder`, `OPENROUTER_EGRESS = 'openrouter'` bound onto the Agent and
  `otel` retained. kagent/claude/codex rows **never** flip: their key is translated by the controller
  with no policy in between, so a vendor key there would have to enter an Actor env.
- The chart guards (`_helpers.tpl`): a BYO harness setting `OPENROUTER_API_KEY` literally is a render
  error; an egress entry no agent binds is a render error (so an orphan policy cannot grant a read
  nothing asked for); authentication stays exact-origin only. CI fixtures:
  `ci/values-fleet.yaml` now carries the mixed litellm+openrouter shape, `ci/values-invalid.yaml` a
  fifth deliberate defect.
- `src/onboarding/rewire.ts`: the mid-life path. `helm get values` → rewrite only the objects whose
  endpoint moves (a canary Harness image and any hand-added destination survive; a `litellm` policy
  the last flip orphaned is pruned) → `helm upgrade -i`. The Credentials POST calls it, so a paste
  wires on its own; `scripts/fixes/t36-openrouter-byok.sh` is the operator driver over every live org
  (`ORG_FILTER=<slug>` for one) and contains **no** merge logic of its own, deliberately — a second
  implementation is how a sync run comes to disagree with onboarding.
- Honesty in the UI and the error: `credentialWired()` answers from the cluster (does some policy's
  `authentication.secretRef.key` read this org's key?), so `GET /secure-credential` returns
  `{source, wired}` and the tab says *saved* versus *in use*; `providerCredentialAdvice()` in
  `src/a2a/contract.ts` appends "the credential was refused, not your prompt" to a 401/402-shaped
  turn error — only for a credential-shaped reason, never an unrelated crash.

**Not yet done** — the code is in the tree, the cluster is not:
1. `scripts/fixes/rebuild-bff.sh` (the rewire module must exist in `dist/`), then set
   `OPENROUTER_MODEL_BASE_URL: https://openrouter.ai/api/v1` in `cm/fleet-bff-config` and rollout.
   Unset is the off switch: every render stays byte-identical, so a fresh stack is unaffected.
2. `ORG_FILTER=<one org> bash scripts/fixes/t36-openrouter-byok.sh` → read back
   `kubectl get egresspolicies.api.kagent.dev -A -l fleet.local/org-id=<uuid>`, then run it for all orgs.
3. A live BYOK turn through `deepagent` (the runtime that actually failed) and a re-read of the
   Credentials tab showing `wired: true`. **Consequence to confirm, not assume:** those turns record no
   `ai.usage` event, so LLM spend moves to the org's own OpenRouter bill while
   `fleet.actor_compute` and the sessions/turns rows keep writing.
4. A 401 *after* wiring is the org's own key being refused by OpenRouter, not a substitution defect.

Steps 1–3 were deferred rather than started because the quiet-window rule (load < 6) was unmet at
implementation time; the merge is reversible per org with `helm rollback <release> -n <ns>`.


## Per-tenant OpenRouter BYOK, take 2: inside LiteLLM (2026-12-06b) — **supersedes the section above**

The section above describes the direct-dial design. It was implemented, reviewed as PR #417, and
**rejected before deploy** on the rule the user set: *"openrouter calls will be via litellm only.
just it would be with private key or without."* Bypassing the proxy deletes `flexprice_callback`, so
a BYO turn records no `ai.usage` row, prices against no credit-rate card, and leaves no Langfuse
trace. The old text stays as the audit trail of what was tried.

**Step 0 falsified the replacement's own mechanism too.** The plan was LiteLLM team-scoped
deployments (`access_groups` + a per-org group grant). `deploy/litellm/scripts/byok-probe.py` proved
against 1.108.14, live:

| Gate | Result |
|---|---|
| team-scoped deployment | refused — "You must be a LiteLLM Enterprise user", before the store check was reached |
| shared alias + access groups | **hijack**: `get_model_list` consults wildcards only when the literal list is empty, and the group filter passes candidates through when no group intersects — so one org's literal row answered for them all |
| anchored prefix routing | **works** for a *grant* pattern; **not** as a stored `model_name` — see the correction below |
| `store_model_in_db` | required at *values-file* time: a runtime `/config/field/update` persists but does not flip the live process |

**The wildcard half was falsified on the first live wire (2026-12-07).** `POST /model/new` does not
store `<token>/openrouter/*` as one row: it *expands* a `*` in `model_name` into one row per
catalogued upstream model and drops the provider segment, so the org got 21 rows named
`<token>/<author>/<model>` — none of which is the name the agent dials. The read-back in
`wireOpenRouter` caught it (`… the org prefix does not resolve to it`), which is exactly what the
check is for. The shipped shape is therefore **one explicit deployment row per catalog model**
(`model_name = <token>/<model>`, `litellm_params.model = <model>`) and the `*` survives only inside a
key **grant**, where no expansion happens. `set_deployment_model_name()` is no longer on the path.

So the org's **uuid token** is the isolation boundary: credential `byok-<orgToken>`, one deployment
per model under `<token>/openrouter/`, isolation by exact name rather than by a matcher. Nothing
Enterprise-gated, no team object to keep in sync, and the render delta collapses to one field —
`model` — which is why there is no new `EgressPolicy` and no deployment switch any more.

**Landed** (`apps/control-plane` 395/395, `packages/shared` 45/45, sidecar 37/37 python, both `tsc`
clean):
- `src/onboarding/names.ts` — `byokModelDir` (the row directory) / `byokModelPrefix` (the *grant*
  pattern only) / `byokCredentialName` / `byokWorkspaceSlug` / `byokModelName` / `byokKeyGrants`, all
  derived from the immutable org uuid, never the slug (a rename
  must not orphan a workspace).
- `src/clients/litellm.ts` — credential + deployment + `key/list?key_alias` calls; `src/clients/openrouter.ts`
  — new management client (workspaces, scoped inference keys, revoke by hash), the key read per call
  from `secret/litellm-fleet-admin` and never returned to a route.
- `src/onboarding/byok.ts` replaces `rewire.ts` (deleted): `ensureOpenRouterCredential` (credential
  strictly before the rows that name it, then a reconcile — replace stale, create missing, re-list
  rather than subtract what the API claimed to accept), `grantOpenRouterPrefix`, `mergeByokModels`
  (names only), `wireOpenRouter`, `unwireOpenRouter` (reports by re-listing, since one
  `/model/delete` under the prefix can clear the whole family), `byokStatus`. The single predicate
  `byokPrefixedModels(catalog)` in `tenant-values.ts` decides which rows get prefixed at render time
  *and* which the wiring creates, so the two cannot drift.
- `deploy/litellm/values-base.yaml` — `store_model_in_db: true`; `scripts/setup/s03-litellm.sh` —
  generates `LITELLM_SALT_KEY` (without it, credentials encrypt under the master key and a master-key
  rotation silently orphans every tenant's BYOK row) and creates the **empty**
  `secret/litellm-fleet-admin`; `deploy/bff/rbac.yaml` — the get-on-that-Secret note.
- Metering: `flexprice_callback.py` gained `catalog_model()` to strip `^[0-9a-f]{8}/` before pricing.
  Without it a BYO `:free` route priced at the provider default and the Flexprice meter row read
  `ZeroSpend` — a divergence between what the org spent and what it was billed, found while writing
  the sidecar tests, not in production.
- Onboarding (`steps/key.ts`, `steps/workflow.ts`), offboarding (`offboarding/steps.ts`), the SPA
  Credentials tab (pasted-key vs platform-minted wording, a "Mint a workspace key" button gated on
  `mintable`), `src/a2a/contract.ts` advice, and `scripts/fixes/{t26-tenant-model-catalog,t36-openrouter-byok}.sh`.
- A real runtime bug the new tests caught: `createInferenceKey` built its body with the shorthand
  `{ name, … }`, which bound the DOM global `name` → `ReferenceError: name is not defined` on every
  mint. `tsconfig` only excludes DOM *types*, not the DOM lib, so TypeScript could not see it.

**Not yet done** — code in the tree, cluster untouched:
1. **Operator:** fill `secret/litellm-fleet-admin` with an **ORGANIZATION-scoped**
   `OPENROUTER_MANAGEMENT_KEY` (an inference-scoped key is refused by the workspace API). Until then
   `mintable` is false and only pasted keys can wire.
2. **Operator:** rotate the expired platform `OPENROUTER_API_KEY` in `secret/litellm-fleet-secrets` and
   `kubectl -n litellm rollout restart deploy/litellm`. Discovered while probing: every
   `openrouter/*` row in the cluster was outage-ing with 401, which is also why the probe's gates D/G
   were skipped — the selection proof needs a credential the vendor accepts.
3. Rebuild the BFF (`scripts/fixes/rebuild-bff.sh`, so `dist/onboarding/byok.js` exists), then
   `bash scripts/30-litellm.sh` in **full** mode (the `--callbacks-only` branch skips the helm upgrade
   that carries `store_model_in_db`) with load < 6 first.
4. `bash scripts/fixes/t36-openrouter-byok.sh --status` → then `ORG_FILTER=<one org>` → then all orgs,
   with `MINT=1` for orgs that never pasted. Read back `/model/info`, `/credentials/by_name/byok-<token>`
   (masked), and one project key's `models`.
5. **Decisive live check, still owed:** a `deepagent` turn for a wired org, then the org's
   `spend/logs` row non-zero **with** `fleet_org`/`fleet_project` tags — proving BYOK did not cost the
   metering that was the whole reason for routing it through the proxy.
6. Follow-up, out of scope here: kagent/claude/codex-bound rows keep the bare alias, so those runtimes
   dial the org's key only when the *platform* key is valid. Per-org routing for a controller-translated
   ModelConfig would need the key to reach the proxy, not the Actor — same conclusion as §4 of
   AUTH-CONFIGURATION.
