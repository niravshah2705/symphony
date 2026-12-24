# APPLY — `terraform-kagent`

The order matters more here than in most roots in this directory, because three of the
failures below look like a broken chart when they are really a missing prerequisite:
the namespace label that admits the controller to the substrate API, the database that
the chart assumes already exists, and the two DSN Secrets that nothing in HCL writes.

## 0. Prerequisites, in the order they can actually be satisfied

1. **The substrate cluster exists and is reconciled.** `../terraform-substrate-gke`
   owns `substrate-multitenant`, both pools this root schedules onto, and the
   `substrate-worker-pool` taint. If `substrate-system-node-pool` has no Ready node,
   stop here: `atomic` will roll the release back after 25 minutes and the Job will
   report nothing useful.
2. **The substrate control plane is installed in `ate-system`** — services `api`,
   `atenet-router`, `idp` all present (they are on the current cluster; `kubectl
   -n ate-system get svc` is the check). kagent boots fine without them and then fails
   every actor dispatch.
3. **The shared Postgres exists.** `shared-stores/fleet-postgres` is created by
   `../terraform-litellm`; the `kagent_reconcile` job depends on `litellm_reconcile`
   for exactly this reason, and `postgres_host` pointing at a missing Service is a
   Job that waits for a dial that never opens.
4. **The deployer can do all of it.** `gh-deployer` needs `roles/container.admin` (GKE
   maps it to Kubernetes `cluster-admin`, so the helm releases and manifests in this
   state are readable), `roles/secretmanager.admin` on the project or at least on
   `kagent-postgres-credentials`, and whatever `bootstrap.sh` grants for the state
   bucket. No workload identity or IAM is created by this root — the platform has no
   GCP-side identity to give it, which is why there is no `iam.tf` here.

## 1. Ordering — what must exist before this root, and what must follow it

```
terraform-substrate-gke  (cluster, pools, ate-system, kagent_rbac.tf seam)
        └─> terraform-litellm  (shared-stores/fleet-postgres, fleet-postgres-password)
                └─> terraform-kagent  (this root)
                        └─> terraform-substrate-gke with kagent_enabled = true
                                (creates kagent_rbac.tf's publisher Roles, per tenant atespace;
                                 add `kagent` to kagent_publisher_namespaces to bind here too)
                        └─> terraform (Cloud Run app root) with KAGENT_ENABLED / KAGENT_API_URL
```

The loop back into `../terraform-substrate-gke` is the half that is easy to miss:
`kagent_rbac.tf` is gated on **its** `var.kagent_enabled` (default false), and that gate is the
only thing that makes the app's `kagent-workflow-publisher` Role exist. The Roles bind per
**tenant atespace** — `local.tenants` from `var.tenant_bindings`, plus every name in
`var.kagent_publisher_namespaces`, whose module default is `""`. `gke_reconcile` builds that list
itself from the values of `SUBSTRATE_ATESPACE_BY_ORG` merged with the repository variable
`KAGENT_PUBLISHER_NAMESPACES` (`.github/workflows/deploy.yml:1564-1567`, and
`docs/GCP_DEPLOY.md:543-547`), so the namespace *this* root creates is not one of its targets
until it appears in that repository variable. Install kagent without turning that variable
on and the platform is healthy while every `POST /api/workflows/agents/:id/publish` fails
Forbidden — not 503, because the app's client is configured, and not visible in any plan of this
root.

`docs/GCP_DEPLOY.md:547-550` warns about the same pair from the other direction: turning
that variable on before the namespace exists is a plan that deletes nothing but grants
access to nothing, and hand-applying it makes the next `gke_reconcile` plan a delete of
those Roles, which fails that job's destroy gate. Both halves are Terraform-owned now,
in the order above.

## 2. Mint the database credentials first

Nothing in this root can do this step, by design: no `random` provider, no generated
password in state, no `secret_version` data source. One container, four keys, minted
once.

