# APPLY — `terraform-flexprice`

The normal path is the `flexprice_reconcile` job in
`.github/workflows/deploy.yml`, not a workstation. This file exists for the two
cases where a human is in front of it: reviewing a plan CI produced, and
recovering from an apply that stopped converging.

Read `README.md` first. It explains the three-release shape, the patched chart
and the AGPL gate; this file is sequence and commands.

> Dry-run reference: the `fleet-gcp/scripts/setup/` steps s07–s09 print this runbook's
> commands in order (probes execute, mutations are printed — run them yourself).

## 0. Prerequisites, in the order they can actually be satisfied

```bash
gcloud container clusters get-credentials substrate-multitenant \
  --region asia-south1-a --project adlc-9e72f
kubectl get nodepool -A >/dev/null 2>&1 || true   # sanity: the context is the right cluster
```

The state prefix is `substrate/flexprice`, in the same bucket the other roots
use:

```bash
terraform init -backend-config="prefix=substrate/flexprice"
```

**Apply `../terraform-litellm` before this root.** The metadata Postgres is not
rendered here: `values/base.yaml` sets `postgres.external.enabled: true`, and all three
releases dial `var.postgres_host` = `fleet-postgres.shared-stores.svc.cluster.local`,
which that root creates (and whose password container it owns, §2). On a cluster where
it has not been applied, the migration Job's `wait-for-postgres` init container retries
until the release's 900s `atomic` window closes — a failed apply that names no missing
object. The check is `terraform -chdir=../terraform-litellm output -raw
shared_postgres_host`, and CI encodes the same ordering in
`flexprice_reconcile`'s `needs: [changes, litellm_reconcile]`.

**The chicken-and-egg in the supply chain.** The chart is installed *from*
Artifact Registry, and Artifact Registry is created *by* this root — so the first
run cannot install anything, because there is nothing to install from. Break it in
this order:

```bash
terraform apply -target=google_artifact_registry_repository.flexprice_app \
                -target=google_artifact_registry_repository.flexprice_chart \
                -target=google_project_service.flexprice_apis
```

Then build and push, then apply the rest. CI does exactly this: the job's
"ensure repos" step is a targeted apply ahead of the image and chart steps. The
image step is conditional, though: CI builds it only when something the binary is
made from moved (`deploy/flexprice/VERSION`, the tracked chart, or the staging
script), and otherwise resolves the `flexprice-app` tag the live Deployment already
runs — the same `-ci<digest12>` identity, so a module-only reconcile is a no-op plan
rather than a re-tagged rollout. Force it with the `flexprice_build` dispatch input.

## 1. Chart and image

`deploy/flexprice/VERSION` pins the upstream commit the **image** builds from.
The **chart** is staged from this repo's tracked copy
(`flexprice/infrastructure/helm/flexprice`) — the same chart
`scripts/flexprice-helm.js` installs into kind locally — so the template set the
dev stack was measured on and the one GKE installs are one artifact. Both are
built, not pulled — `ghcr.io/flexprice/flexprice` is a private package and the
chart OCI repo answers 401 to an anonymous token request.

```bash
# From the repo root. The staging strips the un-vendored subchart dependencies,
# verifies the infra.probes seam (chart 1.12.1+: probe windows are VALUES, not a
# template patch — see values/base.yaml), and injects placement into the three
# templates that expose none. It prints the staged tree's sha256.
node scripts/flexprice-stage-chart.js \
  --source flexprice/infrastructure/helm/flexprice \
  --out /tmp/staged/flexprice --version 1.12.1+fleet.3        # prints the sha256
helm lint /tmp/staged/flexprice --values values/base.yaml     # lint WITH the cloud values
helm package /tmp/staged/flexprice -d /tmp/pkg

# Registry login BEFORE push. Artifact Registry pairs the credential kind with
# the username: an access token must be presented as `oauth2accesstoken`
# (`_json_key` only accepts a full service-account key file and 401s on a token).
gcloud auth print-access-token | helm registry login oci://asia-south1-docker.pkg.dev \
  --username=oauth2accesstoken --password-stdin
helm push "/tmp/pkg/flexprice-1.12.1+fleet.3.tgz" \
  oci://asia-south1-docker.pkg.dev/adlc-9e72f/flexprice-chart

# The image is a plain Docker build of the pinned checkout, tagged with something
# **meaningful** rather than left to a digest alone:
git clone https://github.com/flexprice/flexprice /tmp/flexprice
git -C /tmp/flexprice checkout 2152453032098000f8b76b07bc869013313ff338
docker build -t asia-south1-docker.pkg.dev/adlc-9e72f/flexprice-app/flexprice-app:v2.1.48-fleet1 /tmp/flexprice
docker push  ...same tag...
```

