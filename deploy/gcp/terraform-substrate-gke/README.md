# Substrate GKE — Terraform

Infrastructure-as-code for the GKE cluster that runs the [Agent
Substrate](https://github.com/agent-substrate/substrate) control plane, its
worker pools, and the in-cluster fronts that publish them. This is the platform
half of the substrate pattern; the application half (Cloud Run services, the
egress sidecar, the per-tenant stack) lives in `../terraform/` and the two
stacks share no state and no variables.

OpenShell — the sandbox gateway this folder was originally a port of — is
retired. Nothing here installs it, and `substrate_enabled` is no longer an
optional second substrate: it is the only execution substrate, so `false` means
the cluster cannot run agents at all. See
[`../../../docs/SUBSTRATE_INTEGRATION.md`](../../../docs/SUBSTRATE_INTEGRATION.md)
for what the pattern is and what this module deliberately does *not* install.

## What it provisions

1. **Networking** — required APIs, `substrate-subnet` (pods `10.20.0.0/14`,
   services `10.24.0.0/20`), Cloud Router + NAT, and the
   `substrate-allow-http-https` firewall rule. Public addresses belong to the
   plane that serves them, so they are reserved in `substrate.tf` (and
   `agentgateway.tf`) rather than here.
2. **GKE** — zonal private cluster with Dataplane V2, Workload Identity,
   REGULAR release channel, Managed Prometheus + advanced datapath
   observability (see `../../../docs/GCP_DEPLOY.md` for what reads those
   series), and
   two node pools:
   - `substrate-node-pool` (e2-standard-2, autoscaling 2–8, UBUNTU_CONTAINERD)
     — tenant capacity, the part `stop` takes to zero first.
   - `substrate-system-node-pool` (e2-standard-2, autoscaling 1–3) — holds the
     platform add-ons, sized to the ~1 CPU / 2.3 GiB of requests they actually
     need. The power workflow drains and parks it last.
3. **In-cluster platform** — Envoy Gateway + GatewayClass, cert-manager + the
   Let's Encrypt issuers, tenant namespaces with deny-all + DNS
   NetworkPolicies, quotas, limit ranges and RBAC. Every singleton is pinned to
   the system pool with
   `nodeSelector: cloud.google.com/gke-nodepool: substrate-system-node-pool` —
   a label GKE writes on every node, so the pinning cannot silently no-op.
4. **CI permissions** — `ci_rbac.tf` binds the power workflow's identity to a
   ClusterRole that can cordon, drain and delete pods, for operators who grant
   a pool-scoped IAM role instead of `roles/container.admin`. Set
   `power_ci_sa_email` to that identity or the binding is skipped.
5. **Agent Substrate (`substrate.tf`)** — a dedicated `substrate-worker-pool`
   (tainted `ate.dev/sandboxClass=gvisor`, the key the atelet DaemonSet tolerates
   and the WorkerPool's pods get toleration for automatically; gVisor runs on the
   stock UBUNTU_CONTAINERD image), the `substrate-credentials` and
   `substrate-snapshots` namespaces, a PD `StorageClass` + `VolumeSnapshotClass`
   for atelet suspend/resume snapshots, a scoped Role/RoleBinding letting the
   atenet-egress service account read Secrets **only** in
   `substrate-credentials`, and (when `substrate_ingress_hostname` is set) an
   Envoy Gateway + HTTPRoute fronting the
   atenet-router actor data plane, plus a cert-manager Certificate on the public
   branch only. That front is an **internal** L4 load balancer
   by default (`substrate_front_internal`): a reserved VIP from the front carve and
   no Certificate. Resolution and the TLS Secret are the operator's — this root
   creates no Cloud DNS record and no DNS-01 issuer, so
   `substrate_front_dns_tls_ready` asserts both are in place before the external
   front is destroyed. See `docs/SUBSTRATE_INTERNAL_FRONT.md`.
   The `ate-system` control plane
   itself (`ateapi`, `atelet`, `atecontroller`, `ate-idp-server`, `atenet-*`, CRDs)
   is installed by the upstream substrate installer, **not** here.
6. **agentgateway (`agentgateway.tf`)** — the in-cluster L7 front for LLM
   traffic and the `/a2a` seam: two pinned OCI charts, its own static address
   and Certificate when published, a per-Gateway `AgentgatewayParameters`
   (system-pool pinned, JSON logs), one whole `AgentgatewayPolicy` (Strict
   virtual-key auth + model allowlist + the `user_id` metric), and LiteLLM
   reached as a custom provider with `providerOverride: litellm`. Off by
   default, and it renders **names and hashes only** — the environment-init
   job's `gw.virtualkey` step is the only writer of live material. See that
   file's header for why it sits *behind* the existing `litellm` mode instead
   of beside it, and `docs/LLM_GATEWAY.md` for the two halves that must both
   be asked for.
7. **Workflow publishing RBAC (`kagent_rbac.tf`)** — when `kagent_enabled`, one
   namespaced Role + RoleBinding per atespace in the grant set: the namespaces this
   root creates from `tenant_bindings`, **plus** the names in
   `kagent_publisher_namespaces`. The second list is not redundancy. Most tenants
   are not in `tenant_bindings` at all — their atespace is settled at first login by
   the provisioner over ateapi, and this root will not import a namespace it did not
   create (adopting live tenant namespaces is how one repo-variable typo turns into a
   plan that destroys a namespace serving traffic). So the grant follows the *name*,
   ownership stays where it is, and CI feeds the list from the values of
   `SUBSTRATE_ATESPACE_BY_ORG` — the same table the gateway resolves spaces from.
   It grants the control plane
   `get/list/watch/create/update/patch/delete` on the `api.kagent.dev` collections
   `POST /api/workflows/:id/materialize` applies (Agents, Harnesses, ModelConfigs,
   …) plus the prompt ConfigMaps, bound to the Workload Identity Federation **User**
   the cluster already federates as. Off by default: the grant is useless without the
   `KAGENT_*` env half, which the Cloud Run root renders
   (`deploy/gcp/terraform/kagent.tf`), and a publish against an ungranted namespace
   fails at run time as a `403` rather than at plan time. A project is a **name
   prefix inside** the tenant's namespace — this root creates no `Namespace` per
   project. Enable both halves with repo variables (`KAGENT_ENABLED`,
   `KAGENT_PUBLISHER_USER`, `KAGENT_*`), not a hand apply here: this module is
   reconciled with no `-target`, so Roles created out-of-band are deleted by the next
   merge and the run's destroy gate fails the deploy.
   `docs/GCP_DEPLOY.md` and `deploy/gcp/kagent-tenant-rbac.test.js` hold the
   reasoning and the contract.

## The shared tenant (`shared_tenancy_enabled`)

Every organisation created **without** a dedicated worker pool runs in one namespace
(`tenant-common`) on one `WorkerPool` (`pool-common`, `sa-common`). fleet-local provisions those
objects in `scripts/setup/s07b-shared-tenant.sh`; on GKE there is no setup step a browser can run,
so `shared_tenant.tf` owns them — off by default, and `shared_tenant_worker_image` has no default
because the pool must run the image the cluster actually runs (read it off a live pool:
`kubectl -n <tenant-ns> get workerpool -o jsonpath='{.items[0].spec.workerImage}'`).

The control plane **reads** this tenant and never writes it: the first org to tear down must not
take the pool its neighbours are running on, so the namespace, pool and ServiceAccount carry
`ai-fleet.internal/owner = deploy/gcp/terraform-substrate-gke` and the pool carries
`helm.sh/resource-policy = keep`. Two things are deliberately absent:

* **The credential-provider's read gate.** `ate-setup` writes
  `ate-system/k8s-credential-provider-namespace-policy` and a re-install resets it to
  `policies: []`, so declaring it here would either collide on the field manager or silently wipe
  fleet's grants. The control plane appends its own entries through it instead — which is what
  `SUBSTRATE_POLICY_BACKEND=configmap` selects in `terraform-fleet`.
* **A per-tenant isolation claim.** A shared-mode org is a **capacity** decision, not a security
  boundary: the publisher Role is namespace-wide, so it spans every org in it, and the
  credential-provider's Secret names are fixed (`ghcr-pull-and-clone`, `openrouter-api-key`,
  `image-registry-creds`) — two orgs syncing secrets into one namespace overwrite each other's
  credential. Dedicated pools are the isolated path.

