# Beep demo — a deepagent that re-skins a game and opens a PR

The demo answers one question on stage: *can an agent take an existing repository, make a
scoped change a non-engineer asked for, and ship it behind a review?* It picks a game, asks
for a title and a theme, changes the theme, and opens a pull request whose CI deploys a
preview.

## Run it

```bash
export DEMO_GITHUB_REPO=archagentix-dev/games-demo
npm run demo:bootstrap        # create the namespace, worker, agent, and workflow
npm run demo:check            # verify, write nothing (exit 1 when a prerequisite is unmet)
npm start
```

`demo:bootstrap` is idempotent — the second run reports `unchanged` for every step. Use
`--dry-run` to see the commands, `--verbose` for detail, `--org <id>` to target one tenant.

Then: sign in → Agent workspace → **Agent as a Demo Agent** → **Demo Workflow** → run →
answer "catan", "Neon Isles", "midnight neon". Confirm it asked for the game, then for the
title and theme, *before* touching any file.

## The three things the script stands up

**Default namespace** — the Substrate *atespace*, `tenant-<deployment_slug>`. The script
computes it with `resolveSubstrateAtespace()` rather than inventing a name, because the
provisioner that creates the namespace and the planner that dispatches into it must agree
(`packages/shared-core/src/provisioning/naming.js`). It then *verifies* the name appears in
`SUBSTRATE_ALLOWED_ATESPACES` and **never widens that list** — code keeps it empty on
purpose, since a permissive hardcoded list is what once made an unbound org routable into
another tenant's space.

**Default worker** — the `WorkerPool` CR. Its **name is the contract**: `ate-controller`
stamps `ate.dev/worker-pool=<name>` on the pods and the planner sends that same string as
`workerSelector`, so a pool named anything else leaves every actor `Pending` with no error
anywhere. The script resolves the name through `resolveSubstrateWorkerPool()` and fails
loudly if `SUBSTRATE_WORKER_POOL` disagrees with it, instead of quietly defaulting.

**Demo agent** — `beep-demo` ("Agent as a Demo Agent") is a per-tenant **copy** of the
platform `beep` template. Copying rather than sharing is deliberate: the cross-tenant access
model is unresolved, and nothing here may let one tenant read another's data. The copy is
marked `custom: true`, which is also what makes the tenant able to delete it.

## Where the fixed rules actually come from

Worth knowing before editing either copy:

`packages/shared/src/agent/workflows/beep.workflow.js` is what a deepagent run obeys.
`packages/shared-core/src/workflow-defaults.js` is what the designer displays and what the
kagent publish path renders. Both import `BEEP_SYSTEM_PROMPT`, and a test asserts they
resolve to the same text.

There is no code path from an agent **profile** to a **run**. `buildAgent` reads
`workflow.systemPrompt` off the descriptor object, `loadWorkflow()` only knows names that
exist in the image, and nothing on the substrate path reads `getAgentProfile` — so editing
the profile's `systemPrompt` changes the card in the UI, not the agent's behaviour. To move
the rules, edit `BEEP_SYSTEM_PROMPT` once.

One constraint on that text: `workflow/model.js` `plainText()` deletes every `<` and `>` on
write. A placeholder like `games/<slug>` is therefore **stored as** `games/slug` — a path the
agent cannot use. The sanitizer is the store's injection defence and stays; write the
fixtures inside it. `workflow-defaults.test.js` enforces this for every default.

## The repository, and why the token is nowhere near it

`DEMO_GITHUB_REPO` is a non-secret `owner/name` pointer. It is allowlisted into the agent
shell (`repository-broker.js` `SAFE_ENV_KEYS`) so the agent can name what it is working on.
When it is unset the agent is instructed to stop rather than guess a repository, and
`demo:check` exits 1.

The GitHub token never appears in an agent environment, in `.env`, or in this script — the
script only reports whether it is present. It lives encrypted in the per-org vault under
`githubToken` (`PUT /api/v1/settings/org/secrets`), and the egress proxy sidecar injects it
on outbound calls; the agent holds only the sentinel. A run that pushes via
`https://user:token@github.com/...` would persist the token in `.git/config` and the reflog,
so the demo must use the brokered repository tool instead.

## Repo contract (`games-demo`)

The demo is reliable only if a theme change is a small, mechanical edit. The repository
owes the agent:

- `games/<game>/src/theme.css` — one `:root` block of named colour tokens, with the game's
  own styles reading `var(--token)`. Without it "change the theme" means finding every
  hard-coded colour literal (catan shipped 35, with zero custom properties).
- a title slot, and one `scripts/set-title.mjs` that writes it — so "give it a title" has one
  mechanical path rather than three prose instructions.
- branch protection on `main`, and Actions that deploy a `demo/**` branch to a preview URL.

Both games are static sites (PeerJS public broker, no server; `vite-plugin-singlefile`), so
they belong on a static host — Firebase Hosting or a Cloud Storage website bucket. Not Cloud
Run.

## Known gaps

- **The Repository tab needs the durable pipeline.** It is built: the details rail has a
  Repository tab that reads the run this thread started, and shows the repository, branch,
  commit, the pull-request link, and one row per stage. The join is a single
  `pipelineRunId` field persisted on the conversation record when admission creates it
  (`pipeline-admission.js` → `store.js` `addConversation`), which is why the tab survives a
  reload and a re-selection from the conversation list. It reads only server-authored data —
  `run.start.request.repository` for the identity and `stages[].result.output` for
  `branch`/`review`/`artifact.commitSha` — both scrubbed of credentials by
  `copySecretFreeJson`, so no agent prose is parsed.
  That run only exists when `PIPELINE_ORCHESTRATOR_ENABLED=true`. **The flag defaults to
  false everywhere** (`.env.example`, `cloudbuild.yaml`, `deploy/gcp/deploy.sh`,
  `.github/workflows/deploy.yml`, `config.js`), so on a default stack the tab falls back to
  "No run for this thread" and the demo must be shown on a stack where it is enabled.
  The legacy queue path returns no `runId`, so the same fallback is what an operator sees
  there. There is no deploy/preview URL in the rail: the pipeline `deploy` stage is retired
  and the broker's `deploymentReceipt` is not part of stage output, so the tab shows the
  pull request and leaves the preview to GitHub Actions.
- **Designer graphs do not start runs.** Saving a graph and publishing an agent node are
  persistence and kagent/substrate publishing only; there is no graph→execution wiring, and
  the gateway wires no `substrateAdapter`, so `POST /agents/:id/publish` returns
  `substrate_not_configured`. The demo runs on the platform planner/coder path today.
- **Cross-tenant access is deferred** by request. Every tenant gets its own copy.
