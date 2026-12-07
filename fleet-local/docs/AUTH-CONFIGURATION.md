# fleet-local — authentication configuration (setup step 10)

The identity contract from browser to actor. Everything here is installed by
`scripts/setup-env.sh` steps 1/3/7/8/9; this page documents the resulting
configuration and WHY each piece exists (provenance: plan §"Identity & header
contract", T-08, T-09 work).

## The chain in one picture

```
browser ─TLS(mkcert)─► ingress-nginx ─strip spoofables─► oauth2-proxy ──► BFF / kagent-UI
                          │                                │
                          │            Google OIDC (auth code + prompt=none silent reauth)
                          ▼                                ▼
              kagent controller :8083  ◄──Bearer <Google ID token>── (via UI forwarding / BFF)
              auth.mode=trusted-proxy, userIdClaim=email
                          ▼ actor bootstrap through atenet-egress (Gateway injects actor JWT)
              gVisor actor ──team virtual key + ModelConfig.defaultHeaders + baggage──► LiteLLM
              LiteLLM ──fleet_metadata pre-call hook──► Flexprice ai.usage + Langfuse (UUID identity)
```

Each hop enforces its OWN response deadline, so the shortest one on the path is
the one that fails: nginx `proxy-read-timeout` 1800s, oauth2-proxy
`--upstream-timeout` 1800s (was its 30s default — see T-18). Raising only the
Ingress annotation buys nothing while the proxy in front of the BFF still gives up
at 30s, which is exactly what a cold actor wake overruns.

## 1. Edge — Google OAuth via oauth2-proxy (upstream mode)

* Provider: `--provider=oidc --oidc-issuer-url=https://accounts.google.com`,
  Web client from the Firebase project's GCP console.
  Redirect URIs (must be whitelisted in GCP, https-only):
  `https://app.fleet.dev/oauth2/callback`, `https://kagent.fleet.dev/oauth2/callback`.
* Two proxies (ns `fleet-system`), host-only cookies `_fleet_oauth` /
  `_kagent_oauth` so the two apps never clobber each other's session.
  `--cookie-refresh=55m`, `--skip-provider-button=true`,
  `--upstream-timeout=1800s` (T-18: the 30s default `502`s the chat's long POST —
  `…/api/agui/…` today, `…/chat` before PR 3 replaced it).
* **The two flags that make trusted-proxy work**: `--set-authorization-header`
  (delivers the Google **ID token** as `Authorization: Bearer …` downstream) and
  `--set-xauthrequest` (adds `X-Auth-Request-Email/User/Preferred-Username`).
* Secrets: `fleet-system/google-oauth` (client-id, client-secret, cookie-secret)
  created by `00-prereqs.sh` from exported env; rendered into the deployments —
  never in a committed file.
* TLS: mkcert SAN `app.fleet.dev` + `kagent.fleet.dev` only →
  `fleet-system/fleet-local-tls`; `/etc/hosts` points both at 127.0.0.1. The
  flexprice hosts stay plain HTTP behind the same nginx (unchanged).

## 2. Header sanitisation (nginx) — required, not cosmetic

`deploy/ingress/{app,kagent}.yaml` carry a `configuration-snippet` that sets to
empty every identity-bearing inbound header a client could spoof:
`X-Auth-Request-*`, `X-Forwarded-User/Email`, `X-Fleet-*`, `X-User-Id`,
`X-Agent-Name`. Without it, anyone could `curl -H "X-Auth-Request-Email: ceo@…"`
past the whole chain. Needs controller config `allow-snippet-annotations=true`
(set in `deploy/setup/ingress-nginx-values.yaml`; `10-ingress-oauth.sh` patches
it on older installs). The kagent UI nginx additionally forwards only the
allowlist in `ui.additionalForwardedHeaders` and always strips `X-User-Id` /
`X-Agent-Name` itself. Verify with gate point 10 in `verify-e2e.sh`.

Transient gotcha: repeated silent reauth (`prompt=none`) round-trips can leave
duplicate `_fleet_oauth` cookies → "Unable to find a valid CSRF token". Clear
site cookies for app.fleet.dev; it does not indicate misconfiguration.

## 3. kagent controller — trusted-proxy

`deploy/kagent/values-base.yaml` (fresh) ≡ `deploy/kagent/values-patch.yaml`
(patch of an existing release), one shape:

```yaml
config.server.auth:
  mode: trusted-proxy      # valid modes: insecure | trusted-proxy
  userIdClaim: email       # principal = trusted-proxy:https://accounts.google.com:<email>
ui.additionalForwardedHeaders: [X-Auth-Request-Email, X-Auth-Request-User, X-Auth-Request-Preferred-Username]
```

**Security model — read this twice:** trusted-proxy parses the Bearer JWT
claims WITHOUT verifying the signature. A self-signed token with a valid-shaped
`email` claim is accepted (that is exactly how the headless wake probe works).
The ONLY thing making this safe is the NetworkPolicy:

`deploy/networkpolicy/kagent-controller.yaml` (name `kagent-controller-ingress`,
ns `kagent`) admits :8083 from exactly three sources:
1. ns `kagent` (UI/tools),
2. ns `fleet-system` (BFF + oauth2-proxy),
3. ns `ate-system` **AND** `app=atenet-egress` — the actor bootstrap path (T-08).
   Remove it and every golden build dies on `GetBootstrapConfig` with ~3 s
   upstream connect timeouts; add loose selectors and you expose an
   impersonation endpoint. Keep it verbatim.

Background jobs from the BFF authenticate with a service-account token
(TokenReview-able) instead of a user ID token.

**Cluster preconditions live OUTSIDE helm.** Two objects the controller's own
postgres auth depends on are owned by the substrate install, not the kagent
release: the podcertificate-controller signer allowlist arg
`--postgres-client=kagent/kagent-controller=kagent_owner_user,kagent_readwrite_user`
(added to a deployment `kubectl apply`-ed by ate-setup) and the
`hostssl atepg kagent_owner_user,kagent_readwrite_user all cert` line in the
`postgres-config` ConfigMap's pg_hba.conf. A substrate rerun (setup step 6)
reverts both silently, and the kagent ns label `ate.dev/api-access=true`
(gate §1a) is likewise re-rendered by the parent release. `scripts/setup/s07-kagent.sh`
therefore re-asserts all three on every run — do not treat a green step 6 as
permission to skip step 7 (details: TROUBLESHOOTING.md T-15 items 11–14).

## 4. Actor egress bootstrap — the second, invisible auth layer

Actors hold no raw third-party credential. Their first action is
`GetBootstrapConfig` to `kagent-controller.kagent.svc:8083` **through the
atenet-egress agentgateway**, whose `substrateEgress` policy
(`cm/atenet-egress-agentgateway-config`, preview gate `GoldenEgressPolicy`)
injects the bootstrap `Authorization: Bearer <actor JWT, aud=kagent-bootstrap>`
minted via the credential provider. Delete that policy and the gateway rejects
every tunnel itself ("missing substrate egress request policy"). Actor→LiteLLM
traffic uses the per-org **team virtual key** only; provider keys never enter
an actor container env.

A provider key can join that picture in exactly two ways, and both keep the raw
secret out of the sandbox:

* **EgressPolicy substitution on the vendor origin** (Qoder). The BYO harness is
  handed the inert `kagent-egress-placeholder` and the gateway rewrites the
  header on the way out — `egress-qoder*` authenticating `qoder.ai` from
  `<tenant Secret>.QODER_API_KEY`. Only `byo` Harnesses can take this shape: a
  kagent-row's ModelConfig is translated by the controller with no policy in
  between, so pointing one at a vendor key would put that key in the Actor's env.
* **A credential row inside the proxy** (OpenRouter). The tenant's own key never
  sits in a cluster object the Actor can read; it lives in LiteLLM's encrypted
  credential store and is selected by the *model name* the harness asks for
  (`<orgToken>/openrouter/…`), so the run still transits the proxy and the
  Flexprice callback, the team budget and the Langfuse trace all survive (§8).
  Direct-dialling openrouter.ai was the earlier design and is the one thing this
  layer forbids: it deletes all three.

## 5. Identity below the controller — UUID convention

One canonical UUID per org / project reused verbatim everywhere (minted by the
wizard; adopted, never re-minted, on re-runs):

| Hop | Carries | Mechanism |
|---|---|---|
| BFF → controller | user ID token + `traceparent` + `baggage: fleet_org_id,fleet_project_id,fleet_user_id` | kagent proxy |
| hosted edge → controller | the same headers, inside a relay envelope | `role=edge` cannot dial :8083 (the NetworkPolicy admits kagent, fleet-system and ate-system/atenet-egress by namespace, and a Cloud Run source IP is none of them), so `kagent/relay.ts` POSTs `{method, path, headers, body}` to the provisioner's `/internal/cluster/a2a`, authenticated with `FLEET_PROVISIONER_TOKEN` in the *relay request's* Authorization header. The provisioner sets the Authorization it dials kagent with from the envelope, so the agent JWT — never the platform token — is what the controller's trusted-proxy parser reads, and the identity above is unchanged by the split. The path is the only caller-supplied part: `/agents/<ns>/<name>` (plus the card suffix), two DNS labels, and the host comes from the provisioner's own `KAGENT_CONTROLLER_URL` |
| actor → LiteLLM | `baggage` survives (`OTEL_PROPAGATORS=tracecontext,baggage` in Harness env) + `x-fleet-org-id` / `x-fleet-project-id`, **where the harness can add a header** — claude/codex ModelConfigs reject `defaultHeaders` (T-28), so those runs carry no fleet header at all | the tenant virtual key identifies the org; headers are the fallback, not the source |
| LiteLLM → billing | vendored `flexprice_callback` prices each call from the gateway's own marked-up cost (`cost_margin_config` in `deploy/litellm/config.yaml`, which makes the logged spend a CREDIT figure) and posts `ai.usage` with `external_customer_id = <org uuid>` (bare, no prefix); `deploy/billing/credit-rates.yaml` is the fallback for a model or provider the map does not price, and the allowlist of models that are genuinely free. Org order is key `metadata.fleet_org` → `user_api_key_org_id` → header/baggage → `unknown` | `fleet_metadata.fleet_hook` is for Langfuse userId=session attribution ONLY: a pre-call mutation of `data["metadata"]`/`data["user"]` never reaches the logging payload, which LiteLLM snapshots before hooks run |

Budget enforcement is pure configuration: LiteLLM native
`max_budget`/`budget_duration` on org/team/key (429 at limit) + Flexprice
wallet/alerts. No custom enforcement code is deployed. `max_budget` is in credits,
because LiteLLM compares it to the post-margin `spend` it already accrues —
`DEFAULT_PROJECT_BUDGET_CREDITS` (2000) and `DEFAULT_ORG_TOPUP_CREDITS` (50) in
`deploy/bff/configmap.yaml` carry that unit in their names.

## 6. Where every credential lives (rotate accordingly)

| Secret (ns) | Contents | Created by | Notes |
|---|---|---|---|
| `google-oauth` (fleet-system) | client id/secret, cookie secret | `00-prereqs.sh` | from exported env; re-create to rotate |
| `fleet-local-tls` (fleet-system) | mkcert TLS pair | `00-prereqs.sh` | CA trust = `mkcert -install` per machine |
| `litellm-masterkey` (litellm) | proxy admin key | `setup/s03-litellm.sh` (generated) | read inline: `kubectl -n litellm get secret litellm-masterkey -o jsonpath='{.data.masterkey}' \| base64 -d` — never print to shared logs |
| `litellm-fleet-secrets` (litellm) | OpenRouter + Flexprice API keys, URL, env id | `setup/s03-litellm.sh` | delete + re-run step 3 to rotate |
| `litellm-postgres` (litellm) | db creds (copy) | `setup/s03-litellm.sh` | source: `flexprice-postgresql` |
| `litellm-langfuse-keys` (litellm) | Langfuse public/secret keys + host | `30-litellm.sh` | secret key sourced from `langfuse-stores` |
| `langfuse-stores` (langfuse) | postgres pw, salt, encryption key, nextauth, S3 pair, admin pw, LF secret key | `20-langfuse.sh` | generated once; stable across re-runs BY DESIGN (salt/keys are encryption inputs) |
| `fleet-bff-env` (fleet-system) | assembled inline from the secrets above | `50-bff-spa.sh` | re-run script to refresh after rotation |
| same Secret, key `FLEET_PROVISIONER_TOKEN` (fleet-system) | bearer guarding BOTH delegated routes — `POST /internal/cluster/exec` (kubectl/helm) and `POST /internal/cluster/a2a` (the kagent turn relay) — the highest-privilege pair in the split shape, since they run as the SA that can create, patch and delete tenant objects and from inside the allow-set for an unauthenticated A2A port | `55-provisioner.sh`, only when the cluster leg is deployed | minted once and kept on re-run: regenerating it strands a deployed edge at 401 on every onboarding step. Both legs read the one key, so rotation is one edit plus a rollout of both. Rotate it out-of-band (`kubectl patch secret`), never by re-running 55 |
| per-tenant Secret: `litellm-<org>-<proj>` (legacy) / `secrets-litellm-<uuid8>` (`tenant-common`) / `secrets-litellm` (`tenant-<uuid>`) | team virtual key | wizard step 3 | rotate via LiteLLM admin API, then re-secret. The name is mode-dependent — resolve it with `scripts/fixes/_naming.sh`, never by hand; what is **not** dependent is the tenant's `fleet.local/org-id` label, which is how the rotation loop finds the Secret at all |
| same Secret, key `QODER_PAT` (tenant ns) | long-lived Qoder personal access token (`pt-…`) | operator: `ORG_FILTER=<org> QODER_TOKEN=… scripts/fixes/t32-qoder-harness.sh` (Secret → stdin, never argv) | read only by the BFF, never mounted on the Actor; delete the key to disconnect the org. `ORG_FILTER` is required so one operator PAT is never seeded into every tenant's Secret |
| same Secret, keys `QODER_API_KEY` + `QODER_REFRESH_TOKEN` (tenant ns) | control-plane-minted 24h job token (`jt-…`) + its refresh token | the BFF (`src/credentials/qoderTokens.ts`) | derived, not seeded: the loop renews inside the last `QODER_TOKEN_SKEW_SECONDS` and records expiry in the Secret's annotations. `EgressPolicy` substitutes `QODER_API_KEY` as `Bearer …` at the gateway |
| *(no tenant Secret)* LiteLLM `litellm_credentialstable`, row `byok-<orgToken>` (db `litellm`) | the org's own OpenRouter key (`sk-or-…`), pasted or platform-minted, encrypted with `LITELLM_SALT_KEY` | owner: Credentials tab → `POST /api/orgs/:orgId/secure-credential` (mode `byok`); platform: same route with mode `workspace`; `scripts/fixes/t36-openrouter-byok.sh` for tenants that pasted before this existed | one row, one org's prefix, one reader: the `<orgToken>/openrouter/…` deployment rows name it. Re-PUT the row to rotate; never `kubectl` a value. A legacy copy in a tenant Secret is **pruned by t36** once the wiring is confirmed — one home per credential |
| `litellm-fleet-admin` (litellm) | `OPENROUTER_MANAGEMENT_KEY` — the ORGANIZATION-scoped key that creates each org's workspace and mints its inference key | `setup/s03-litellm.sh` creates it **empty**; the operator fills it | deliberately absent from the proxy's `environmentSecrets`: the runtime provisioner clones every container, so a key mounted on the proxy is a key model-generated code can read. Only the BFF reads it, in-process, per mint (§7) |
| `litellm-fleet-secrets`, key `LITELLM_SALT_KEY` (litellm) | the key LiteLLM encrypts stored credentials with | `setup/s03-litellm.sh` (generated once) | unset, the credential table encrypts under the master key, so rotating that master key would silently orphan every tenant's BYOK row |
| `kagent-rustfs-credentials`, `substrate-postgres-*` (ate-system) | platform stores | substrate installer | do not copy fleet-side |
| (no k8s Secret) GCP SA `fleet-bff-firestore` | **identity only** — grants the BFF Firestore get+delete on `secret_shares` for BYOK intake | `setup/s10-gcp-identity.sh` (hosted GKE) | holds no stored key: GKE Workload Identity mints the token at pod start; see §7 |

Rotation rule of thumb: delete the Secret, re-run the owning script (all
idempotent), then `kubectl -n <ns> rollout restart deploy/<app>` where the
consumer only reads env at start. Nothing sensitive was ever placed in a git
file; `deploy/flexprice/.env` is gitignored and 0600.

> ⚠️ The cluster's LiteLLM master key was pasted into a chat log once — treat it
> as burned and re-mint it:
> `kubectl -n litellm delete secret litellm-masterkey && scripts/setup/s03-litellm.sh`
> (regenerates the Secret; the helm upgrade alone will NOT restart the pod, so
> follow with `kubectl -n litellm rollout restart deploy/litellm`), then refresh
> `fleet-bff-env` via `scripts/50-bff-spa.sh`.

## 7. BYOK credential intake — BFF → platform Firestore (Workload Identity)

The Credentials tab (owner-only) collects a Qoder PAT / OpenRouter key through
`secrets.archagentix.com`: the browser AES-256-GCM-encrypts the value and writes
the ciphertext to the platform Firestore collection `secret_shares/{id}`, handing
the one-time key back to this window over `postMessage`. The BFF then
consumes it — read the document, decrypt with the fragment key, and **delete** it
so the link is single-use — and hands the recovered plaintext to that provider's
one legal reader. For **qoder** the reader is the org's tenant Secret, under
`QODER_PAT` (`QODER_PAT_SECRET_KEY` in `cm/fleet-bff-config`), which the rotation
loop then exchanges. Which Secret depends on the tenant mode —
`litellm-<org>-<proj>`, `secrets-litellm-<uuid8>` or `secrets-litellm` — and the
route enumerates them by the `fleet.local/org-id` label rather than by a name, so
there is no `fleet-secret` object in this stack (the earlier name for it). For
**openrouter** the reader is a `POST /credentials` to the proxy (§8): the value
travels from that decrypt straight into the credential row — never a k8s Secret,
never the BFF's database, never a log line. The same route takes
`mode: "workspace"`, where nobody pastes anything and the platform mints a scoped
inference key into the org's own OpenRouter workspace instead. The
value is trimmed before it is stored: it becomes a header at the gateway, and a
pasted trailing newline is a control character aiohttp rejects — a bad-paste
failure that reads as a bad key (T-24). The plaintext is never logged, echoed,
or returned. Consumer:
`apps/control-plane/src/clients/secretShare.ts` (`consume` → read → decrypt → burn).

That read+delete runs against Firestore through the **Node Admin SDK**, which
authenticates with Application Default Credentials and **bypasses Firestore
security rules** — so `firestore.rules` is not the boundary here; the GCP IAM
identity is.

**Why Workload Identity, not a key file.** This is the same rule AGENTS.md states
for provider credentials: there is no fifth place a secret may live. We do NOT
mount an ADC JSON into the BFF pod (that would be a long-lived cluster secret
standing beside the very credentials this flow protects). Instead the k8s SA
`fleet-system/fleet-bff` is bound to a dedicated GCP SA and GKE mints a short-lived
token at pod start. Nothing is committed and nothing plaintext is stored.

The identity `scripts/setup/s10-gcp-identity.sh` creates (hosted GKE only — it is a
no-op on kind, where the consume path can't reach Firestore):

```
GCP SA   fleet-bff-firestore@<FLEET_GCP_PROJECT>.iam.gserviceaccount.com
  ├─ projects/<P>/roles/fleetSecretShareConsumer   firestore.documents.get + .delete  (project-level)
  └─ roles/iam.workloadIdentityUser  →  <cluster-project>.svc.id.goog[fleet-system/fleet-bff]
k8s SA   fleet-system/fleet-bff   ← annotation iam.gke.io/gcp-service-account:<GCP SA>
config   fleet-bff-config.SECRETS_FIRESTORE_PROJECT = <FLEET_GCP_PROJECT>   (empty ⇒ feature inert)
```

Least privilege is deliberate: `get` + `delete` only. The consume path never
lists, writes, or reads any other collection, so the BFF holds no grant on the
org vault data that lives in the same database.

**Run it** (after step 9, with `gcloud` authed to the project hosting
`secret_shares`; inputs via env only). The script is a no-op on kind: there the
Credentials tab renders and its status read (which uses k8s Secrets) works, but the
browser-encrypted consume path is inert because `SECRETS_FIRESTORE_PROJECT` is
empty, so `POST /secure-credential` fails with "collection is not configured":

```bash
FLEET_GCP_PROJECT=my-platform-project \
FLEET_GKE_CLUSTER=fleet-prod FLEET_GKE_LOCATION=us-central1 \
scripts/setup/s10-gcp-identity.sh
# if the cluster and the Firestore DB are in different projects:
#   FLEET_CLUSTER_PROJECT=<cluster project>   (defaults to FLEET_GCP_PROJECT)
```

The script is idempotent (create-if-missing, `add-iam-policy-binding` merges) and
applies `deploy/bff/rbac.yaml` before annotating, so it works even where step 9
was run against a different context. It never prints a credential; the token is
minted by GKE, not by this script.

**Verify:** create a throwaway share at `secrets.archagentix.com`, add it via the
Credentials tab, and confirm the org Secret's key populated, the response's
`wired` says what the gateway actually reads, and the `secret_shares/{id}`
document is gone (burned). A wrong key / expired / already-
used link and a genuine miss surface identically as a dead link, so nothing leaks
which shares ever existed.

**Rotate / deprovision:** delete the grant and the identity, then drop the config
key so the tab goes inert again —

```bash
gcloud projects remove-iam-policy-binding <P> --member "serviceAccount:<SA>" --role "projects/<P>/roles/fleetSecretShareConsumer"
gcloud iam service-accounts remove-iam-policy-binding <SA> --role roles/iam.workloadIdentityUser --member "serviceAccount:<cluster>.svc.id.goog[fleet-system/fleet-bff]"
kubectl --context <CTX> -n fleet-system annotate sa fleet-bff iam.gke.io/gcp-service-account-
kubectl --context <CTX> -n fleet-system patch cm fleet-bff-config --type merge -p '{"data":{"SECRETS_FIRESTORE_PROJECT":""}}'
kubectl --context <CTX> -n fleet-system rollout restart deploy/fleet-bff
```

## 8. A wired key is a routing decision, not a stored byte

The single most confusing state this stack ever had: the Credentials tab accepted an
OpenRouter key, wrote it into the tenant Secret, and a turn still failed with the
platform key's 401. Nothing was broken by the paste — **nothing read the key**. Every
`openrouter/*` row is a LiteLLM alias, so LiteLLM dialled the vendor with
`secret/litellm-fleet-secrets` and the org's own credential was write-only.

The fix lives in the proxy, because that is where the vendor call is actually made. An
org's key is one **credential row** (`byok-<orgToken>`) plus **one deployment row per
catalog model**, each named exactly what the tenant's `ModelConfig` asks for:

```
byok-<orgToken>                                     ← the key, in the proxy's encrypted store
<orgToken>/openrouter/<author>/<model>              ← one deployment per catalog alias,
<orgToken>/openrouter/<author>/<other-model>           all naming that credential, each with
                                                        litellm_params.model = the BARE alias

harness ──tenant virtual key──► LiteLLM ──asks for <orgToken>/openrouter/<author>/<model>
                                     │
        PatternMatchRouter.route() matches with re.match — ANCHORED, so the platform's
        own `openrouter/*` deployment can never see a request that starts with a token
        segment, and an org's row cannot be reached by an unprefixed request. No team_id,
        no access group: team scoping is Enterprise-gated on this build (1.108.14), which
        is the shape that was planned and then disproved by byok-probe.py.
                                     │
        the row's own litellm_params.model is the vendor id → openrouter.ai sees
        `openrouter/<author>/<model>` and nothing about the org.
```

One row per model rather than one wildcard `<orgToken>/openrouter/*` is not a style choice:
live on 1.108.14, `POST /model/new` **expands** a `*` in `model_name` into one concrete row per
catalogued upstream model and drops the provider segment on the way (`<orgToken>/openrouter/*`
became 21 rows named `<orgToken>/<author>/<model>`). None of those is the name the agent dials, so
the wiring resolved to nothing and `wireOpenRouter`'s read-back reported `failed`. A `*` remains
legal — and still used — as a **grant** pattern on a key, never as a deployment name.

| Requirement | Where | If missing |
|---|---|---|
| DB model storage is on | `general_settings.store_model_in_db` in `deploy/litellm/values-base.yaml` | `/model/new` accepts a row that lives only in the pod that created it: the wiring reads green and vanishes on the next restart (probe gate A) |
| The credential exists | proxy `POST /credentials`, then `GET /credentials/by_name/byok-<orgToken>` | a deployment naming a deleted credential resolves to a route that cannot authenticate — so `wireOpenRouter` writes the credential **first** and reads the proxy back before claiming anything |
| A row exists for every name the release dials | `byokPrefixedModels(catalog)` is the one predicate both the render (`byokRow`) and the wiring read | a name with no row falls through to the platform's `openrouter/*` — the org's key is stored, billed to someone else, and invisible in the failure |
| The org's keys may ask for the prefix | each project key's `models` gains `<orgToken>/openrouter/*` | grants match the model a request *asks for*, so the catalog wildcard `openrouter/*` the key already carries does not cover a prefixed name. `scripts/fixes/t26-tenant-model-catalog.sh` would otherwise silently un-wire an org on its next catalog sync |
| The release asks for the prefixed name | the tenant Helm values' `models[].model` (`byokModelName`) | the credential sits unused and the turn bills the platform key — the original bug, in a new place |

Nothing in that list is a deployment flag any more: `OPENROUTER_MODEL_BASE_URL` and
`src/onboarding/rewire.ts` are gone, and the render delta is **only the model name**, so
the endpoint stays the tenant's LiteLLM and no new `EgressPolicy` is created. That is the
point of doing it this way — a turn on the org's own key still produces its Langfuse
trace, its team-budget accrual, and its Flexprice `ai.usage` row. Because the requested
name now carries an 8-hex prefix the rate card does not know, `flexprice_callback.py`
strips it (`catalog_model()`) before pricing: without that, a `:free` BYO route prices at
the provider default and the meter logs `ZeroSpend`.

Three modes, and the tab says which one is live:

| Mode | Whose key | Set by |
|---|---|---|
| `pasted` | the owner's `sk-or-…`, kept on the owner's account | Credentials tab, `mode: "byok"` |
| `workspace` | one key minted into the org's own OpenRouter workspace (`fleet-<orgToken>`), individually revocable and optionally capped (`OPENROUTER_KEY_LIMIT_USD`) | Credentials tab, `mode: "workspace"`, or `MINT=1 scripts/fixes/t36-openrouter-byok.sh` — needs `secret/litellm-fleet-admin` filled (§6) |
| none (platform) | `secret/litellm-fleet-secrets` `OPENROUTER_API_KEY` | nothing — an org with no credential renders unprefixed rows, byte-identical to before this feature |

`GET /api/orgs/:orgId/secure-credential` answers from the **proxy**, not from anything the
BFF remembers: `source` is `'tenant'` only when the prefix resolves to a credential that
exists, `mode` is what that credential is (`pasted` / `workspace` / `none`), `wired` is
deployment *and* credential both present, and `mintable` says whether the workspace option
is even offerable. The tab reads "in use" only when `wired`.

Scope, unchanged from before, and for the same reason: only `byo` runtime rows get prefixed
(`deepagent`, `deepseek`, `opencode`, `gemini` — qoder dials its own vendor). A kagent-,
claude- or codex-bound row keeps the alias the controller translates; the org's key reaches
those runs through the proxy route, never through the Actor env.

Two traps worth knowing, both documented under TROUBLESHOOTING.md **T-24**: a pasted
trailing newline (the value becomes a header, and aiohttp refuses a control character in
one), and a workspace key's rate limit — OpenRouter governs free-model capacity per
**account**, so workspace mode buys budget isolation, revocation and per-org usage
attribution, **not** throughput.

Symptom-driven path — what to run when a tenant reports it, and how to read the cluster's
answer: TROUBLESHOOTING.md **T-24**.