`deploy/gcp/shared-tenant-infra.test.js` pins the names against `names.ts`, s07b, the kind
manifests and the BFF configmap, and that the publisher Role covers the shared namespace without
an extra CI argument.

## Usage

```bash
cp terraform.tfvars.example terraform.tfvars   # edit project_id + cert_email
terraform init -backend-config="bucket=<STATE_BUCKET>" -backend-config="prefix=substrate/gke"
terraform plan && terraform apply
```

Read [`APPLY.md`](./APPLY.md) before the first apply on a real project — it
covers the throwaway-project rehearsal and what a non-empty *second* plan means.

## Start / stop

`.github/workflows/substrate-cluster-power.yml` owns every node pool's node
count. `stop` walks the pools in order — tenant, then substrate (when configured),
then system — and for each one forces `--min-nodes=0 --max-nodes=0` *before*
cordoning and draining its nodes, then waits until no Ready node is left in that
pool. Once all pools are empty it parks the bounds at `min 0 / max 8` (tenant),
`min 0 / max 6` (substrate) and `min 0 / max 3` (system) so the next `start`, or
an incoming actor, can raise them. `start` does the reverse order — system pool
first so the add-ons have somewhere to land — and waits for the running minimum
in each pool before declaring the cluster up. The control plane and the static
IPs survive both states; the Envoy gateways and cert-manager do not, because
they run on the system pool. **While the cluster is stopped no public hostname
serves anything and no TLS renewal is attempted** — that node spend is in scope
too now.

