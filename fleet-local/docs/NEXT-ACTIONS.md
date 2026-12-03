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
    gone and the library renders the parts. Still contract +
    plumbing: nothing emits a thought part yet (PR 4).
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
- **PR 4 — make the unreachable features real:** `mcp_require_approval` in the
  tenant chart (no Agent CR sets `requireApproval` today), HITL extension
  declaration + approval payload, and thought-part emission. The card already
  advertises `https://kagent.dev/extensions/hitl/v1`, so only the CR field and
  the harness emission are missing.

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
  passed: `codex exec -i`, `opencode run -f` and pi's `@files` exist on a laptop's current build but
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

## Bundle builds: harness + plugins → image → tenant Harness (landed 2026-11-27, unverified live)

An owner picks a runtime and plugin packs in the SPA's **Bundles** tab; the BFF
renders the catalog's requirement lines into a Dockerfile, runs a Cloud Build job
that pushes to Artifact Registry, and appends `bundle-<runtime>` (+
`bundle-<runtime>-worker`, labelled experimental) to the tenant release. Nine
steps on the generic run-machine (`src/bundle/steps.ts`, `src/bundle/run.ts`), so
a BFF restart mid-build resumes on the same Cloud Build id.

Shipped and green locally: the root catalog gained `requirements.dockerfileAlpine[]`
(+ validator + `plugins:check` parity), `packages/shared/src/bundle-bases.ts`
(all ten `current: true` runtimes), the generator, the GCP client, the routes,
`mergeTenantBundles`, and the wizard. `cd fleet-local && npm test` = 254 + 38;
`helm template` confirms a `byo` bundle renders `workload.command`, a `claude`
bundle renders none, and an unpinned image renders zero bundle objects.

**Egress (added in review, 2026-12-03):** a `byo` bundle has no controller
translator (#376), so its Agent must name an `EgressPolicy` or the model call
leaves the Actor unauthenticated. `bundleEgressGrants` keys that on the *base*
runtime — `qoder` for a Qoder-CLI image, `litellm` for anything else, plus the
`otel` hop every BYO harness advertises (#377) — and `mergeTenantBundles`
reconciles the policy list in both directions, because the chart fails an Agent
that names a missing policy and an orphan policy alike. A release that needs the
`qoder` policy and does not have it is built from `deps.bundleEgress` (the
origins are config, rendered nowhere in the values); if neither is present the
apply step throws instead of rendering a worker that fails on its first turn.
What this does **not** buy: the six non-dispatchable BYO bases also need their
own model env names (`OPENAI_API_KEY`/`OPENAI_BASE_URL` versus `DEEPSEEK_*`),
which `BUNDLE_BASES` does not carry. The grant makes the route substitutable, not
the image configured — flipping `dispatchable: true` for one of them needs that
column too, plus gate 5 below on a live cluster.

**Identity (after rebase on #392, 2026-12-03):** the bundle builder authenticates
GCP with a service account JSON **file** (`GCP_SA_KEY_PATH`, mounted from the
optional `fleet-bff-gcp` Secret), while #392 made the Firestore BYOK intake
resolve ADC through **Workload Identity**. Two identities on one pod is the shape
this repo has warned about, so before this ships hosted either bind
`fleet-bff`'s k8s SA to the builder SA and drop the key file — the client reads
ADC then, and the AR/Cloud Build scopes are the same — or record why a separate
key is kept (an isolated Cloud Build identity that no request path can reach).
Not a blocker on kind, where neither is used.

**Dialability (after rebase on #394, 2026-12-03):** #394 made the picker answer for
the tenant instead of the platform — `chatModels()` intersects `FLEET_MODELS` with
the agent names the **onboarding record** wrote down, and `assertTenantModel()`
refuses an explicit out-of-set choice with `reason: model_unavailable` before it
dials. A bundle worker is appended to the release after onboarding, so its name is
never in that record: a `bundle-<runtime>` Harness gets no picker entry, and a
hand-typed `model: "bundle-claude"` is now refused rather than hanging. That is
correct behaviour, not collateral — the agent exists but has no model id in the
catalog, and `agentModel()` reading `<slug>-agent-bundle-<runtime>-worker` yields a
segment nothing else defines. Gate 2 is therefore a **direct** dial (an A2A/AG-UI
call at the agent, or `kubectl exec`), not a browser turn, until either the wizard
registers a catalog row for a built bundle or onboarding re-reads the agent list.
Deciding which is open product work, and it is the item between "the image built"
and "an owner can use it".

**Image pin (after #394):** the `QODER_RUNTIME_IMAGE` digest this branch carries is
the post-#377 build, which predates the attachment work — so a bundle or a catalog
agent on that image describes an upload instead of placing it. #394 says the same for
its own drivers: nothing reaches an actor until
`.github/workflows/build-runtime-images.yml` runs with `rebuild: all` and the digests
in `deploy/bff/configmap.yaml` and the chart's `harness.yaml` move with
`runtime-images.csv`. Bumping them is gate 1's sibling, not this branch's edit.

**Not done — needs a cluster and a GCP project (the gates below are the only
proof that counts):**
1. Run `docs/SETUP-ENVIRONMENT.md` step 12, then a live `claude` + `graphify,
   code-review-graph` build end to end. Close the tab mid-`poll`, reopen, and
   confirm the run resumes and the GCP console shows exactly **one** build for
   that key.
2. `kubectl -n org-<slug> get harness bundle-claude -o yaml` shows a
   `<region>-docker.pkg.dev/...@sha256:` ref, then turn one against
   `bundle-claude-worker` **directly** (see Dialability above — the picker does not
   offer it) — and inside it `graphify --version`, which is the actual question this
   feature answers.
3. Negative: an AR repo with no `allUsers` reader must fail **`verify`**, not
   pass `apply`; a `kind` run with no mirror must fail `mirror` with the
   copy-pasteable command and then succeed after `scripts/bundle-mirror.sh`.
4. Six of the ten bases are `dispatchable: false` (docs/RUNTIME_IMAGES.md): the
   wizard marks them buildable-but-not-runnable. Decide whether to hide them
   once kagent gains the engine keys, and whether the per-org concurrent-build
   cap (`submit` spends real Cloud Build seconds) is needed after owners click it.
5. Confirm the BYO grant on a running tenant: a bundle whose base dials LiteLLM
   must complete a chat turn with `kubectl -n org-<slug> get agent
   <slug>-bundle-<runtime>-worker -o yaml` showing
   `.spec.egressPolicyRefs`, and the `EgressPoliciesApplied` condition turning
   True. No pack has a `qodercli` matrix column yet, so a `qoder`-base bundle
   cannot be selected today — that half of the grant is unit- and
   `helm template`-verified only until the catalog grades a pack against it.