```bash
PROJECT=adlc-9e72f
NS=kagent
PGHOST=fleet-postgres.shared-stores.svc
PGPORT=5432
PGDB=kagent
OWNER_PW=$(openssl rand -base64 24 | tr -d '/+=' )
RW_PW=$(openssl rand -base64 24 | tr -d '/+=' )

# The DSNs must be valid for the driver that parses them at connection-string parse
# time: no unescaped special characters in the password, and the schema the
# controller writes into is set by config.database.schema, not by the DSN's
# `searchpath` — so keep the query part to sslmode.
OWNER_DSN="postgresql://kagent_owner_user:${OWNER_PW}@${PGHOST}:${PGPORT}/${PGDB}?sslmode=disable"
RW_DSN="postgresql://kagent_readwrite_user:${RW_PW}@${PGHOST}:${PGPORT}/${PGDB}?sslmode=disable"

for pair in "ownerPassword:${OWNER_PW}" "readWritePassword:${RW_PW}" \
            "ownerConnectionString:${OWNER_DSN}" "readWriteConnectionString:${RW_DSN}"; do
  k="${pair%%:*}"; v="${pair#*:}"
  printf '%s' "$v" | gcloud secrets create "kagent-postgres-credentials--$k" \
    --project="$PROJECT" --data-file=- --replication-policy=automatic
done
```

The four-`--key` shape above is how `terraform-velero` and `terraform-litellm` document
their multi-key containers, and `kagent_reconcile` reads them the same way: one
`gcloud secrets versions access latest` per key, `jq -j` (not `-r`, which appends a
newline the DSN would carry), and two `kubectl create secret generic --dry-run=client -o
yaml | kubectl apply -f -` writes into `$NS`. The container name in this root's
`credentials_secret_id` is the single-secret variant; if your project uses the split
`--key` containers, set `credentials_secret_id` to match and keep the key names.

Two more Secrets CI mirrors, from containers it does **not** own:

- `shared-postgres-credentials`, key `postgres-password`, into namespace `$NS`. The
  bootstrap Job needs the admin login and a Kubernetes Secret cannot be read across
  namespaces. Source: `terraform-litellm`'s `fleet-postgres-password`.
- and the same object in `shared-stores`, which that root's own job already maintains.

If the Job reports `role "flexprice" does not exist`, `postgres_admin_user` does not
match the store's initdb superuser; the value above is what
`../terraform-litellm/values/litellm/base.yaml` boots the store with.

## 3. Images, and the one mirror knob

Nothing in this root stages an image. The default pulls controller, ui, the tool server
and `ghcr.io/agent-substrate/substrate/ateworker-gvisor:v1.0.0` from ghcr.io, and the
cluster has one shared egress IP for that. If a reconcile ever fails on
`ImagePullBackOff` inside the `atomic` window, mirror into Artifact Registry and set
`kagent_image_registry` to the mirror host — one value redirects all five image families
the chart resolves (`global.imageRegistry`, which is why there is no per-image knob here).

Verify a mirror before applying it, with the same content check `litellm_reconcile` runs:

```bash
helm pull oci://ghcr.io/kagent-dev/kagent/helm/kagent --version 1.1.0 --untar -d /tmp/ka
helm template /tmp/ka/kagent | grep -E 'image: ' | sort -u
```

## 4. Plan, then apply in two phases

```bash
terraform init \
  -backend-config="bucket=${PROJECT}-tfstate" \
  -backend-config="prefix=substrate/kagent"
terraform plan -var=kagent_enabled=true -out=kagent.tfplan
terraform show -json kagent.tfplan | jq '.resource_changes | length'
```

If the plan proposes a **delete** of an object you did not expect, stop and read
§10 — this root has never been applied against a cluster where kagent was installed by
hand, and a hand-installed release (as exists on the fleet-local kind cluster) is a
second owner of every object below.

Apply in two phases, because the parent chart's CRs need CRDs that the CRD chart renders
as templates rather than installing first:

```bash
# Phase 1: the namespace, the credential mirrors, the CRDs, and the database.
terraform apply -var=kagent_enabled=true -target=kubernetes_namespace_v1.kagent
terraform apply -var=kagent_enabled=true -target=helm_release.kagent_crds
kubectl --context $CTX -n kagent wait --for=condition=Established --timeout=300s \
  crd/agents.api.kagent.dev crd/modelconfigs.api.kagent.dev \
  crd/harnesses.api.kagent.dev crd/remotemcpservers.api.kagent.dev
# (the CI step that does this names all eight; a `.org` typo in one of these API groups
# kills the job after one of two releases is installed with nothing reported — the
# warning observability's equivalent step records verbatim)

# Then the bootstrap Job, which needs both Secrets from §2 to exist first:
terraform apply -var=kagent_enabled=true -target=kubectl_manifest.db_init_job
kubectl -n kagent logs job/$(kubectl -n kagent get job -o name | head -1 | cut -d/ -f2) --tail=40

# Phase 2: everything else.
terraform apply -input=false -auto-approve kagent.tfplan
```

The Job must print `both DSNs verified` (its last line) before phase 2. If it does not,
the release will not: `atomic` rolls back and the only evidence is in those logs.

## 5. What CI re-asserts that HCL cannot own

`outputs.not_declarative` is the machine-readable list; in prose:

1. **`kubectl -n kagent label remotemcpserver kagent-api kagent.dev/discovery=disabled
   --overwrite`.** Without it the controller reconciles its own MCP server forever and
   every Agent reports `Accepted=False` with `Unauthorized` in the events — the chart
   re-creates the CR on each upgrade, so the label must be re-applied after each one.
   Under `insecure` the symptom differs from fleet-local's (there is a caller identity to
   be missing when auth is on), but the CR is still chart-owned and still needs the label
   to stop discovery from churning.
2. **The three Secret mirrors** from §2, written from Secret Manager, never from HCL.

Both live in `kagent_reconcile` so a reconcile cannot succeed while leaving the install
half-configured, and both are listed at the end of a green run.

## 6. Verify after a successful apply

```bash
CTX=gke_adlc-9e72f_asia-south1-a_substrate-multitenant
kubectl --context $CTX get ns kagent -o jsonpath='{.metadata.labels.ate\.dev/api-access}{"\n"}'   # true
helm --kube-context $CTX list -n kagent                                                            # kagent 1.1.0, kagent-crds 1.1.0
kubectl --context $CTX -n kagent get deploy,pod -o wide
kubectl --context $CTX -n kagent get workerpool kagent-default -o jsonpath='{.status}{"\n"}'        # RESOLVED true
kubectl --context $CTX -n kagent get cm kagent-controller -o yaml | grep -A4 '"auth"'                # "mode":"insecure"
kubectl --context $CTX -n kagent get pods -l app=atenet-egress -n ate-system --no-headers | head -1
```

Then the two things a green rollout does not prove:

```bash
# The controller reached the substrate API. A pod that migrated and cannot dial is Ready
# for ~minutes before its first actor request fails, so check the log, not the status.
kubectl --context $CTX -n kagent logs deploy/kagent-controller --tail=80 | grep -iE 'dial|forbidden|unauthorized|deadline'

# The database grants, not just the connection: 42501 on a runtime query means
# ALTER DEFAULT PRIVILEGES did not land (§2 and stores.tf).
kubectl --context $CTX -n kagent exec deploy/kagent-controller -- \
  psql "$(kubectl --context $CTX -n kagent get secret kagent-postgres-readwrite \
    -o jsonpath='{.data.readWriteConnectionString}' | base64 -d)" \
  -Atc 'select count(*) from information_schema.tables where table_schema = current_schema()'
```

## 7. Reaching it: the `KAGENT_API_URL` decision

