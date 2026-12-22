# APPLY — `terraform-litellm`

The operational sequence for this root, written as the order things can actually
be satisfied rather than the order they are declared. `README.md` explains the
shape; this file is what you type, what the ordering buys, and which operations
are not safe to automate.

Everything below runs from this directory unless stated otherwise. The CI
equivalent is the `litellm_reconcile` job in
[`.github/workflows/deploy.yml`](../../../.github/workflows/deploy.yml), which is
the recommended path: it does §2–§4 in the right order and refuses to apply a
plan that deletes anything without an explicit checkbox.

> Dry-run reference: the `fleet-gcp/scripts/setup/` steps s04–s06 print this runbook's
> commands in order (probes execute, mutations are printed — run them yourself).

## 0. Prerequisites, in the order they can actually be satisfied

1. **The cluster exists.** `substrate-multitenant` in `var.zone`, built by
   `../terraform-substrate-gke`. This root reads it with a data source; if the
   data source fails, apply that root first. Nothing here creates or recreates it.
2. **Artifact Registry is reachable and the deployer can push.** `registry.tf`
   creates the `litellm-app` repository, so the very first plan cannot mirror an
   image into it — that is why §3 applies the repo *targeted* before the mirror.
3. **You know which namespaces you are making.** `litellm` (gateway) and
   `shared-stores` (the database). `shared-stores` is not a typo for `flexprice`,
   and merging them is the ownership mistake `README.md` documents.
4. **A state bucket.** The backend is partial on purpose:
   `terraform init -backend-config="bucket=<bucket>" -backend-config="prefix=substrate/litellm"`.
   `substrate/litellm` must be unique to this root — two roots sharing a prefix
   means two `terraform apply`s editing one state file.

```bash
terraform init -backend-config="bucket=<project>-tfstate" -backend-config="prefix=substrate/litellm"
```

`terraform.tfvars.example` is the whole input surface with each default spelled out
and the consequence of changing it. The commands below pass `-var` flags so they stay
copy-pasteable for a throwaway plan; a real apply should copy that file and edit it.

## 1. Ordering — this root runs before `terraform-flexprice`

FlexPrice no longer has a database of its own. Its `values/base.yaml` sets
`postgres.external.enabled = true`, which makes the chart's Postgres template
render nothing, and its app/consumer/worker pods plus the migration Job dial
`var.postgres_host` — the address this root creates. So:

```
terraform-litellm  →  shared-stores/fleet-postgres exists, litellm DB created
terraform-flexprice →  migration Job waits on that Service, then converges
```

CI enforces the shape: `flexprice_reconcile` declares
`needs: [changes, litellm_reconcile]` and its verify step
[`deploy/gcp/flexprice-infra.test.js`](../flexprice-infra.test.js) sibling asserts
`kubectl -n shared-stores get statefulset fleet-postgres` and fails with a pointer
here. By hand, the check is:

```bash
terraform output -raw shared_postgres_host   # must equal ../terraform-flexprice var.postgres_host
kubectl -n shared-stores rollout status statefulset/fleet-postgres
```

**If you are migrating an existing flexprice install** (a `flexprice-postgres`
StatefulSet already holds billing rows in the `flexprice` namespace), this root's
apply does not move that data. The relocation is `pg_dumpall` → shared → `psql`,
and it is manual for the reason in §4: a database restore is not something a plan
should be able to trigger. [`../flexprice-cleanup.sh`](../flexprice-cleanup.sh)
takes the `pg_dumpall` for you and uploads it with the pool config, and refuses to
touch the Retain PVCs unless told twice (`--destroy-pvc --yes`).

## 2. Secrets, before the first apply

Terraform creates the containers, never the values. Seed three:

```bash
# 1. the shared database password — ONE container for both stacks
gcloud secrets versions add fleet-postgres-password --data-file=/dev/stdin <<<"$PG_PASSWORD"
# 2. the proxy master key (LiteLLM's admin/encryption key)
gcloud secrets versions add litellm-masterkey --data-file=/dev/stdin <<<"$MASTER_KEY"
# 3. the blob the proxy reads as env — JSON, one key per line
cat <<'JSON' | gcloud secrets versions add litellm-fleet-secrets --data-file=/dev/stdin
{
  "OPENROUTER_API_KEY": "sk-or-...",
  "FLEXPRICE_API_KEY": "fk-...",
  "FLEXPRICE_API_URL": "http://flexprice-api.flexprice.svc.cluster.local",
  "FLEXPRICE_ENVIRONMENT_ID": "00000000-0000-0000-0000-000000000000",
  "LITELLM_SALT_KEY": "..."
}
JSON
```

