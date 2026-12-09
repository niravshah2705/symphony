# Deploying the fleet control plane on GKE

Operator runbook for `deploy/gcp/terraform-fleet`: the fleet BFF running
in-cluster on the substrate cluster as a single `FLEET_ROLE=all` process,
fronted by the cluster's existing Envoy Gateway, authenticating Google and
Firebase ID tokens itself, on the shared Postgres.

It replaces the Cloud Run `edge` + in-cluster `provisioner` split
(docs/FLEET_BFF_HOSTED_EDGE.md). The split existed because putting
authentication in front of an in-cluster BFF looked hard; the BFF has since
learned to verify both token types itself (`src/auth/plugin.ts`), so there is
no longer a reason to keep the browser-facing half away from the cluster or to
send helm/kubectl through an `/internal` hop.

## Sequence

The order is not cosmetic. Two applies are deliberate: the first proves the
plan is dark (`fleet_enabled = false` renders zero resources), the second
installs. Steps 4–6 are out-of-band by design — Terraform renders Secret
Manager *names* and never values for third-party credentials, and it does not
create the Kubernetes Secret at all.

### 0. Prerequisites

Already running on the cluster, each owned by its own root:

- `substrate-multitenant` with Envoy Gateway (`GatewayClass eg`) and
  cert-manager (../terraform-substrate-gke, `helm_components.tf`)
- `fleet-postgres` in `shared-stores`, with `shared-postgres-credentials`
  mirrored by CI (../terraform-litellm)
- `flexprice-api` in `flexprice`, `litellm` in `litellm`, and the telemetry
  stack's `otel-collector` + `fleet-kps-prometheus` in `telemetry`
- CI has pushed `fleet-bff` to Artifact Registry
  (`.github/workflows/deploy.yml:258`)
- The substrate node pool's service account can read that repository — this
  root grants it `roles/artifactregistry.reader` (iam.tf); verify with
  `gcloud artifacts repositories get-iam-policy ai-fleet --location <region>`
  if the grant predates this root.

```bash
gcloud auth login && gcloud config set project <PLATFORM_PROJECT_ID>
```

### 1. Initialize and prove the plan dark

```bash
cd deploy/gcp/terraform-fleet
terraform init -input=false -reconfigure \
  -backend-config="bucket=$TF_STATE_BUCKET" -backend-config="prefix=substrate/fleet"
terraform plan -input=false -var="fleet_enabled=false" \
  -var="project_id=$PROJECT_ID" -var="region=$REGION"
# → Plan: 0 to add, 0 to change, 0 to destroy. On an EMPTY state Terraform also
# prints "Changes to Outputs" for this root's six outputs, all of them empty;
# that is not the root being live. What must be absent is any resource line.
```

### 2. Full apply

Copy `terraform.tfvars.example` to `fleet.tfvars`, fill the REQUIRED fields, then:

```bash
terraform plan -input=false -var-file=fleet.tfvars
terraform apply -input=false -var-file=fleet.tfvars
```

If it refuses, the message names the fix: it is one of the ConfigMap
preconditions (hostname, client id, auth project, allowed origins, Langfuse
pair, image reference, no env collision) or the Issuer's `cert_email`.

A first apply leaves the pod in `Pending`: `fleet-system/fleet-bff-env` does
not exist yet (steps 4–6). The Service, ConfigMap, namespace, RBAC, front and
db-init Job all apply and reconcile normally around it.

### 3. Verify the database

The db-init Job runs before the pod can boot; confirm it completed:

```bash
kubectl -n shared-stores get job -l app.kubernetes.io/name=fleet-db-init   # Completed
```

### 4. Create the Secret Manager containers (Terraform already made them empty)

Terraform created `fleet-database-url` and `fleet-session-secret` and minted
the session key's first version (secrets.tf). Seed the DSN. Its host must be
the shared Postgres, and the password is `fleet-postgres-password`'s latest
version — the role is the `flexprice` superuser:

```bash
PGPW=$(gcloud secrets versions access latest --secret=fleet-postgres-password)
gcloud secrets versions add fleet-database-url --data-file=<(
  printf 'postgres://flexprice:%s@fleet-postgres.shared-stores.svc.cluster.local:5432/fleet_control' "$PGPW")
```

