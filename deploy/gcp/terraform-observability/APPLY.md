# APPLY — `terraform-observability`

The order, the seeding, the pairing with the other roots, and what "it worked" looks like.
Every command below is run from this directory unless it says otherwise, with
`PROJECT=<project_id>` and `NAMESPACE=telemetry`.

## 0. Prerequisites, in the order they can actually be satisfied

1. **The cluster exists.** `var.cluster_name` (default `substrate-multitenant`) is read through a
   data source, never created. If `terraform plan` fails on
   `google_container_cluster.substrate: doesn't exist`, `../terraform-substrate-gke` has not been
   applied and there is nothing here to install into.
2. **`kubectl` points at it**, in the same project and region you are about to plan with:
   `gcloud container clusters get-credentials "$CLUSTER" --region <region> --project "$PROJECT"`.
   The zone input matters even for a zonal-cluster read: the stores' PersistentVolumes are zonal,
   so `var.zone` must equal the cluster's location or the PVCs bind on a node that cannot reach them.
3. **The StorageClass exists.** The default `var.storage_class = "fleet-retained"` is created by
   `../terraform-litellm` (its own `kubernetes_storage_class_v1`), not here. That is the first hard
   dependency between the two roots and the reason §1 puts litellm first.
4. **Your identity can do the work**: `roles/container.admin` (or the equivalent) on the cluster for
   the Helm releases, `roles/secretmanager.admin` for the containers in §2, and Compute
   network/administrator rights for the firewall rule if you turn the front on. The CI deployer SA is
   granted only `roles/secretmanager.secretVersionManager` on the two containers this root creates.
5. **A state bucket.** This root does not run with local state (same rule as
   `../terraform/versions.tf`): `prefix=substrate/observability`.

## 1. Ordering — what must be applied before and after this root

```
../terraform-litellm  ──►  THIS ROOT  ──►  the substrate/kagent install  ──►  ../terraform
   (fleet-retained          (the plane       (helm values pointed at          (billing + orchestrator
    StorageClass,             exists)         the collector address)          vpc_access, if the
    LiteLLM for the                                                          front is on)
    judge's model)
```

| Direction | What moves | Where it is read |
|---|---|---|
| litellm → here | `fleet-retained` StorageClass; LiteLLM's in-cluster URL as `var.agentevals_model_base_url` | `variables.tf`, `agentevals.tf` |
| here → substrate/kagent | `otel_collector_otlp_http_base_url` (in-cluster producers) | **not a Terraform input**: no root in this repository declares an OTLP variable for the actors — `../terraform-substrate-gke` installs neither the substrate nor the kagent release. The agent's `OTEL_EXPORTER_OTLP_ENDPOINT`, its `egress` grant naming the collector origin, and the content-capture toggle are applied by whoever runs that install, exactly as `fleet-local/deploy/charts/kagent-tenant/ci/values-fleet.yaml:91-96,190-224,281-283` spells them locally. `../terraform-substrate-gke/README.md` holds the mapping and the sampling-ratio absence. |
| here → `../terraform` | `otel_otlp_front_metrics_endpoint` / `…_traces_endpoint` and the `vpc_access` pairing | §5 |
| substrate → here | `var.substrate_namespace` (default `ate-system`) and the substrate app list, so the PodMonitors name real deployments | `values/kps/monitors.yaml` |

That asymmetry is deliberate rather than unfinished. `../terraform-substrate-gke`'s APPLY.md
records that the installer owns `ate-system`'s contents and the root only claims the namespace, so a
`helm_release` for the collector's consumers would be a second owner of objects Terraform has been
told not to touch. This root therefore publishes the address and stops there; §5 is the one hop CI
can and does carry, because `../terraform` owns both ends of it.

Nothing in this root writes to an object another root manages. The one object it creates outside its
own namespace is the kagent UI `Ingress`, which has to sit in `var.kagent_namespace`: an Ingress cannot
reference a Service across namespaces, and with a cross-namespace backend the GCE controller leaves the
URL map pointing at nothing while reporting the ingress healthy. It creates no Service, no Deployment
and no RBAC there, and it points at
`kagent-ui.kagent.svc.cluster.local:<var.kagent_ui_port>`. No root in this repository installs the
kagent release — the operator arrives with the installer, `../terraform-substrate-gke` grants only the
publish RBAC (`kagent_rbac.tf`), and `../terraform/kagent.tf` declares no resources — so this root
fronts a UI it does not own. A second `Ingress` for the same host on a different class is allowed by
the GCE controller, which is why that is possible at all.

## 2. Secrets: containers, values, mirrors

Terraform creates the **containers**; you (or CI) put values in them, and then the plane's pods read
them through Kubernetes Secrets that this root does *not* create — no manifest in this repository can
carry a value, and `terraform apply` should not be the step that pastes one.

Three Secret Manager ids, and the k8s Secret + key each one fills:

| Secret Manager id | k8s Secret (name from a var) | key | Needed when |
|---|---|---|---|
| `grafana-admin-user` | `grafana-admin-password` | `admin-user` | `stack_enabled` |
| `grafana-admin-password` | `grafana-admin-password` | `admin-password` | `stack_enabled` |
| `agentevals-judge-openai-api-key` | `agentevals-judge` | `OPENAI_API_KEY` | `agentevals_enabled` |

The k8s Secret name is `var.grafana_admin_secret_name` and it holds **two** keys, because
kube-prometheus-stack's grafana subchart reads both from `admin.existingSecret`
(`templates/secret.yaml`, `_pod.tpl`). A Secret with only the password renders a pod that starts and
then refuses every login, which looks like a wrong password rather than a missing key.