**The Langfuse pair is not seeded here.** `langfuse-public-key` and
`langfuse-secret-key` are created and seeded by `../terraform` (its
`extra_secret_ids` default) because the egress sidecar resolves the same two values for
the `/langfuse` route; this root's CI mirror step only **reads** them when
`langfuse_enabled` is on. Seeding a fourth, per-root container for the same pair is what
§8 retires, and doing it again buys two rotation paths for one credential.

Rules that are not style preferences:

* **The JSON shape is a contract.** `deploy/gcp/litellm-infra.test.js` pins the key
  list against `local.litellm_fleet_secret_keys`, and CI's mirror step fails on a
  missing or empty key *by name* rather than booting a proxy that 500s later.
* **No trailing newline inside a value.** CI writes each key with `jq -j`, not
  `jq -r`; a newline in `OPENROUTER_API_KEY` is invisible in every log and reads as
  an invalid credential.
* **`FLEXPRICE_API_URL` points at the flexprice Service, in the flexprice
  namespace** — it only works after §1's second half. Setting up this root before
  FlexPrice exists leaves the billing callback unable to reach its meter; the proxy
  still serves traffic, which is why it is not a startup failure.
* **`LITELLM_SALT_KEY` must be stable.** Rotate it and every sealed BYOK credential
  in the `litellm` database stops decrypting.
* Do **not** create a cloud container for the OpenRouter management key
  (`litellm-fleet-admin` locally). See `README.md`.

Then mirror them into the cluster. CI does this as one step; by hand, the Kubernetes
Secrets are `shared-postgres-credentials` (`shared-stores`, key `postgres-password`),
and in `litellm`: `litellm-postgres` (`username` + `password`), `litellm-masterkey`
(`masterkey`), `litellm-fleet-secrets` (one key per JSON entry), plus
`litellm-langfuse-keys` (`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`) only when
`langfuse_enabled`. They must exist **before** the
apply: the StatefulSet reads its password through `secretKeyRef`, and a missing
Secret is a pod in `CreateContainerConfigError` that `atomic` turns into a
rolled-back release.

## 3. The image, and why a plan mentions `lts`

`var.image_tag` defaults to `lts` — the same channel fleet-local pins, so a plan
reads like the dev stack. It is a **moving pointer**, and litellm-helm has no
`image.digest` key to pin through, so CI replaces it:

```bash
SRC=ghcr.io/berriai/litellm:lts
DIGEST=$(docker buildx imagetools inspect "$SRC" --format '{{ .Manifest.Digest }}')
DEST=<region>-docker.pkg.dev/<project>/litellm-app/litellm
docker buildx imagetools create --tag "$DEST:ci-${DIGEST:7:12}" "$SRC"
terraform plan -var="project_id=$PROJECT" -var="zone=$ZONE" \
  -var="image_tag=ci-${DIGEST:7:12}" -out=ll.tfplan
```

What you should see in that plan: one `helm_release.litellm` create whose values
name `…/litellm-app/litellm:ci-…`. What you may see if you skip the mirror: a
release pointing at an Artifact Registry path that does not exist. The pods then
sit at `ErrImagePull` and `atomic` rolls the release back at 900s — the apply
"fails", which is the good outcome; the bad one is a plan applied from a machine
that then quietly runs a different `lts` build than the one you probed.

