# kagent-tenant

One Helm release per tenant: a ModelConfig, a Harness, an AgentTemplate and an
Agent — plus an EgressPolicy for any agent that dials outside the cluster. Objects
are named `<namePrefix><kind>-<name><nameSuffix>` (see [Naming
modes](#naming-modes)) and labelled `kagent.dev/tenant=<tenant.id>`.

Application code installs it directly — nothing here depends on Terraform:

```sh
helm upgrade --install northwind ./charts/kagent-tenant \
  --namespace kagent \
  --set tenant.id=northwind \
  --set tenant.snapshotRoot=gs://symphony-snapshots-prod/northwind
```

## Naming modes

The chart composes object names from two optional values, so one chart serves every
placement the fleet uses. `tenant.id` stays the label value and the snapshot segment
in all three; it is only the default prefix.

| mode | `namePrefix` | `nameSuffix` | agent name | Secret |
|---|---|---|---|---|
| omitted (legacy/platform) | `<tenant.id>-` | `` | `acme-agent-worker` | `litellm-acme-default` |
| shared namespace | `""` | `-<token>` | `agent-worker-60c90971` | `secrets-litellm-60c90971` |
| private namespace | `""` | `""` | `agent-worker` | `secrets-litellm` |

Both must be settable to the empty string, which is why the chart tests `hasKey`
rather than `default`: `default` cannot tell "unset" from "deliberately empty", and
"deliberately empty" is the whole point of the private-namespace mode.

`apps/control-plane/src/onboarding/names.ts` is what decides which mode a tenant is
in; `ci/values-{fleet,shared,dedicated}.yaml` are the three fixtures that pin the
contract.

## What a tenant is here

A tenant is a **name decoration, a credential reference and a snapshot root** — not
necessarily a Kubernetes namespace. Everything lands in `namespace:` (default `kagent`).

That is forced by kagent, not chosen for convenience:
`Harness.spec.substrate.workerPoolRef` is a `LocalObjectReference` resolved in
the Harness's own namespace (`compiler.go:169` in kagent's translator), so every
Harness must sit in the namespace that holds its WorkerPool. **A namespace shares one
pool, and therefore shares actor compute, with everyone else in it.** That is why a
shared namespace needs the per-org `nameSuffix`: two releases with identical names in
one namespace do not fail, they adopt each other.

### Isolation you get

**Data isolation is enforced.** Substrate mints a per-actor storage grant scoped
to that actor's prefix under the snapshot root, and rejects any prefix that is
not the backend's own scheme. Tenant A's actor cannot read tenant B's snapshots
even from the same namespace, because the credential it is handed does not
extend to B's prefix.

**Credentials stay out of the render.** `models[].apiKeySecret` and
`egress[].destinations[].authentication.secretRef` reference a Secret by *name*, and
the fleet keeps one Secret per tenant even in a shared namespace, so no tenant's
release names another's credential values.

### Isolation you do not get

**There is no API isolation.** Kubernetes RBAC has no way to scope a verb to a
resource *name*, so anyone with `get` on `agents.api.kagent.dev` in the namespace can
list every tenant's Agent, Harness, ModelConfig and Secret *names*. Names carry a
tenant token in shared mode, so this reveals which tenants exist — never their values.

**A shared namespace holds every shared tenant's Secrets, but nothing here grants them.**
Names are how tenants are told apart in `tenant-common`, not boundaries: the namespace carries one
`secrets-litellm-<token>` per tenant and RBAC cannot see the difference between them. What it *can*
scope is the service account, and on the reference cluster that is what stops the read — measured,
not assumed:

```
kubectl auth can-i list secrets -n tenant-common --as=system:serviceaccount:tenant-common:sa-common   # no
kubectl auth can-i get  secrets -n tenant-common --as=system:serviceaccount:tenant-common:sa-common   # no
```

`sa-common` is `template.serviceAccountName` of `pool-common` and no binding names it, so a
shared-mode worker's projected token authorises nothing. Anyone with `get secret` in
`tenant-common` — a human, or a role you choose to bind to that account — would read every shared
tenant's LiteLLM virtual key and Qoder job token, so a shared-mode tenant remains a **capacity**
decision rather than a security boundary. The dedicated mode puts one tenant in `tenant-<uuid>` with
its own pool and its own `secrets-litellm`, and that is the configuration to reach for when tenants
must not read each other's credentials. Re-run the two `auth can-i` lines above in your cluster
before relying on either answer; the worker image has no shell, so a `kubectl exec … kubectl get
secret` probe will not work there.

The `kagent` namespace default in `values.yaml` is the widest case of the same thing —
platform-installed tenants share the pool *and* the namespace there by design.

## Model defaults

`litellm:` supplies the defaults every model inherits, so a tenant never holds a
provider key — the ModelConfig references a Secret **by name**, and the platform
creates it. Any model may override `baseUrl`, `apiKeySecret`, `apiKeySecretKey`,
`stream` and `defaultHeaders`.

`apiFormat` is the CRD enum verbatim: `responses` or `chatCompletions`. Note the
camelCase — `chat_completions` is rejected by the API.

## Reaching a third-party endpoint

An override set is enough to leave LiteLLM: a model with its own `baseUrl` dials
that host, and `egress:` grants it. A model's key only reaches the wire at the
gateway — a destination's `authentication` replaces the named header (default
`authorization`, with an optional `prefix`) using `secretKeyRef`, so the runtime
sends a placeholder and the real credential never enters the Actor. Bind the
policy from `agents[].egress`; kagent reports `EgressPolicyNotFound` on the Agent
if the name is absent, which is why the render checks the reference.