Seeding happens **after** §4, not before it: this root declares the containers, so an
out-of-band `gcloud secrets create` would leave one object in two states and the plane's first
apply would fail with `ALREADY_EXISTS`. That is the same split the flexprice and litellm roots
use, and it is why `deploy/gcp/bootstrap.sh` does *not* ensure these three ids. `deploy/gcp/deploy.sh`
seeds the ones you supply (`GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD`,
`AGENTEVALS_JUDGE_API_KEY`) through its `seed_plane_secret` step, which refuses with this ordering
hint when the container is missing:

```bash
./deploy.sh   # seeds grafana-admin-user grafana-admin-password agentevals-judge-openai-api-key, once §4 has created them
```

Or by hand, so a value touches neither a file nor your shell history:

```bash
printf '%s' "$GRAFANA_ADMIN_USER"     | gcloud secrets versions add grafana-admin-user     --data-file=/dev/stdin
printf '%s' "$GRAFANA_ADMIN_PASSWORD" | gcloud secrets versions add grafana-admin-password --data-file=/dev/stdin
printf '%s' "$JUDGE_KEY"              | gcloud secrets versions add agentevals-judge-openai-api-key --data-file=/dev/stdin
```

And mirror each into the k8s Secret its consumer reads, so the value keeps ONE home in Secret Manager
and one projected copy in the cluster:

```bash
kubectl -n "$NAMESPACE" get secret grafana-admin-password >/dev/null 2>&1 ||
  gcloud secrets versions access latest --secret=grafana-admin-user --project "$PROJECT" |
    { read -r U; gcloud secrets versions access latest --secret=grafana-admin-password --project "$PROJECT" |
        { read -r P; kubectl -n "$NAMESPACE" create secret generic grafana-admin-password \
            --from-literal=admin-user="$U" --from-literal=admin-password="$P"; }; }

kubectl -n agentevals get secret agentevals-judge >/dev/null 2>&1 ||
  gcloud secrets versions access latest --secret=agentevals-judge-openai-api-key --project "$PROJECT" |
    kubectl -n agentevals create secret generic agentevals-judge --from-file=OPENAI_API_KEY=/dev/stdin
```

Two absences are deliberate. There is **no** provider key for the collector or the stores: they export
in-cluster, and Cloud Trace authorises through Workload Identity (`iam.tf`). And the judge's key is
**not** copied out of kagent's `default-model-config` the way the blog does it — that path puts a
credential through a terminal and gives it a second home. Point the judge at LiteLLM
(`var.agentevals_model_base_url`) and its spend is metered like every other model call.

## 3. Plan first, with the flags you actually intend

```bash
terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=substrate/observability"
terraform plan -var="project_id=$PROJECT" -var="stack_enabled=true" -out=obs.tfplan
```

Expect the plan to contain, in order: the node pool, the two namespaces, four Helm releases (+1 for
the judge), the collector GSA + its two grants, three Secret containers + grants, four ConfigMaps, one
PrometheusRule, and (dark by default) no firewall, no address, no front Service, no NetworkPolicy.

`terraform validate` and `terraform fmt -check -recursive` must be clean before you apply, and
`node --test ../../observability-infra.test.js` from `deploy/gcp/` holds the values files, the dashboards
and the CI job against the source — including every `@@TOKEN@@` in every values file, which is the
class of bug a plan cannot catch (an unsubstituted `@@PROMETHEUS_RETENTION@@` is a valid-looking string
that the operator refuses at pod start).

## 4. Apply, in two phases

```bash
terraform apply obs.tfplan
```

If this is the **first** install into an empty namespace and the apply refuses a `PrometheusRule`
because the CRD is unknown, that is the known shape of the problem rather than a bug here: the CRDs are
installed by `helm_release.kps`, and a manifest of a custom type cannot be validated before the object
that defines its type exists. `alerts.tf` uses the `kubectl` provider for exactly this reason (its
header states the difference from `kubernetes_manifest`, which front.tf needs not to care about because
NetworkPolicy is a built-in type). If your provider version still blocks it, apply in two passes:

```bash
terraform apply -var="project_id=$PROJECT" -var="stack_enabled=true" \
  -target=google_container_node_pool.observability \
  -target=kubernetes_namespace_v1.telemetry \
  -target=helm_release.kps
# wait for the operator's CRDs, then the whole root:
terraform apply -var="project_id=$PROJECT" -var="stack_enabled=true"
```

Every release runs with `atomic = true, cleanup_on_fail = true, timeout = 900`. That is the reason a
failure here is usually *quiet*: a pod that never becomes ready is rolled back to the previous revision
(the first revision being nothing at all), so the symptom is an absent release rather than an error
message. §7 is how to read it.

One silent failure sits *under* all five releases, and no plan sees it: a node pool that is `RUNNING`
and holds zero nodes. Sized through `autoscaling` on a cluster whose autoscaler is off, GKE accepts the
block, reads it back as configured, and never raises the instance group — so every pod is Pending on a
taint that matches perfectly, and `atomic` spends 900s per release reaching the conclusion. Check the
pair before an install, and the CI job's pool step waits for a Ready node rather than assuming one:

```bash
gcloud container clusters describe "$CLUSTER" --location "$ZONE" --format='value(autoscaling.enabled)'
gcloud container node-pools list --cluster "$CLUSTER" --location "$ZONE" \
  --format='table(name,autoscaling.minNodeCount,autoscaling.maxNodeCount,state)'
kubectl get nodes -L cloud.google.com/gke-nodepool
```