`docs/GCP_DEPLOY.md:456-536` expects an **https host** in `KAGENT_API_URL`, and this root
deliberately publishes no host: everything is ClusterIP, and the reasons are in
README.md ("Exposure"). Three ways to close that gap, and what each one costs:

| Option | What it is | Why it is not the default |
|---|---|---|
| **Front it internally** | an L4 ILB in front of `kagent-controller:8083`, like the substrate front | Nothing in this repository tests it either way, and it should not be done anyway: the controller parses the Bearer JWT **without verifying its signature** (fleet-local's `deploy/networkpolicy/kagent-controller.yaml:1-4` says so verbatim and exists to contain it), so an address plus `insecure` auth is an impersonation boundary opened to whoever can reach the VIP. Making this option honest means an additive allow-policy **and** real authentication first — the substrate front by contrast has a real internal VIP because its callers are named identities in the same VPC (`docs/SUBSTRATE_INTERNAL_FRONT.md`). |
| **Run the caller in-cluster** | the component that talks to kagent joins the cluster (a deployment, or the existing substrate egress path), so it dials `kagent-controller.kagent.svc:8083` | no Cloud Run edge change, but it moves app code and is a bigger diff than an install. |
| **Keep the actor path only** | the substrate's own egress reaches `:8083` for the bootstrap call (fleet-local's T-08 path), and the app's kagent workflows stay off | honest, and where this change leaves the fleet: `KAGENT_ENABLED` stays unset, so the capabilities endpoint answers `enabled: false` rather than pointing at a host nothing can dial. |

Whichever is chosen, the pairing rule from `docs/GCP_DEPLOY.md:476-479` holds: the switch
and the address are one gate, so set `KAGENT_ENABLED` and `KAGENT_API_URL` together or not
at all.

## 8. Reading a failed apply

| Symptom | Where it is actually from |
|---|---|
| `context canceled` in `run database migrations`, pod restarts, release rolled back | the startup probe racing the migration — `values/kagent/base.yaml` raises the budget to 10 minutes and `helm.tf` raises the release timeout to 1500s. Both are the fleet-local fix; a rollback here usually means someone lowered one of them. |
| `invalid PostgreSQL connection string` | the DSN, not the database: a password that needed percent-encoding, or the podcert CA path from fleet-local's DSN copied into a password DSN. §2's DSN shape is the reference. |
| `FATAL: role "kagent_owner_user" does not exist` | the bootstrap Job never ran or never completed — §4. |
| `FATAL: no pg_hba.conf entry` | you pointed `postgres_host` at the substrate's bundled store instead of `fleet-postgres`: that store admits `substrate_*_user` and (on the local cluster) `kagent_*_user` only. |
| `dial ate-api … context deadline exceeded`, pod otherwise healthy | the namespace label. `namespaces.tf` sets `ate.dev/api-access=true`; if the namespace pre-existed the label, `terraform apply` re-asserts it, and a `kubectl replace` of the namespace object without it does not. |
| The same `dial ate-api … context deadline exceeded`, but the endpoint in the message ends `.svc.cluster.local` and the label is present | the DNS suffix, not the network: Substrate's ate-api listener serves its `servicedns.podcert.ate.dev/identity` certificate only for the short `<svc>.<ns>.svc` SNI — with the FQDN as SNI it answers with **no certificate at all** (measured 2026-12-24 through `port-forward svc/api`, reading the peer cert per SNI). gRPC verifies against the target host, so the connection never goes Ready, `substrate.Dial` times out at 10s and the controller exits. Both names resolve to the same ClusterIP, so `nslookup` proves nothing here; the log line's own quoted URL is the tell. `main.tf` composes the three endpoints without `cluster_dns_domain` and `kagent-infra.test.js` pins it. This is what rolled back revs 2 and 4 (runs 51569381217, 51577702519) while rev 1 and the rev-3 rollback to it run fine on the same chart. |
| `helm_release.kagent` blocked ~25 minutes then `Rollback to <n>`, with `kagent-crds` left at the new version | the failure above reaching the release deadline (`wait`/`atomic`/`timeout = 1500`), not a Helm problem. Re-run only after the cause is fixed, and expect a CRD/controller version skew until then: the CRDs install in phase 1 and are not rolled back with the controller — rev 3 left `kagent-crds 1.1.0` deployed against a `kagent 1.0.0` controller. |
| WorkerPool `RESOLVED=False` | `sandbox_class`/`sandbox_config_ref` do not name a SandboxConfig that exists. This cluster has exactly one: `gvisor-default`. |
| Pods Pending forever, then a rollback | the pool has no Ready node — §0.1. This root creates no pool and declares no tolerations. |
| Agents `Accepted=False`, endless `Unauthorized` MCP reconcile | §5.1, the discovery label. |
| `Get "http://localhost/api/v1/…": dial tcp [::1]:80: connect: connection refused` on the root's FIRST cluster object, in a CI job whose `kubectl` steps are succeeding two lines earlier | not a cluster problem. `main.tf`'s `provider "kubernetes" / "helm" / "kubectl"` blocks are what bind the apply to `data.google_container_cluster.substrate`; without them the provider reads a kubeconfig, and the one `gcloud container clusters get-credentials` writes authenticates through an exec plugin the v2 provider cannot run, so it falls back to its default host. A laptop apply never shows this — which is exactly how this root got namespace, CRDs and a Job in remote state while CI had never applied it once. |