`authentication` is per destination and requires an **exact** origin — kagent
rejects a wildcard with "authentication requires an exact HTTP(S) origin". So a
policy that authenticates `https://api.example.com` and also needs
`https://*.example.com` lists the wildcard as a destination with no
`authentication` block. Several exact origins may share one credential, and a host
whose `Authorization` the runtime derives from a signature must be granted
*without* `authentication`, or the rewrite invalidates the request it signs.

`ci/values-fleet.yaml` (legacy), `ci/values-shared.yaml` and `ci/values-dedicated.yaml`
are the three render fixtures — `ci/values-fleet.yaml` doubles as the backward
compatibility gate: with no `namePrefix`/`nameSuffix` it must render byte-identically to
the pre-refactor chart, because releases installed under those names are live.
`ci/values-{kind,gke}.yaml` cover the platform namespace and GCS, and
`ci/values-invalid.yaml` is the negative fixture: `helm template` must exit non-zero on
it (see the header for the five defects it carries).

`Harness.spec.env` remains the one place a secret must *not* appear, and an
`EgressPolicy` spec does not carry a value either: both reference the Secret by
name.

## Validation at render time, not apply time

`templates/_helpers.tpl` fails the render for the mistakes that otherwise apply
cleanly and then never reconcile:

- `tenant.id` must be an RFC1123 label. It is also a snapshot path segment, so
  the rules are taken from their intersection and `atespaces` is refused.
- `tenant.snapshotRoot` must be `s3://…` or `gs://…`, with every segment matching
  Substrate's own `^[A-Za-z0-9_-]+$` check.
- `harnesses[].type` must be one of `kagent|codex|claude|byo` (the CRD enforces
  `ExactlyOneOf`), `byo` requires both a digest-pinned `image` and a `command`,
  and `codex`/`claude` reject `command`/`args`.
- A `byo` Harness may not put a credential name (`QODER_API_KEY`, `QODER_PAT`,
  `QODER_REFRESH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`,
  `LITELLM_API_KEY`, `DEEPSEEK_API_KEY`) in `env`: `spec.env` has no `valueFrom`, so
  the value would be plaintext in the release, visible to `helm get values` and every
  Actor snapshot.
  Reference the Secret from `models[].apiKeySecret` / `apiKeySecretKey` instead;
  `allowLiteralKey: true` acknowledges the plaintext deliberately. The one value that
  is always allowed is the inert `kagent-egress-placeholder`, which is what an
  OpenAI-compatible `byo` runtime is handed so its own client
  will build a request: the header is rewritten *after* it leaves the sandbox, at the
  gateway for `qoder` and at the tenant LiteLLM origin for every model dialed through
  the proxy, so no secret ever lands in the release. `OPENROUTER_API_KEY` is on the ban
  list because an organisation's OpenRouter key has no cluster-side reader at all — it is
  a credential row inside the proxy, selected by the model name (see
  `docs/AUTH-CONFIGURATION.md` §8), and a per-tenant `EgressPolicy` for openrouter.ai was
  the rejected design: direct dialling drops the Flexprice callback and the Langfuse trace. A
  `QODER_JOB_TOKEN` that carries a live `jt-`/`jrt-`/`pt-` value is refused even
  with that acknowledgement — the CLI must be handed the inert envelope, because a
  real token is frozen into the ActorTemplate snapshot and cannot be rotated.
- Every entry needs a `name`, and names must be unique within a list — two
  entries sharing one would render one object and silently drop the other. The
  assembled `<namePrefix><kind>-<name><nameSuffix>` must also fit Kubernetes'
  63-character name limit, which the prefix and suffix spend too: a long catalog id
  fails the render instead of applying an object no reference can name.
- `egress[]` entries need at least one `destinations[].origin`, and any
  destination with `authentication` needs a `secretRef` with both `name` and
  `key` on an exact origin: a policy that grants nothing applies cleanly and then
  never turns `EgressPoliciesApplied` True on the Agent.
- Within one policy an origin appears once (two entries would leave "which
  authentication wins" undefined), and `authentication.secretRef.key` may be `key`
  — the tenant's LiteLLM virtual key — only on the destination that *is* the tenant's
  LiteLLM origin (`litellm.baseUrl`, stripped to `scheme://host:port`). Any other
  origin would be handed the platform's billing credential. That is how a `byo`
  runtime with no controller translator reaches the model — any `byo` one except
  `qoder`, which dials a vendor cloud. The
  in-cluster origin and the virtual key belong together, and the match is exact, so a
  typo'd host is refused rather than silently granted.
- Every `egress[]` entry is referenced by at least one agent. A policy nothing
  binds reports Ready while sitting in the namespace as an unexamined grant.
- `templates[].modelConfig`, `agents[].template`, `agents[].harness` and every
  `agents[].egress` name must refer to entries in this same release.

`memory` and `compaction` pass through verbatim, so their CEL rules stay the
CRD's job rather than a second copy that can drift. Because the passthrough is
undecorated, a `modelConfigRef` inside it must carry the full assembled name for the
mode: `<tenant>-model-<name>`, `model-<name>-<token>`, or `model-<name>`.