If Docker Hub or GHCR throttles the mirror (anonymous pulls share the runner's IP),
set `var.image_registry_prefix` to a same-region Docker mirror. It routes the
**postgres** pull through Artifact Registry too, which is the image most likely to
be throttled mid-rollout.

To apply everything by hand instead of through CI, the order has one extra step
before the mirror, because the mirror has nowhere to push until `registry.tf` has
run:

```bash
terraform apply -input=false -auto-approve \
  -var="project_id=$PROJECT" -var="zone=$ZONE" \
  -target=google_project_service.litellm_apis \
  -target=google_artifact_registry_repository.litellm_app
# now §3's mirror commands, then:
terraform apply -input=false ll.tfplan
```

Expect several minutes on the plan/apply: the first targeted apply pulls the pool
in through the namespaces' `depends_on`, and a new node has to come up before the
StatefulSet can schedule. Nothing that renders the Helm release is targeted, so a
half-applied run cannot install a gateway against missing Secrets.

## 4. The store is immutable in exactly the ways a plan cannot fix

`fleet-postgres` is a StatefulSet on a zonal `pd-standard` PVC with `Retain` reclaim and
`helm.sh/resource-policy: keep` on the claim. That combination is deliberate — it
makes `helm uninstall` and `terraform destroy` both incapable of deleting billing
data — and it means four operations are manual:

* **Growing the volume.** `volumeClaimTemplates` are immutable, so raising
  `var.postgres_size` does not apply in place. The sequence is: bump the variable,
  `terraform apply` (Terraform replaces the template only if the object is
  recreated — it will not), then edit the live claim:
  ```bash
  kubectl -n shared-stores patch pvc data-fleet-postgres-0 \
    -p '{"spec":{"resources":{"requests":{"storage":"40Gi"}}}}'
  ```
  The class allows expansion, the PV grows in place, Postgres sees it after the
  next `pg_isready` cycle. Nothing restarts.
* **Changing the disk type.** A bound PV's disk cannot change type in place, and
  Kubernetes forbids updating a StorageClass's `parameters` — so editing the
  class replaces it and only claims provisioned afterwards get the new type.
  Existing volumes move by snapshot-and-recreate: the runbook is
  [`docs/GCP_PD_STANDARD_MIGRATION.md`](../../../docs/GCP_PD_STANDARD_MIGRATION.md).
* **Changing anything in the pod template with the same Job/STS name.** Same class
  of problem as the `litellm-migrations` trap fleet-local documents as T-26: a
  finished Job's template is immutable. `stores.tf` avoids it by hashing the inputs
  into the **Job name** (`litellm-db-init-<hash>`) and expiring the old one with
  `ttlSecondsAfterFinished = 3600`. The StatefulSet cannot use that trick, so a
  template change is a delete-and-recreate.
* **Re-creating the StatefulSet against retained data.** If a plan deletes it (or
  you `terraform destroy`, which CI refuses without the `litellm_allow_destroy`
  dispatch input), the PV survives and the new
  pod must find it. Order matters:
  1. `terraform destroy -target=kubectl_manifest.postgres_statefulset -target=kubectl_manifest.litellm_db_init`
     — the consumers first, so nothing is dialing during the swap.
  2. Delete the StatefulSet object if Terraform did not, and confirm the PVC still
     binds: `kubectl -n shared-stores get pvc data-fleet-postgres-0`.
  3. Re-apply. The template must produce the **same** claim name
     (`data-fleet-postgres-0`) or the new pod provisions an empty volume and
     FlexPrice boots against a schema-less database — silent, because `/health`
     does not read the schema.
  4. Only after the data is verified, re-run `terraform apply` in
     `../terraform-flexprice` so its migration Job sees a populated store.

  A Retained PV with no claim is an orphan nobody finds in a console. That is the
  argument for the `keep` annotation, and the argument for doing this by hand.

**Destroy limits.** `terraform destroy` here removes the gateway, the Jobs, the
ConfigMap, the namespaces, the pool, the Secret *containers* and the AR repo. It
does not remove data (Retain + keep) and it does not touch the cluster. Deleting a
Secret container orphans every tenant's sealed credentials — the values are gone
with it.

## 5. Langfuse, if you turn it on

`var.langfuse_enabled` defaults to `false`, and this root **does not install
Langfuse**. Setting it true adds the `langfuse` callback to the chain and mounts
`litellm-langfuse-keys`; it does not make a Langfuse server exist.

There is therefore **no default for `var.langfuse_host`**, and turning the flag on
without it fails the plan:

```
langfuse_host must be set when langfuse_enabled is true: this root installs no
Langfuse, so there is no in-cluster address to fall back to.
```

That is a `lifecycle precondition` on the release (`helm.tf`), added because the
previous behaviour was a guess: `langfuse_host` fell back to
`http://langfuse-web.langfuse.svc.cluster.local:3000`, the **fleet-local** Service
created by `fleet-local/deploy/langfuse/` and by nothing in `deploy/gcp`. Setting the
flag on a cloud stack produced a proxy with healthy probes and zero traces, because
`langfuse_logger` swallows a failed export rather than raising. An address that is
wrong is now a plan error, not a silent data loss.

Set it to whatever the pod must reach — the hosted deployment the fleet already
traces to (`https://cloud.langfuse.com`, or your data-residency host), or a Langfuse
you installed out-of-band:

```bash
terraform plan -var="langfuse_enabled=true" -var="langfuse_host=https://cloud.langfuse.com" \
  | grep -A2 -E 'callbacks|LANGFUSE_HOST'
```

Two things this root does **not** do with Langfuse:

* **It does not own the key pair.** `litellm-langfuse-keys` is a Kubernetes Secret
  only. Its two keys come from `langfuse-public-key` / `langfuse-secret-key` in
  `../terraform`'s `extra_secret_ids` — the containers the egress sidecar already
  resolves for the `/langfuse` route — and CI mirrors them here. One credential, one
  home (the same rule §2 records for `fleet-postgres-password`). §8 is the runbook for
  retiring the container this root used to create.
* **It does not expose one.** No Ingress, no Gateway, no Certificate: the UI (if you
  self-host one) is port-forward territory, exactly as the proxy itself is.

Both callback lists in `helm.tf` are complete on purpose. Helm **replaces** lists,
so a partial overlay that adds `langfuse` would silently drop
`flexprice_callback.flexprice_logger` — the proxy would then meter nothing while
every probe stayed green. The test pins both branches.

The OTLP sink and its key pair stay governed by `CLAUDE.md`'s Langfuse rules: never
put the pair in `OTEL_EXPORTER_OTLP_HEADERS`, and nothing writes LangSmith traces any
more. `docs/LANGFUSE_LOCAL_TO_GKE.md` is the parity record for the whole trace path.

## 6. Reading a failed apply

`atomic` + `cleanup_on_fail` + `wait` mean a release that cannot converge is rolled
back and removed: `helm list` shows nothing and the failure's real reason was an
event on an object that no longer exists. So dump before you re-apply, and dump in
**both** namespaces:

```bash
for ns in shared-stores litellm; do
  kubectl -n "$ns" get pods -o wide
  kubectl -n "$ns" get events --sort-by=.lastTimestamp | tail -60
done
kubectl -n shared-stores logs statefulset/fleet-postgres --tail=40
kubectl -n shared-stores logs job/litellm-db-init-<hash> --tail=40
helm -n litellm list
helm -n litellm history litellm 2>/dev/null | tail -5
```

The five failures worth recognising by symptom:

| Symptom | Cause | Where it is decided |
|---|---|---|
| `fleet-postgres` pod in `CreateContainerConfigError` | `shared-postgres-credentials` missing | §2 |
| pod `Pending`, no events about images | node pool taint without toleration, or the pool has no nodes | `README.md` placement, §3 |
| `ErrImagePull` on `litellm` | mirror step never ran, or `var.image_tag` names a tag that is not in AR | §3 |
| migration hook fails `database "litellm" does not exist` | the db-init Job was skipped or expired before the release ran | §4, `stores.tf` |
| proxy up, `/health/liveliness` 200, but nothing appears in FlexPrice | `FLEXPRICE_API_URL` wrong, or the callback chain lost an entry | §2, §5 |

## 7. Verify after a successful apply

```bash
kubectl -n litellm rollout status deploy/litellm
kubectl -n litellm get svc litellm -o jsonpath='{.spec.clusterIP}'   # must be a real IP, not None
kubectl -n litellm exec deploy/litellm -- ls /callbacks              # the 7 files from callbacks.tf
kubectl -n litellm port-forward svc/litellm 14000:4000 &
curl -s localhost:14000/health/liveliness        # 200, no key
curl -s -o /dev/null -w '%{http_code}\n' localhost:14000/v1/models   # 401 or 403
```

`/v1/models` answering 200 without a key is a misconfiguration, not a convenience:
the gateway would then be an open proxy for whoever can reach the cluster network.

Then wire the consumers, which this root cannot do for you:

```bash
terraform output -raw litellm_service_fqdn   # paste as agentgateway_llm_upstream_host
terraform output -raw litellm_internal_url   # the kagent ModelConfig api_base shape
```

`terraform output -raw litellm_callbacks_sha256` is the digest CI compares against
the live ConfigMap annotation — if they differ, the cluster is running a callback
nobody sourced.

With `langfuse_enabled`, add the one probe that the liveness checks cannot stand in
for. Run it **from the pod**, because `LANGFUSE_HOST` is an address the pod must reach
and not necessarily one a laptop resolves:

```bash
kubectl -n litellm exec deploy/litellm -- python -c \
  'import os,urllib.request as u; print(u.urlopen(os.environ["LANGFUSE_HOST"].rstrip("/")+"/api/public/health",timeout=15).status)'
kubectl -n litellm exec deploy/litellm -- printenv LANGFUSE_HOST
```

A `200` here plus no traces five minutes later means the pair is wrong, not the host:
`langfuse_logger` exports asynchronously and a `401` from Langfuse is a dropped batch,
not a failed request. Check `litellm-langfuse-keys` against
`../terraform`'s containers before touching the callback.

## 8. Retiring the `litellm-langfuse-keys` container

`secrets.tf` no longer creates a Secret Manager container of that name; the pair has one
home (`langfuse-public-key` / `langfuse-secret-key`, owned by `../terraform`). On a stack
where the old container was already seeded, removing it from the source plans a
**destroy**, and the `litellm_reconcile` job refuses a destroying apply on purpose — so the
sequence matters:

1. Seed the two root-stack containers (they are created empty by `../terraform`'s
   `extra_secret_ids`, so `versions add` is the whole step):
   ```bash
   gcloud secrets versions add langfuse-public-key --data-file=/dev/stdin <<<"$LF_PUBLIC_KEY"
   gcloud secrets versions add langfuse-secret-key --data-file=/dev/stdin <<<"$LF_SECRET_KEY"
   ```
2. Land the CI change (the mirror step reads the two containers) and let one reconcile
   fill `litellm-langfuse-keys` from them. Confirm before deleting anything:
   ```bash
   kubectl -n litellm get secret litellm-langfuse-keys \
     -o jsonpath='{.data.LANGFUSE_PUBLIC_KEY}' | base64 -d | head -c 8; echo
   ```
3. Drop the retired container from state, which is the only step that touches it:
   `terraform state rm 'google_secret_manager_secret.litellm["litellm-langfuse-keys"]'`
   — or, if you prefer the plan to show it, re-dispatch `litellm_reconcile` with the
   `litellm_allow_destroy` input (§4 describes the gate; one object, not the store).
4. Delete the container itself, out of band, once nothing reads it:
   `gcloud secrets delete litellm-langfuse-keys --project "$PROJECT_ID"`.

Step 4 is irreversible in the ordinary sense: the versions go with it. If traces matter on
that stack, export the pair before deleting. The Kubernetes Secret of the same name stays —
`fleet-local/scripts/verify-e2e.sh` reads that literal, and §5 explains why only its
*source* moved.

## 9. Tearing the pool down, and bringing it back

`deploy/gcp/litellm-cleanup.sh` and `litellm-recreate.sh` are the terminal half; the CI half is
`.github/workflows/litellm-nodepools.yml` (`workflow_dispatch` only, `dry_run` default true, and a
live destructive run needs `confirm` typed to the word the run prints). Read
[`docs/LITELLM_LOCAL_TO_GKE.md`](../../../docs/LITELLM_LOCAL_TO_GKE.md) for what this root owns.

The one asymmetry versus `flexprice-pool`: this pool carries `shared-stores/fleet-postgres`, which
**FlexPrice also runs against**. So a teardown is a gateway *and* billing outage, not a gateway
outage, and it is not in the substrate power workflow's inputs for that reason (§1's ordering is the
other half of the same argument). What the scripts hold to:

- nothing is cleared until every bound PV in `shared-stores` and `litellm` proves `Retain` — the
  zonal pd-standard disk is the backup, and a `Delete` policy here would take two stacks' data;
- `--destroy-pvc` additionally requires a `pg_dumpall` taken in the same run (and `--yes`), because
  a Retain PD left orphaned is billing history nobody can reach;
- the restore waits on `statefulset/fleet-postgres` before `deploy/litellm`, then reports the
  `flexprice` namespace rather than assuming it recovered.

Terraform still owns the pool either way: the next `litellm_reconcile` refreshes and adopts what the
recreate script created, and `flexprice_reconcile` re-applies on top of it (§1).