## 9. The CI path: `kagent_reconcile` in `.github/workflows/deploy.yml`

Path-filtered (`deploy/gcp/terraform-kagent/**`), never scheduled, and never implied by
`deploy_all`: `run_kagent` deliberately omits the `FORCE_ALL` case, following `run_velero`
and `run_obs`, because a forced run against a cluster with no kagent installs a platform
nobody asked for and a forced run after a disable plans a delete.

Inputs: `kagent_reconcile`, `kagent_plan_only`, `kagent_allow_destroy`. Repository
variables forward the two optional switches (`KAGENT_ENABLED`, `KAGENT_NODE_POOL`); the
chart and image pins stay module-owned so a plan cannot silently change a version.

Sequence, and the three steps that are not boilerplate:

1. auth → gcloud → terraform 1.9.8 → cluster credentials → registry login;
2. **wait for a Ready node** on `substrate-system-node-pool` (this root owns no pool);
3. init with `prefix=substrate/kagent`, record the greenfield marker;
4. **install the CRDs and wait for the API group to be Established** before the parent
   release is allowed to render;
5. mirror the Secret Manager values into `kagent` (three Secrets, one container each);
6. validate + fmt, plan, assess, block a destroying apply unless `kagent_allow_destroy`;
7. apply, then re-assert the discovery label and `rollout status` both Deployments;
8. print `outputs.not_declarative` so a green run still says what it did not do.

## 10. Tearing it down, and what a destroy keeps

`terraform destroy -var=kagent_enabled=true` removes the two releases, the bootstrap Job,
its ConfigMap and the namespace. It does **not** remove:

- the `kagent` database, its roles, or the data in it — those live on
  `shared-stores/fleet-postgres`, which `terraform-litellm` owns and whose `Retain`
  volume policy is what makes kagent's schema survivable here;
- the Secret Manager container (a value in state is not the only thing worth keeping;
  deletion is `gcloud secrets delete`, and APPLY.md §2 is how to mint a replacement);
- `../terraform-substrate-gke`'s `kagent_rbac.tf` Roles, which are that root's and are
  gated on **its** `kagent_enabled`.

Which produces the one destroy hazard worth writing down: destroy this root while leaving
`kagent_enabled = true` over there — and `kagent` listed in its
`kagent_publisher_namespaces` — and `gke_reconcile` plans a bind into a namespace that
no longer exists. Turn them off in the order of §1, reversed.