Record three values in `deploy/flexprice/VERSION`: the image digest, the chart
version, and the patched-chart sha256 the staging script printed. A Terraform
apply with `chart_version` pointing at a chart nobody recorded the sha for is a
deployment of templates whose patches were never re-derived from the pinned
commit.

**Set `image_tag`, not only `image_digest`.** The migration Job's name hashes
`env` plus `<repository>:<tag | .Chart.AppVersion>`, and this chart's `appVersion`
is the constant `"1.0.0"`. With an empty tag, an image-only bump keeps the same
Job name, the new image's versioned migrations never run, and nothing complains —
`/health` does not read the schema. This is the one silent failure in the design.

## 2. Secrets, before the first apply

Four Secret Manager containers are in this root's state; the fifth,
`fleet-postgres-password`, belongs to `../terraform-litellm` — one container for the
database both stacks now share, so rotating the billing password is not also a LiteLLM
change. All five exist with no versions. Seed each one out-of-band, then let CI mirror
the enabled versions into the Kubernetes Secret `flexprice-secrets` that
`secrets.existingSecret` points at (the KEY it fills stays `postgres-password`, whatever
the container is called, because that is the name the chart's templates reference):

```bash
for id in fleet-postgres-password flexprice-clickhouse-password \
          flexprice-auth-secret flexprice-encryption-key flexprice-api-key-keys; do
  gcloud secrets describe "$id" --project adlc-9e72f     # must exist
done
```

`flexprice-api-key-keys` must pin tenant `00000000-0000-0000-0000-000000000000`,
the seeded tenant the migration creates; a key map with any other tenant id
authenticates nothing and every API call answers 401.

The plane keys are **not** in this list. They are minted after the stack is up by
`scripts/flexprice-provision.js`, because a key Terraform creates is a key whose
rotation is a plan.

Check the render before applying, with the values this root actually sends:

```bash
helm template flexprice-infra /tmp/staged/flexprice -n flexprice \
  --values values/base.yaml --values /tmp/review-infra-overlay.yaml \
  | grep -E 'storageClassName|nodeSelector|timeoutSeconds'
```

Expect: four `storageClassName: "<var.storage_class_name>"`, a nodeSelector +
toleration in all four StatefulSets, and every infra probe rendering
`timeoutSeconds: 20` / `failureThreshold: 6` — values-driven through
`infra.probes` in `values/base.yaml`, not a template patch. A rendered `5`/`3`
here means the values widening was lost or the chart moved off the seam.

**After an upgrade from the pre-1.11 chart** (a stack that ran `1.10.0+fleet.1`):
ClickHouse renames the old unbounded system-log tables to `<name>_0` rather than
converting them, and they keep their monthly partitions in the merge queue. Drop
the orphans once, from a `clickhouse-client` against `flexprice-clickhouse`:
`metric_log_0`, `asynchronous_metric_log_0`, `text_log_0`, `part_log_0`,
`error_log_0`, `processors_profile_log_0`, `opentelemetry_span_log_0`, plus
`trace_log` / `query_thread_log` if present. A greenfield install needs none of
this — the logs are bounded from first boot.

## 3. Apply, and what the ordering buys

```bash
terraform plan      # expect creates only, 0 destroys
terraform apply
```

`depends_on` fixes the sequence: namespace → pool → infra release → db-init Job +
Temporal → migration release → app release → front. The first link this root does not
own is the database the migration waits on: `shared-stores/fleet-postgres` must already
be `Ready` (§0). The two `kubectl_manifest`
Jobs between infra and migration are not decoration: the chart never creates the
`temporal` **database**, and the Temporal Deployment/Service are owned here
because the chart's own `templates/infra/temporal.yaml` does not produce the
Service name everything else is configured to reach.

`ingress_hostname` defaults to `""`, which keeps the whole front (address,
Issuer, Certificate, EnvoyProxy, Gateway, HTTPRoute, HTTP redirect) at count 0.
Deploy dark, prove the data plane, then set the hostname and create the one A
record:

```bash
terraform output flexprice_dns_hint
# A record: flexprice.archagentix.com -> 34.x.y.z (region asia-south1, TTL 300)
```

Until that record resolves, the Certificate sits `Pending` with no error message
that names DNS. Nothing in this repo writes Cloud DNS.

## 4. Reading a failed apply

`atomic` + `cleanup_on_fail` mean a release that cannot converge is rolled back
and deleted, so **the cluster shows nothing afterwards**. Look while it is still
failing — CI dumps all of this on a non-zero apply:

```bash
kubectl -n flexprice get pods -o wide
kubectl -n flexprice get events --sort-by=.lastTimestamp | tail -40
helm -n flexprice list
kubectl -n flexprice logs job/flexprice-migration-<hash> --all-containers
```

The four failure modes worth recognising by symptom:

| Symptom | Cause | Fix |
|---|---|---|
| Pod `Pending`, no event naming a failure | missing toleration — the pool is `NoSchedule` and a component template exposes no placement keys | the staged chart injects them; re-run the staging build |
| Postgres/ClickHouse pod restarts forever, `connection reset by peer` in the migration Job | probes not widened (an unpatched chart was pushed) | rebuild from the pinned commit, compare the sha256 |
| Worker crash-loops: `ensure temporal server schedules: describe temporal schedule "credit-grants-processing": Namespace default is not found.` | Temporal's `default` namespace was never registered | check the `flexprice-temporal-bootstrap` Job ran and that `temporalConfig.address` is `flexprice-temporal-frontend:7233` |
| `ErrImagePull` on a node | the node SA lacks `roles/artifactregistry.reader`, or the pull is anonymous Docker Hub | `iam.tf` binding; or set `image_registry_prefix` |
| A template fix merges and the pod crashloops *unchanged*: `observedGeneration == generation`, `updateRevision != currentRevision`, and the pod still carries the old `controller-revision-hash` | a StatefulSet rolling update only replaces a pod that is `Available`. A crashlooping container leaves the pod `Running` but never Ready, so the controller creates the new revision and then defers that ordinal indefinitely — the fix is in the template and will not reach the running pod | delete the stuck pod once (`kubectl -n flexprice delete pod flexprice-clickhouse-0`); the recreated pod boots from `updateRevision`. This bit the fsGroup rollout (#464): the `+fleet.2` template was applied, the pod was 46h old and stayed on `+fleet.1`, and `--atomic wait` timed out on it |

`pending-install`/`pending-upgrade` left in `helm list` means the process was
killed mid-apply rather than the release failing; the next `terraform apply`
resumes it. Do not run `helm rollback` to "clear" it — that desynchronises the
release from what Terraform's state believes.

## 5. What is not declarative, and must not be automated

* **Immutable StatefulSet fields.** Volume templates, `serviceName` and
  `selector` cannot be changed in place; Helm fails with
  `field spec...volumeMounts[0].name is immutable`. The sequence is: taint the
  pool and drain, `helm uninstall` the infra release (the `helm.sh/resource-policy:
  keep` annotation and `Reclaim=Retain` are what protect the data), fix the
  values, re-install, un-drain. A PVC itself is never deleted by any of this —
  deleting one is a greenfield reset, and there is no backup path in this module.
* **Changing `storage_class_name` or `static_ip_name` after the first apply.**
  Both are create-before-destroy in effect; renaming the class orphans the PVCs
  that reference the old name. Treat these as immutable.
* **A chart version bump.** Re-run the staging build from the tracked copy,
  re-record the sha256, and then check the three things the chart may silently
  stop doing: rendering the namespace bootstrap Job (see the README), exposing
  the placement keys the patch assumes, and keeping the `infra.probes` seam the
  values file relies on — staging fails on a *partial* seam, but a fully
  reverted seam (literals back in the templates) would stage clean and deploy
  the fragile windows anyway. That last one is what the `helm template` probe in
  §2 is for.

## 6. Destroy

```bash
terraform destroy
```

The databases survive by intent: `Reclaim=Retain` on the StorageClass plus
`helm.sh/resource-policy: keep` on the PVCs and the class itself mean a destroy
removes workloads, not billing data, and leaves PVs claiming a class name that no
longer exists. The metadata **Postgres is not in this state at all**: a destroy here
leaves `shared-stores/fleet-postgres` running with the billing rows inside it, because
the object belongs to `../terraform-litellm` — which is the whole argument for putting
the shared store in a third namespace rather than in `flexprice`. That is recoverable (recreate the class with the same name) and it
is also the reason `destroy` here is not a cleanup command. Delete the disks
explicitly if the intent is really to erase the stack, and record that a greenfield
module has no migration *out* — there is no export path, because nothing has ever
been cut over to it.