An empty first line means the autoscaler is off: set `var.node_autoscaling_enabled = false` (the
default, which sizes the pool with `node_count = var.node_min_count`), or enable the cluster
autoscaler. Both halves update in place, so changing the flag resizes the pool rather than replacing
it. The CI pool step waits for a Ready node in the pool before it installs anything, and reads the
pool's name out of `terraform state show` rather than `terraform output` — this phase is a `-target`ed
apply, and Terraform says a targeted apply may leave outputs unrefreshed (on a state that never wrote
them it prints "No outputs found" on stdout and still exits 0). The pool in the middle of a fleet that has been scaled to zero by hand needs the same decision —
`min_node_count` does not raise it back.

## 5. Turning on the Cloud Run front — the pairing

The front exists because billing's actor-session sweeper
(`packages/shared-core/src/otel/actor-metrics.js`) runs on Cloud Run and cannot dial
`otel-collector.telemetry.svc.cluster.local:4318`. Two flags in **two roots** must be set together:

```
THIS ROOT:            telemetry_front_enabled      = true
                      telemetry_vpc_egress_enabled = true
                      vpc_network / vpc_subnet / cloud_run_egress_cidr set.
                      cloud_run_egress_cidr is the SUBNET's PRIMARY range as a CIDR
                      (substrate-subnet, 10.10.0.0/20) — Direct VPC egress takes its source
                      IPs from there, not from a `serverless` connector range and not from
                      the GKE `pods`/`services` secondary ranges.
../terraform:         telemetry_vpc_egress_enabled = true AND
                      telemetry_otlp_metrics_endpoint = <otel_otlp_front_metrics_endpoint>
                      which adds the gated `vpc_access` block on billing + orchestrator on the
                      SAME var.vpc_network/var.vpc_subnet (deploy/gcp/gateway-vpc-egress.test.js
                      gates which services carry one).
```

Half of it is not an error. With the front and no `vpc_access`, the push leaves Cloud Run over the
public path and the ILB refuses it; with `vpc_access` and no front, the endpoint resolves and nothing
listens. Either way `emit()` returns false, the session is re-queued, and what you see is a missing
series — which is why the alert for this state (`FleetActorSessionPushGap`) is an
`absent_over_time` rather than an error rate.

Then verify the front by reading the **bound** address back rather than the input, because the Service
can hold an annotation naming an address the load balancer never claimed:

```bash
kubectl -n "$NAMESPACE" get svc otel-collector-ilb \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}{"\n"}'
# must equal `terraform output otel_otlp_front_ip`, and must equal var.telemetry_ilb_ip if you pinned one
```

From inside the VPC (not from your laptop — the address is RFC1918). A throwaway pod is enough, and
needs no image of the fleet's own:

```bash
FRONT_IP="$(terraform output -raw otel_otlp_front_ip)"
kubectl -n "$NAMESPACE" run otlp-probe --rm -i --restart=Never --image=busybox:1.36 -- \
  sh -c "nc -vz $FRONT_IP 4318; \
         wget -qO- --header='Content-Type: application/x-protobuf' --post-data='' \
              http://$FRONT_IP:4318/v1/metrics"
# Run it IN the plane's namespace: the collector's NetworkPolicy admits `telemetry`, `ate-system` and
# `kagent` (front.tf), so a probe from some other namespace would fail for the POLICY rather than for
# the front the day ../terraform-substrate-gke flips network_policy_config on. The pod carries no
# nodeSelector, so the pool's taint does not strand it. `succeeded` on nc plus an OTLP HTTP reply (a
# 400/415 on an empty body is a LISTENING collector, not a broken one) is the pass condition. A
# refused connection with the Service bound is the firewall: check the node's tag
# (`gcloud compute instances list --filter=tags.items=<terraform output -raw observability_node_tag>`)
# and the source range against the subnet's serverless secondary range.
```

## 6. Verify after a successful apply

```bash
# releases
helm -n "$NAMESPACE" list

# the monitors were READ, not just created: this is the check the selector contract needs
kubectl -n "$NAMESPACE" get servicemonitors,podmonitors
kubectl -n "$NAMESPACE" get prometheus -o jsonpath='{.items[0].spec.serviceMonitorSelector.matchLabels}{"\n"}'
# must print the same labels as `terraform output monitor_selector_labels` — and read the
# matchLabels, not the selector: a selector that prints `{}` is not "no labels configured", it is
# an EMPTY selector, which matches every monitor in the namespace. That is the pruned shape, and
# it is the failure mode of a flat label map passed where a LabelSelector belongs (§7).

# targets actually up (port-forward the KPS prometheus, service name from outputs)
kubectl -n "$NAMESPACE" port-forward svc/fleet-kps-prometheus 9090:9090 &
curl -s localhost:9090/api/v1/targets | jq -r '.data.activeTargets[] | [.health, .labels.job] | @tsv' | sort | uniq -c

# the plane's own series exist
curl -s 'localhost:9090/api/v1/query?query=count({__name__=~"otelcol_.*"})' | jq .data.result
curl -s 'localhost:9090/api/v1/query?query=substrate_spans_total' | jq '.data.result | length'
curl -s 'localhost:9090/api/v1/query?query=up{namespace="'"$NAMESPACE"'",service="otel-collector"}' | jq .data.result

# rules loaded
curl -s localhost:9090/api/v1/rules | jq '[.data.groups[].rules[].name] | map(startswith("Fleet")) | any'
curl -s 'localhost:9090/api/v1/query?query=prometheus_config_last_reload_successful' | jq .data.result

# stores healthy, and their volumes mounted
kubectl -n "$NAMESPACE" get pvc
curl -s -o /dev/null -w '%{http_code}\n' localhost:3100/ready   # after a loki port-forward
curl -s -o /dev/null -w '%{http_code}\n' localhost:3200/ready    # after a tempo port-forward
```

Grafana, with the four dashboards imported by the sidecar:

```bash
kubectl -n "$NAMESPACE" port-forward svc/fleet-kps-grafana 3000:80 &
kubectl -n "$NAMESPACE" logs deploy/fleet-kps-grafana -c grafana-sc-dashboard | tail -20
# "Found dashboards" must list four files; an empty list with no error is the label mismatch
# (base.yaml sidecar.dashboards.label/labelValue vs the ConfigMap labels in dashboards.tf)
```

A producer end-to-end, which is the only check that exercises the whole contract: run one actor
session (or wait for billing's sweeper tick) and read the gauge back.

```bash
curl -s 'localhost:9090/api/v1/query?query=substrate_actor_running_seconds_total' | jq '.data.result | length'
curl -s 'localhost:9090/api/v1/query?query=time()-max(timestamp(substrate_actor_running_seconds_total))' | jq -r '.data.result[0].value[1]'
```

A non-zero count with a fresh timestamp is the pass: it means the push left the producer, the front
delivered it (when the front is on), the collector's exporter served it, and Prometheus scraped it.
`docs/SUBSTRATE_METRICS.md` §5 explains the gauge's shape and why `last_over_time` is the correct read;
Fleet / Actor sessions panel 4 shows the same age in the UI, with the thresholds that page.

## 7. Reading a failed apply

| Symptom | Usual cause here | Where it is written down |
|---|---|---|
| `helm list` shows no release, apply said `timed out waiting for the condition` | a pod is Pending: the pool's taint and the release's toleration disagree, or the PVC cannot bind on a zonal PD from another zone | `node_pool.tf`, `local.observability_placement` |
| Every pod Pending **and** the toleration matches | the pool has no node: `kubectl get nodes -L cloud.google.com/gke-nodepool` lists nothing for it, because an `autoscaling` block on a cluster whose autoscaler is off reserves nothing | §4's pool check, `var.node_autoscaling_enabled` |
| Release rolled back to revision 1 with no pods | `atomic` + `cleanup_on_fail`: read the pod that never became ready, not the Helm message | `kps.tf`, `collector.tf` |
| Apply failed with `... is invalid: spec.<field> in body should match ...` and **no** pod ever existed | a CRD field arrived in a shape the API server refuses, so the release was rendered and uninstalled before anything scheduled — there is nothing to describe. The one hit here was `retentionSize: "80%"`: the CRD wants a byte quantity with a trailing `B` (`40GiB`; even the Kubernetes `40Gi` is refused), not a fraction of the volume | `var.prometheus_retention_size`, and the precondition in `kps.tf` that refuses it at plan |
| Prometheus pod in `CreateContainerConfigError` / CrashLoop at start | a mirrored Secret has no key (Grafana needs both keys; the judge needs `OPENAI_API_KEY`) or a retention string arrived unsubstituted | §2, and `observability-infra.test.js`'s token inventory |
| `up` has no series for a job you created a monitor for | the monitor's labels do not equal `var.monitor_selector_labels` | `values/kps/base.yaml`'s selector block |
| Grafana panels say "no data" while the store is healthy | the datasource URL was built from a release name that is not `fullnameOverride`, or a token survived substitution | `main.tf`'s `kps_release_name` comment, `dashboards.tf` |
| `Error: failed to discover API for this object` on the PrometheusRule | the operator's CRDs are not registered yet — §4's two-phase apply | `alerts.tf` |
| `helm_release.kps` reported `Creation complete` and the job still died at the CRD wait with `customresourcedefinitions… "…monitoring.coreos.org" not found` | the wait names the wrong API group: the stack's group is `monitoring.coreos.com`, so the object is NotFound no matter how healthy the release is, and the run stops between the operator pass and the plan pass | `Install the operator and wait for its CRDs` in `.github/workflows/deploy.yml` |
| The release is deployed and Prometheus runs, but `kubectl -n <ns> get alertmanager` shows `RECONCILED False` with no StatefulSet and no pod | the Alertmanager config cites a receiver it does not declare — the chart's default route silences Watchdog into a receiver named `null`, and replacing `receivers` with a list of your own leaves that citation dangling. The operator logs `undefined receiver "null" used in route` forever, and Helm reports success because the object it waits on is the CR, not the pod | `values/kps/base.yaml`'s `route.routes`, and the wired branch in `kps.tf` |
| Loki is stuck at `pending-install` and the install step looks merely slow, while `loki-0` is in `CrashLoopBackOff` with `failed parsing config: ... field max_look_back_period not found in type validation.plain` | a `limits_config` key that Loki 3.x removed. The binary exits at parse, so the pod never passes the chart's `/ready` probe and helm's `--wait` spins until it times out: the failure reads as a slow install, not as a config error. The 3.x retention key is `limits_config.retention_period`, which only does something because `compactor.retention_enabled` is true | `values/loki/base.yaml`'s `limits_config` block |
| `Error: could not download chart: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3A…%3Apull: 403 Forbidden` on a `helm_release` | the chart path is doubled, not the credentials missing: the provider composes the OCI reference as `${repository}/${chart}`, so a `repository` that already ends in the chart name asks GHCR for a path that does not exist — and an anonymous pull of a nonexistent repository is refused at the token endpoint (403) instead of at the manifest (404), which reads as a registry-auth problem. Check the `scope=` in the message: the chart name appears twice. | `collector.tf`, `agentevals.tf`, and the pair test in `observability-infra.test.js` |
| `otel-collector` in `CrashLoopBackOff`, the pod prints `failed to get config: cannot unmarshal the configuration` and names one exporter with `has invalid keys: <field>` | a component key the pinned collector binary does not declare. The config is parsed before anything binds a port, so with `wait` + `atomic` this is a failed release and no pod, not a degraded one. The field list is the binary's, not the chart's or the blog's: validate it by rendering the chart's ConfigMap and running `otelcol-contrib validate --config` with the same image digest the release pins (`data.relay` is the key chart 0.184.3 writes) | `values/otel-collector/*.yaml`, `var.collector_image_digest` |
| `Verify the plane answers` fails with `Error from server (NotFound): statefulsets.apps "fleet-kps-prometheus" not found` while every pod in the namespace is `Running` and `helm list` shows all four releases `deployed` | the step asserted the wrong object kind for the name it had. `<fullnameOverride>-prometheus` is the **Prometheus CR** and its **Service**; the object the operator builds is a StatefulSet named `prometheus-<cr-name>`, i.e. `prometheus-fleet-kps-prometheus` (same rule as `alertmanager-<cr-name>`). So the plane was green and only the verification was wrong — which is why the apply steps above it went through. Audit such a failure with `kubectl -n "$OBS_NAMESPACE" get sts,pods -l app.kubernetes.io/instance=fleet-kps` before changing the release. | `.github/workflows/deploy.yml`'s verify step, pinned by `observability-infra.test.js` |
| `terraform apply` succeeds, `up` returns every job you expect, yet `kubectl get prometheus -o jsonpath='{.items[0].spec.serviceMonitorSelector}'` prints `{}` — and the plane is scraping monitors this root meant to exclude | a flat label map was passed where a `metav1.LabelSelector` belongs. The chart emits the value verbatim, the fields accept only `matchLabels`/`matchExpressions`, and a structural CRD **prunes** unknown keys instead of refusing them: the object applies, stores an empty selector, and an empty selector matches everything. So the intended bound is silently the opposite of a bound — every ServiceMonitor and PrometheusRule in the namespace, at full cardinality cost, with no error anywhere in the plan or the release. The tell is that the selector reads `{}` while `helm get manifest` shows the labels: the render was right and the API trimmed it. | `kps.tf`'s three `*Selector` values (now `{ matchLabels = local.monitor_selector }`) |
| Narrowing the selector makes a scrape job vanish with no error | the label never reached a **subchart's** monitor: `commonLabels` applies to the parent chart's objects only, so `grafana`'s and `kube-state-metrics`' ServiceMonitors arrived without `fleet.dev/telemetry`. They are visible in `kubectl get servicemonitors --show-labels` and in the live job list, and they are the two that disappear first when the selector starts being honoured. | `kps.tf`'s `grafana.serviceMonitor.labels` and `kube-state-metrics.prometheus.monitor.additionalLabels` |
| The judge is scored nothing and logs nothing | `grpcApi` is disabled on purpose and `OPENAI_BASE_URL` is empty (the image's default is api.openai.com, which the plane's egress does not allow) | `agentevals.tf`, `var.agentevals_model_base_url` |
| Ingress has no address | the L7 addon: `gke.tf`'s `addons_config` does not disable it, so `gce-internal` should exist — `kubectl get ingressclass` decides, and its absence means the object syncs nothing | `agentevals.tf` |

## 8. What a destroy keeps, and how to finish the job

`terraform destroy` in this root removes the releases, the namespaces' contents it created, the
monitors/rules/dashboards, the GSA and its grants, the pool, and (if created) the front's address,
firewall and policy. It does **not** remove:

- the cluster, or anything in another namespace (this root owns none of it);
- the Secret **containers** and their values — deleting a container orphans every value that was
  seeded into it, so this root never destroys one implicitly. Remove them by hand once you are sure
  nothing reads them: `gcloud secrets delete <id> --project "$PROJECT"`;
- the PersistentVolumes behind the stores. `fleet-retained` has `reclaimPolicy: Retain`, so a destroy
  leaves the PVs and their GCE PDs: `kubectl get pv` shows them as Released, and the disk is deleted
  in Compute, not through Kubernetes. That is intentional — traces and metering history are the reason
  the plane exists — and it is also the reason §1 puts this root's destroy *before* the litellm root's
  (the StorageClass is its dependency).

For the cheaper operation — the pool's compute, with the plane intended to come back — use
`.github/workflows/observability-nodepools.yml`, which runs
`../observability-cleanup.sh` and `../observability-recreate.sh`. Two things about it follow from the
list above. There is no logical dump behind these volumes (the Retain PVs this section describes are the
*only* copy of a TSDB, a block store and a chunk store), so the cleanup has no backup-skipping flag and opens by
proving every bound PV is Retain in **both** namespaces. And the reserved address is in this section's
"kept" list even though `front.tf` creates it: `terraform destroy` removes it, but a pool teardown does
not, and `--release-ip` is the flag that makes it do so — after which
`TELEMETRY_OTLP_METRICS_ENDPOINT` holds a dead IP until you re-read
`terraform output otel_otlp_front_metrics_endpoint` (§5's pairing again). Nothing here parks the pool
on a schedule: `substrate-cluster-power.yml` must never name it, which
`observability-infra.test.js` asserts, because a parked pool under a zonal PD is a corrupted TSDB
rather than a paused workload.

## 9. Adding a dashboard or a rule

Both are file edits plus one name:

1. Add `dashboards/<uid>.json` (or a group in `alerts/*.yaml`), keeping the `uid` equal to the file's
   base name — `dashboards.tf` refuses a mismatch.
2. Add the map entry in `local.dashboard_specs` (with its `enabled` gate) or the file to
   `local.alert_rule_files`.
3. Use `@@NAMESPACE@@` for anything namespace-scoped, and nothing else: an unsubstituted token is
   refused at plan by the precondition in the file that loads it, which is the point.
4. Every metric name you reference must already be measured — the rule in `alerts/fleet-agentic.yaml`'s
   header, and the reason there is no `fleet_*` rule anywhere in this root.

## 10. The CI path: `observability_reconcile` in `.github/workflows/deploy.yml`

The same sequence, with the same two-phase shape, in one job that is cloned from
`litellm_reconcile` and differs in three ways recorded in its own header (no image mirror, no chart
staging, and the Secret mirror *before* the apply rather than after). It runs on a change under
`deploy/gcp/terraform-observability/**`, or on a dispatch with `observability_reconcile` — and, unlike
the other three stacks, **`deploy_all` does not imply it**: every flag in this root is false by
default, so a forced run that did not name them would plan the plane's deletion rather than its
update. The destroy-block step says so in its own message, because the plan looks like a teardown
either way.

Repository variables it reads, all optional — an unset one is not passed, so the module default stays
authoritative:

| Variable | Reaches | Notes |
|---|---|---|
| `OBSERVABILITY_STACK_ENABLED` | `var.stack_enabled` | the master gate; also which steps run at all |
| `OBSERVABILITY_AGENTEVALS_ENABLED` | `var.agentevals_enabled` | |
| `OBSERVABILITY_CLOUD_TRACE_ENABLED` | `var.cloud_trace_enabled` | module default is `true` |
| `TELEMETRY_FRONT_ENABLED` | `var.telemetry_front_enabled` | §5's pairing, first half |
| `TELEMETRY_VPC_EGRESS_ENABLED` | `var.telemetry_vpc_egress_enabled` | §5's pairing, and the same name in `../terraform` |
| `OBSERVABILITY_VPC_NETWORK` / `OBSERVABILITY_VPC_SUBNET` | `var.vpc_network` / `var.vpc_subnet` | must equal `../terraform`'s pair |
| `OBSERVABILITY_CLOUD_RUN_EGRESS_CIDR` | `var.cloud_run_egress_cidr` | the subnet's PRIMARY range, §5 |
| `OBSERVABILITY_NAMESPACE` / `OBSERVABILITY_AGENTEVALS_NAMESPACE` | `var.namespace` / `var.agentevals_namespace` | defaults `telemetry` / `agentevals` |
| `OBSERVABILITY_GRAFANA_SECRET_NAME` / `OBSERVABILITY_AGENTEVALS_SECRET_NAME` | the k8s Secret the mirror step writes | must equal `var.grafana_admin_secret_name` / `var.agentevals_judge_secret_name` |
| `OBSERVABILITY_LANGFUSE_ENABLED` | `var.langfuse_enabled` | §11; also which steps of that section run |
| `OBSERVABILITY_LANGFUSE_NAMESPACE` / `OBSERVABILITY_LANGFUSE_SECRET_NAME` | `var.langfuse_namespace` / `var.langfuse_stores_secret_name` | defaults `langfuse` / `langfuse-stores`, and the Secret name must equal what `values/langfuse/base.yaml` references |
| `OBSERVABILITY_LANGFUSE_CONSOLE_URL` | `var.langfuse_console_url` | only when an operator fronted the console; unset keeps the port-forward shape (§11) |
| `OBSERVABILITY_LANGFUSE_ADMIN_EMAIL` | `var.langfuse_admin_email` | required with the flag on: it is `LANGFUSE_INIT_USER_EMAIL`, the only account headless provisioning creates, and `langfuse.tf` refuses a plan without it (§11) |

The job above is the only CI writer of the *plane*. The pool itself has a second, manual runbook —
`.github/workflows/observability-nodepools.yml`, the telemetry twin of
`substrate-nodepools.yml`/`flexprice-nodepools.yml`/`litellm-nodepools.yml`, which dispatches
`../observability-cleanup.sh` and `../observability-recreate.sh` (§8). It is `workflow_dispatch`-only
with `dry_run: true` by default, it serialises on **this** job's concurrency group
(`observability-reconcile`) rather than the cluster-power one, and it passes no repository variable: its
`OBS_NS`/`AV_NS`/`POOL`/`TAG`/`KPS` are literals pinned against `variables.tf` and `main.tf` by
`observability-infra.test.js`, so a rename here or there fails a check instead of aiming a teardown at a
namespace the module never created. Nothing in it runs `terraform`: it moves compute under the stores and
leaves §8's kept list exactly as a destroy would.

**This fleet's current state (2026-12-08).** `OBSERVABILITY_STACK_ENABLED=true` is set, so the master
gate is open and the next `observability_reconcile` run creates the pool, the two namespaces, the
Secret containers and the five releases. Every other row above stays unset on purpose: the front, the
Direct VPC egress pair, the VPC network/subnet/CIDR triple and the judge remain dark, so
`telemetry_front_enabled`, `telemetry_vpc_egress_enabled`, `agentevals_enabled` keep their module
defaults and §5's pairing is still ahead of this fleet. Two consequences of opening the gate:

- The module default is **still** `stack_enabled = false`. Enablement lives in this table, not in
  `variables.tf`, because a default of `true` would make every deployment of this repository pay for
  an always-on tainted pool, and because the destroy-block step's advice ("check the variable first")
  is only correct while an unset variable means the plane is absent rather than the plane intended.
- The first run after the gate opens is expected to fail at *Mirror the Secret Manager values into the
  cluster*, not at the apply: this root creates the containers, and nothing has seeded the Grafana
  pair yet. §2 is the seeding step; run it once, then re-dispatch.
- Alerting stays dark even with the gate open. `var.alertmanager_receiver_url` is not one of the rows
  above — the job never forwards it — so the routes terminate in the named `blackhole` receiver until
  an operator applies this root with that `-var` (or adds the forwarding, which is a change to the job
  and to the table above, not a value to paste once).
- What the first enabled runs actually showed (2026-12-08/09): the gate opened, the pool, the two
  namespaces and the six Secret containers came up, and the run then stopped exactly where the bullet
  above predicted — the Grafana mirror, fixed by §2's seeding. The next blocker was the pool: it came
  up `RUNNING` with **zero** nodes while `substrate-cluster-power.yml` never named it and quota was
  free, because this cluster runs with the autoscaler off and the pool had been sized through
  `autoscaling`. §4's check is now the job's pool step, and `node_pool.tf` sizes the pool statically
  unless `var.node_autoscaling_enabled` says otherwise.

Chart and image pins are **not** variables here: they are the module defaults, and
`deploy/gcp/observability-infra.test.js` asserts each pin against what fleet-local installs. A bump is
a commit, reviewed with the parity test, not a repository variable that leaves cloud and kind running
different charts.

The job never mints a credential and never prints one. On a greenfield run the mirror step is the
first thing to fail — this root creates the containers, so the values must be seeded after the
targeted apply that creates them (§2) — and its message names the seeding path rather than
generating a password the operator will never see.

What the job deliberately does **not** do: set `../terraform`'s `telemetry_otlp_metrics_endpoint` for
you. The two roots apply in parallel in this workflow, so the front address crosses between them as a
repository variable that §5 tells you to read off `terraform output -raw otel_otlp_front_metrics_endpoint`
— not as a job-to-job hand-off that would serialize the whole fleet deploy behind a Helm wait.

## 11. Langfuse, if you self-host it

`var.langfuse_enabled = false` is the module default. The code cannot know whether a given fleet turns
it on: that is repository variable `OBSERVABILITY_LANGFUSE_ENABLED`, and `terraform.tfvars` is not
committed here (the variable table in §10 is what a deployed stack is assembled from). Turning the flag
on puts a second Langfuse on
the platform — in-cluster, on the same pool as the rest of the plane, in its own namespace — and it is
worth being explicit about which consumer that serves, because it does not serve all of them. The
README's "two conveyances, one vocabulary" applies here: the OTLP sink and the Analytics reads are two
clients of one base URL, and `CLAUDE.md` adds that a self-hosted install changes which host both dial,
not how they dial it.

**Order, because the install reuses stores it does not own.** `../terraform-litellm` and
`../terraform-flexprice` must be applied first: `shared-stores/fleet-postgres` and
`flexprice/flexprice-{clickhouse,redis}` are the three databases this release dials, and the mirrored
password containers (`fleet-postgres-password`, `flexprice-clickhouse-password`) are theirs. Langfuse
creates its own schema inside them on first boot (Prisma migrations plus `autoMigrate`), so an
unreachable host is not a slow install — it is `helm_release.langfuse` spending its 15-minute atomic
window and rolling back, leaving a bucket and a GSA behind.

**Three prerequisites before the flag does anything.** One is automated and two are not:

1. the four containers this root owns (`langfuse-salt`, `langfuse-encryption-key`,
   `langfuse-nextauth-secret`, `langfuse-admin-password`) arrive empty, because Terraform declares
   names and never a value. The reconcile job mints them for you — the `Mint the install-time Langfuse
   credentials` step runs between the container pass and the mirror, **absent-only**: a container that
   already has a version is kept, because Langfuse encrypts stored payloads with the salt and the
   encryption key on first boot and a re-mint would make that data unreadable while every probe still
   passed. These four are the plane's only mintable credentials precisely because nothing outside this
   cluster ever presents them; every other key in the fleet is issued elsewhere and stays a mirror.
   Read the admin password back for the first login with
   `gcloud secrets versions access latest --secret=langfuse-admin-password --project <project>`.
   Applying by hand, mint the same shapes `fleet-local/scripts/20-langfuse.sh:17-20` uses and seed them
   the way §2 seeds the Grafana pair (`openssl rand -base64 32` / `-hex 32` / `-base64 32` / `-base64 24`).
2. the four mirrors must have an enabled version in the *other* root's container:
   `fleet-postgres-password`, `flexprice-clickhouse-password`, and both halves of the project pair
   (`langfuse-public-key`, `langfuse-secret-key`). The mirror step fails naming the container, which is
   the honest outcome: Terraform cannot see this gap because a container it only names may simply be
   empty.

The third is an input the plan *does* refuse: `var.langfuse_admin_email` (repo variable
`OBSERVABILITY_LANGFUSE_ADMIN_EMAIL`). It is `LANGFUSE_INIT_USER_EMAIL`, the only account the headless
provisioning creates, and its default is empty, so `langfuse_enabled = true` without it is a plan that
dies on the precondition rather than an install with a login nobody can use. Pair it with the password
already seeded in `langfuse-admin-password` and the console is reachable through §11's port-forward.

**Plan expectations.** With `langfuse_enabled = true` you should see: one bucket
(`<project_id>-langfuse`, `force_destroy = false`), one GSA plus its Workload Identity binding and
`roles/storage.objectUser` on that bucket, one namespace, two `kubectl_manifest` db-init Jobs
(`langfuse-db-init-pg-<hash>`, `langfuse-db-init-ch-<hash>`), and one `helm_release.langfuse`. Nothing else
creates a database. `terraform plan` also refuses the shapes it can be talked into otherwise —
a `langfuse_stores_secret_name` that is empty, a ClickHouse/Postgres host that is not set,
`langfuse_redis_database = 0` (flexprice's own namespace on a shared server), an admin email that is
empty, and an app image or db-init client off the v3 / ClickHouse 24.9 line the shared server is.

**Apply and verify.** The CI job targets `kubernetes_namespace_v1.langfuse` in its first pass for the
same reason it targets the other two namespaces, then mirrors the eight keys and waits on the release.
By hand:

```bash
terraform apply -var="project_id=<project>" -var="stack_enabled=true" -var="langfuse_enabled=true"
kubectl -n langfuse get jobs                    # both Complete before the pods get far
kubectl -n langfuse rollout status deploy/langfuse-web
kubectl -n langfuse port-forward svc/langfuse-web 3000:3000
curl -s localhost:13000/api/public/health       # or the release's own probe, as §6 does
```

`/api/public/health` answers `OK` from the web pod only, and it will answer it while the OTLP ingest
path is still broken — a public key that does not match the mirrored secret half produces refused
ingestions, not an unhealthy pod. Read the collector's `langfuse` exporter errors for that, and the
worker's logs for the migration that did not finish.

**The console has no front, by design; the API may have an internal one.** `langfuse-cloud.test.js` still
refuses an `Ingress`, `Gateway`, `HTTPRoute` or `Certificate` naming langfuse anywhere in `deploy/gcp`,
and still refuses a `google_compute_global_address` or a `target_tcp_proxy` for it. What it no longer
refuses is a **regional INTERNAL** address, because that one is not a path from a browser to the console:
it is the only way a Cloud Run service can reach the API at all. The console remains a
`kubectl port-forward`, exactly as the local install does.

`var.langfuse_front_enabled` (with `var.langfuse_ilb_ip` to adopt an existing address) adds the second
front in `front.tf`: `observability-langfuse-ilb` + `svc/langfuse-web-ilb` in the langfuse namespace +
`fleet-observability-langfuse-from-services`, on the same `cloud_run_egress_cidr` and the same pool tag
as §5's collector front. It needs both other flags — `stack_enabled` and `langfuse_enabled` — and it is
not implied by either, because installing a trace store is not a request to publish it to the VPC.

Decide per consumer, and do not mix the two addresses in one apply:

| Consumer | Where it runs | What it sets | Why |
|---|---|---|---|
| fleet BFF (`../terraform-fleet`) | in-cluster Deployment | `LANGFUSE_HOST` = `langfuse_public_base_url` | it resolves the Service DNS itself; a front would be a longer path to the same pod |
| LiteLLM (`../terraform-litellm`) | in-cluster Deployment | `var.langfuse_host` = `langfuse_public_base_url` | the same decision as above, one value; §5 of the parity doc calls the pair one decision |
| orchestrator, billing (`../terraform`) | Cloud Run | `var.langfuse_base_url` = `langfuse_front_base_url` | a Cloud Run container cannot resolve a cluster Service name, and `langfuse_logger` swallows the failure |

```bash
# after applying with langfuse_front_enabled = true, in this order:
terraform output -raw langfuse_front_ip          # what Terraform asked for
BOUND="$(kubectl -n langfuse get svc langfuse-web-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}')"
test "$BOUND" = "$(terraform output -raw langfuse_front_ip)" && echo "front bound" # §5's rule, read back
# from a Cloud Run container in the VPC (a pod in the cluster proves nothing about the firewall):
kubectl -n kagent run front-probe --rm -it --restart=Never --image=busybox:1.36 -- \
  sh -c "nc -vz $BOUND 3000; wget -qO- http://$BOUND:3000/api/public/health"
```

`/api/public/health` answering through the front is the pass: the address bound, the firewall admitted,
and the Service selected web pods rather than nothing. A connection that hangs instead of refusing is the
address binding with no healthy backend — the shape a wrong pod selector produces, and why the selector
is pinned by test to the labels on a live install.

- with the hosted project still receiving some traffic, traces split across two stores. Nothing merges
  them: pick the consumers you repoint deliberately, and say which in the commit.
- the front is not paired with a NetworkPolicy, unlike §5's collector front. Nothing in the `langfuse`
  namespace denies traffic today, and langfuse-web's in-cluster dialers are not all objects this root
  owns, so a partial policy would be the only thing restricting traffic that is currently unrestricted —
  an outage that appears the day `../terraform-substrate-gke` enables `network_policy_config`. The
  firewall (source range + pool tag) and the port's own Basic auth are the boundary. Recorded as a gap
  in `docs/OBSERVABILITY_LOCAL_TO_GKE.md` §6.

**This fleet's current state (2026-12-24).** `langfuse_enabled` is on: `helm -n langfuse list` shows
release `langfuse`, chart 2.2.0, image `langfuse:3.224.1` — the pair §11 pins. `kubectl -n langfuse get
pods` shows both web and worker **Pending** with `no nodes available to schedule pods`, because the
observability pool is parked at zero and the pods select it by `nodeSelector` and tolerate its taint.
So there is nothing to front yet, and the reachability work above is a sequence with a prerequisite:
bring the pool up (§4), confirm the pods schedule, then turn on the front. Note that `helm list`'s
APP VERSION column reads the chart's own `appVersion` (4.x for chart 2.2.0), not the image: the running
image is the `langfuse_image_tag` above, and reading 4.x as "v4 is deployed against ClickHouse 24.9" is
a five-minute detour that the `kubectl get pod -o jsonpath` line settles.


**Teardown.** `../observability-cleanup.sh` treats the third namespace like the other two and writes
`langfuse.json` into the manifest: the bucket's live name and size, whether the mirrored keys were
readable, which Service the store hosts currently resolve to, and the two Job names. The bucket is
**never** deleted by that script and never by Terraform either — `force_destroy = false` means a destroy
with objects in it errors rather than quietly erasing a year of trace payloads, which is the point: the
data is prompt/response content from every tenant. §8's kept list therefore includes a bucket, and
`recreate` checks the eight keys came back.