Setting `--min-nodes=0` alone used to be the whole stop, and it did nothing: the
autoscaler refuses to evict a bare Pod and treats the platform add-ons on the
same node as unmovable, so the pool sat at 4 nodes while the run reported
success against the `minNodeCount` it had just written. Two consequences to keep
in mind:

- **The add-ons must be off the tenant pool before the tenant pool drains.** The
  workflow's placement preflight refuses to drain while any pinned pod still runs
  on a non-system node, because evicting Envoy Gateway or cert-manager from a
  tenant node makes the autoscaler buy that node back. Converge this module first
  (`gh workflow run deploy.yml -f gke_reconcile=true`) before the first `stop`.
  The add-ons' own PodDisruptionBudgets cannot block the last drain: every pool is
  already at `max 0`, so there is nowhere to evict them to, and the workflow falls
  back to `kubectl drain --disable-eviction`.
- **Autoscaling stays enabled, parked at `min 0 / max N`.** Never
  `--no-enable-autoscaling --num-nodes=0`: deploy.yml's `gke_reconcile` job
  reads every pool's live bounds and feeds them to Terraform, and a pool with
  autoscaling off reports none (this pool's `initialNodeCount` is null), so it
  would plan the pool down to `max_nodes=1` — or, for the system pool, back up to
  `system_min_nodes = 1` and silently wake a node on a stopped cluster.

Manual run, and the opt-in nightly schedule:

```bash
gh workflow run substrate-cluster-power.yml -f action=stop
gh variable set SUBSTRATE_CLUSTER_AUTOSTOP --body true    # enables the IST schedule
```

Both workflows authenticate as `GCP_DEPLOYER_SA` (`gh-deployer`), which
`deploy/gcp/bootstrap.sh` grants `roles/container.admin`,
`roles/compute.viewer` and the project's `substrateStaticIpAdmin` custom role
(`compute.addresses.create`, `compute.addresses.createInternal` and `setLabels`
among others — viewer can read the
static IPs the module owns but cannot create one, and a missing grant 403s the
substrate apply mid-resource, because the address is labelled in a second call
once it exists. `createInternal` is its own permission and `create` does not imply
it: the first internal-front cutover released `substrate_ip` and then 403'd on
`substrate_ip_internal`, leaving the front with no reserved address until the role
was re-applied). `container.admin` is what maps the identity to Kubernetes
`cluster-admin`, so drain works without
`ci_rbac.tf`. Set `power_ci_sa_email`
to that address if you prefer the explicit ClusterRole binding — it must match
the `GCP_DEPLOYER_SA` secret byte for byte, because the auth webhook presents
that email as the Kubernetes user name.

## Reconcile / resize in CI
The `gke_reconcile` job in `.github/workflows/deploy.yml` is continuous
deployment for this module: every push to main that touches
`deploy/gcp/terraform-substrate-gke/**` plans and then applies, same posture as
the Cloud Run stack it runs beside (own state prefix, no images). The one hard
brake is destructive — a plan containing any delete refuses to apply unless the
run is re-dispatched with `gke_allow_destroy=true`, so a merge can converge a
cluster but cannot take one apart.

```bash
gh workflow run deploy.yml -f gke_reconcile=true -f gke_plan_only=true  # inspect, do not converge
gh workflow run deploy.yml -f gke_reconcile=true                        # converge now
```

Resizing the nodes is just changing `machine_type` here (or
`-var=machine_type=...`) and letting that job apply it. Two things the job
handles for you, and that any manual apply must too:

- **Live autoscaling bounds.** It reads each pool's current min/max and passes
  them back, so a reconcile does not silently start a parked cluster (the power
  workflow parks min at 0; the module default is 2).
- **Refresh.** It plans the whole module with `-refresh=true`, so a change made
  outside Terraform shows up as drift instead of quietly staying applied. That
  works because `gh-deployer` holds `roles/container.admin`, which GKE maps to
  Kubernetes `cluster-admin` (so the helm releases and manifests in this state
  are readable), and `roles/compute.viewer`, which `bootstrap.sh` grants —
  without the latter a refresh 403s on the subnet, router, NAT, address and
  firewall objects, and an applied node-pool change 403s while it polls the
  instance group manager. Nothing is `-target`ed: an enumerated target list
  stops covering the stack the moment the module grows a resource.

## Observability: this root forwards nothing

The telemetry plane lives in [`../terraform-observability`](../terraform-observability/README.md),
and the OTLP contract between the two is **not** wired here. This root declares no `otel_*` variable
and installs no `helm_release` for the substrate or the kagent controller (only `envoy_gateway`,
`cert_manager`, and the two `agentgateway` releases); like the `ate-system` namespace, it claims the
surroundings and leaves the workload contents to the installer. A Terraform owner for those releases
would fight `helm upgrade` on every reconcile, which is the split that file's §3 records.

**Read that limit precisely, because one half of it has since moved.** It is about the **substrate**
control plane, and it holds: `ate-system`'s workload is installed by `ate-setup` static manifests, so
this root deliberately stays out of it. The kagent controller is no longer in that set — since
[`../terraform-kagent`](../terraform-kagent/README.md) it has its own root, and the sentence above no
longer explains that install. It does not fight anything there, for the reason that root's
`versions.tf` records: **no Helm release for kagent exists in this root's state**, so nothing
concurrently owns the objects, and the plane is a chart (`kagent` + `kagent-crds`) rather than a
manifest set the substrate installer re-applies. `docs/KAGENT_LOCAL_TO_GKE.md` §2 is the answer to
this paragraph, and what stays true is the rule behind it: a root only owns the releases it installs.

So the settings that decide whether a span from an actor reaches the collector are applied by whoever
runs that install. Three of them, spelled the way this repository already spells them:

| Setting | Where it is read | What the plane needs |
|---|---|---|
| the agent's OTLP endpoint (`OTEL_EXPORTER_OTLP_ENDPOINT`, with `OTEL_PROPAGATORS` and `OTEL_RESOURCE_ATTRIBUTES`) | the kagent tenant values' agent `env` — the local oracle is `fleet-local/deploy/charts/kagent-tenant/ci/values-fleet.yaml:91-96` | the in-cluster address: `terraform -chdir=../terraform-observability output -raw otel_collector_otlp_http_base_url` (4318, OTLP/HTTP, no credential — the collector takes none, so a rewrite on its `Authorization` would be a 400) |
| the egress grant naming that endpoint (`egress: [… otel]`, destination `origin: http://<collector FQDN>:4318`) | the same values file, `:190-224` and `:281-283` | the FQDN, because an Actor's resolver appends no search domain. On GKE the actor egress gateway enforces this list, so a missing entry reads as "the agent never exported" rather than as a refusal |
| span content capture (`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`) | `deploy/kagent/ecc-plugin/ecc-agent.yaml:140` | off by default: span content is model output, and the plane's stores sit on a pool whose disk is retained |

There is deliberately **no sampling knob in either root**. The blog's stack sets a
`traces.samplingRatio` on the substrate install; nothing in this repository does, and the plane's
collector pipeline has no probabilistic or tail-sampling processor
(`../terraform-observability/values/otel-collector/base.yaml`). What that means operationally: a
deployment exports everything it points at the collector, and volume is controlled at the producer,
not the plane — which is the honest shape until someone measures the ingest cost.

What this root *does* provide the plane is the cluster and its `workload_identity_config`
(`gke.tf:38`), which is how the collector's own GSA assumes identity for Cloud Trace export
(`../terraform-observability/iam.tf`). The scrape contract — which Pods Prometheus may read — is
`../terraform-observability/values/kps/monitors.yaml`, and the reason no `nodes/proxy` grant exists
anywhere is [`docs/SUBSTRATE_METRICS.md`](../../../docs/SUBSTRATE_METRICS.md).

## Known hardening TODOs

- `master_authorized_networks_cidr` is `0.0.0.0/0`. Restrict to operator/CI
  egress ranges.
- Node pools run on the default compute service account; switch to a dedicated
  SA with least-privilege (`logging.logWriter`, `metrics.writer`,
  `monitoring.viewer`, `monitoring.agent`) plus Workload Identity bindings.