Confirm the three shared containers hold usable current versions. A container that
exists with zero enabled versions is indistinguishable from a seeded one until the
pod crash-loops, so count the versions rather than the names:

```bash
for s in litellm-masterkey litellm-fleet-secrets langfuse-secret-key fleet-postgres-password; do
  printf '%-26s %s enabled\n' "$s" \
    "$(gcloud secrets versions list "$s" --filter='state=ENABLED' --format='value(name)' | wc -l | tr -d ' ')"
done
```

As of 2026-12-09 in `adlc-9e72f` this printed `0` for `langfuse-secret-key` (and
for `langfuse-public-key`): the containers were created by
`deploy/gcp/terraform`'s `extra_secret_ids` but never seeded. `config.ts` `req()`s
`LANGFUSE_SECRET_KEY` regardless of `langfuse_host`, so **step 5 cannot complete and
the pod will not boot until that pair is seeded from the hosted Langfuse project**.
Nothing in this repo can mint those two values.

This root creates no container for any of them; one credential with two homes is
two rotation paths and one audit gap.

### 5. Mirror into the Kubernetes Secret

The workload reads `fleet-system/fleet-bff-env` by name. Compose it from the
four containers, with `FLEET_SESSION_SECRET` read from the container Terraform
minted:

```bash
SS=$(gcloud secrets versions access latest --secret=fleet-session-secret)
DB=$(gcloud secrets versions access latest --secret=fleet-database-url)
LM=$(gcloud secrets versions access latest --secret=litellm-masterkey)
FP=$(gcloud secrets versions access latest --secret=litellm-fleet-secrets \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["FLEXPRICE_API_KEY"])')
LF=$(gcloud secrets versions access latest --secret=langfuse-secret-key)

kubectl -n fleet-system create secret generic fleet-bff-env \
  --from-literal=FLEET_DATABASE_URL="$DB" \
  --from-literal=FLEET_SESSION_SECRET="$SS" \
  --from-literal=LITELLM_MASTER_KEY="$LM" \
  --from-literal=FLEXPRICE_API_KEY="$FP" \
  --from-literal=LANGFUSE_SECRET_KEY="$LF"
```

The key set is `output.fleet_bff_env_secret_keys`; an extra key is harmless,
a missing one is a pod that refuses to boot on a `req()`.

### 6. The pod reaches Running

```bash
kubectl -n fleet-system get pod -l app=fleet-bff            # Running, 1/1 ready
kubectl -n fleet-system logs deploy/fleet-bff | tail -20    # migrate() completing
```

If it crash-loops on `database "fleet_control" does not exist`, the db-init
Job has not run (step 3). If it crash-loops on a `req()` name, step 5 is
short. Re-running `migrate()` is a no-op — schema.sql is `IF NOT EXISTS`
throughout.

### 7. DNS, then the certificate

```bash
terraform output fleet_bff_ingress_ip
kubectl -n fleet-system get gateway fleet-bff-ingress -o jsonpath='{.status.conditions}'
```

Wait until the Gateway is `Programmed=True` and its `status.addresses` carries
that IP. THEN create the `A` record for `fleet.archagentix.com` at it — the
zone is not owned by any root in this repo, so the record goes wherever
`archagentix.com` lives. Creating it first makes HTTP-01 resolve to an address
nothing is listening on, and the symptom is a Certificate stuck `Pending`
while the old expiry (none, on a first run) keeps serving and nothing errors.

```bash
kubectl -n fleet-system get certificate fleet-bff-server-tls   # Ready=True
```

### 8. Verify

```bash
EDGE=https://fleet.archagentix.com
curl -s $EDGE/healthz                                   # {"ok":true}, no token
curl -s -X OPTIONS $EDGE/api/orgs \
  -H "Origin: https://platform.archagentix.com" \
  -H "Access-Control-Request-Method: GET" -D- -o /dev/null   # 204 + ACAO echoed
curl -s $EDGE/api/orgs                                  # 401 — auth is the app's
```

Then repoint the SPA (Phase 2): `FLEET_BFF_URL=https://fleet.archagentix.com`
through `deploy/gcp/deploy.sh` / `cloudbuild.yaml` together
(`deploy/gcp/analytics-config.test.js` asserts the three deploy paths emit
identical `config.js` lines), and on `platform.archagentix.com`:

- **Org list loads** → the Firebase ID token verified
  (`auth_project_id` matches the platform's Firebase project). A Google ID
  token must also pass — that proves `google_client_id`.
- **One onboarding completes** → the shared Postgres, LiteLLM, FlexPrice and
  the substrate front are all dialable in-cluster.
- **A chat turn streams without truncation** → the BackendTrafficPolicy
  `requestTimeout: 0s` works. This is the one setting that cannot be verified
  statically: an omission here is a turn that dies at Envoy's default timeout
  mid-stream, which reads as "the agent stopped", not as a proxy problem.

## Notes on the shape, so a future edit doesn't undo an invariant

- **Do not enable the Cloud Run `edge` (`FLEET_BFF_ENABLED=true`) while this root is
  applied.** The two roots both declare `fleet-session-secret` and
  `fleet-database-url`, and `fleet_bff_service.tf:135` mints the session key at
  `length = 48` where this root uses `64`. Whichever applies second either fails on
  the existing container or writes a fresh version into it — and a new
  `fleet-session-secret` version invalidates every signed cookie the other half
  issued. The platform root additionally creates `fleet-litellm-master-key`,
  `fleet-flexprice-api-key` and `fleet-langfuse-secret-key`: three second homes for
  credentials that already live in `litellm-masterkey`, `litellm-fleet-secrets` and
  `langfuse-secret-key`, which is why this root READS those three
  (`var.shared_secret_ids`) rather than minting its own. This is dead today —
  `gcloud secrets list` shows none of the six exist, because the edge was never
  applied — but it makes Phase 3 (removing the split) an ordering constraint, not
  housekeeping.
- **`fleet_enabled = false` renders zero resources** — the same dark-by-default
  posture every other root holds.
- **Terraform owns two Secret Manager containers, values for one of them.**
  The session key is ownerless so Terraform may mint it; the DSN and every
  third-party key is seeded out-of-band, because a minted-random LiteLLM
  master key is permanently invalid and reads as a working deployment.
- **The BFF's Kubernetes Secret is NOT a Terraform resource.** Every root in
  this repo references such a Secret by name and lets CI mirror it.
- **`GOOGLE_APPLICATION_CREDENTIALS` and the `fleet-bff-gcp-creds` volume are
  absent on purpose.** Workload Identity replaces the kind JSON-key path; a
  key file mounted into a cluster-admin pod is a credential with a copy, a
  rotation path and an expiry nobody watches.
- **The front owns its Issuer.** The cluster's `letsencrypt-prod` has solvers
  pinned to the substrate and agentgateway Gateways
  (`substrate.tf:55-62`), so a Certificate naming this Gateway against that
  ClusterIssuer sits `Pending` forever while the old expiry keeps serving and
  nothing errors.
- **`requestTimeout: 0s` on the route is load-bearing**, not a perf tuning.
- **`externalTrafficPolicy = "Local"`** on the Envoy Service preserves the
  client IP for the decision log and avoids a second hop; a health-check
  flake on it is a node-pool question, not a reason to switch to `Cluster`.
- **RBAC is `cluster-admin`, carried from fleet-local/deploy/bff/rbac.yaml
  verbatim, including that file's own PRODUCTION warning at :14-18.** Narrowing
  it to a scoped ClusterRole (the verbs the BFF actually uses across namespaces)
  is a follow-up — it should be the same change as retiring
  `fleet-local/deploy/bff/rbac.yaml`, so the kind profile and the cloud profile
  converge on one reviewed role rather than two different claims.
- **No dedicated `fleet` Postgres role yet** (db_init.tf header). Also a
  follow-up.

## Rollback

```bash
terraform apply -var-file=fleet.tfvars -var="fleet_enabled=false"
```

Removes the namespace and everything in it, the front's objects, and the two
owned containers. `fleet-session-secret` is `prevent_destroy`: destroying it
strands every logged-in operator, so delete the container by hand only if you
mean to. The Kubernetes Secret is not a Terraform object; delete it by hand
(`kubectl -n fleet-system delete secret fleet-bff-env`). Turning DNS back off
is deleting the A record.
