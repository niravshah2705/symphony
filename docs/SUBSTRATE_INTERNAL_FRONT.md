# The Substrate ingress front: public IP → fixed internal IP

**Status: implemented, not yet applied.** The Terraform, CI wiring and contract tests are on the
branch; nothing has been mutated: no address has been reserved, no Cloud Run service was edited.
The analysis below was written 2026-12-08 against `adlc-9e72f / substrate-multitenant /
asia-south1-a`, from the live cluster plus `main` at `1fdf7e22`, and it still stands except where
"As implemented" corrects it.

## As implemented

Five decisions moved between that record and the code. Each is stated with what it changes below.

| The doc assumed | What shipped | Why |
| --- | --- | --- |
| the credential is a **service-account key**; Workload Identity was ruled out because "this cluster has no Workload Identity" (§DNS-01, cost 2) | **neither** — there is no DNS-01 issuer, no challenge zone, and no solver identity. `dns01.tf` was written and then deleted, and the TLS Secret is the operator's | the operator took DNS configuration out of scope, and DNS-01 is made of DNS: cert-manager writes the challenge TXT into a Cloud DNS zone, so with no zone in this root there is no validation path for a front that has no reachable port 80 either. (The record's cost-2 premise was also wrong on its own terms — `gcloud container clusters describe substrate-multitenant --zone asia-south1-a --format="json(workloadIdentityConfig)"` returns `adlc-9e72f.svc.id.goog` with `--workload-metadata=GKE_METADATA` on every pool — so the automation was buildable; it is simply not owned here. §DNS-01 below is superseded whole, cost 1 and cost 2 alike.) |
| the front is issued automatically, so a cutover keeps TLS | the internal branch creates **no `Certificate`**, and the existing Secret survives the destroy | `substrate_certificate`'s count is `substrate_front_enabled && !substrate_front_internal_enabled`. The Secret cert-manager wrote today has no `ownerReferences` (checked 2026-12-09 against `ate-system`, where `Certificate/substrate-server-tls` is `Ready=True` and its leaf runs to 2027-02-07), so deleting the `Certificate` leaves the front serving that leaf until its own expiry instead of dropping it on the apply — which is a grace period, not a renewal path. |
| Step 1 → Step 3, **two applies**, internal built alongside public and proven first | **one cutover**: `substrate_front_internal` defaults **true**, so the next apply releases `substrate-ip` and creates `substrate-ip-internal` | the operator asked for the cutover rather than a rehearsal, and the two resources are mutually exclusive by count-gate, so the parallel-front state was never written. The *reason* for staging — no verification before the public IP goes — is instead carried by `substrate_front_dns_tls_ready`: the plan refuses the internal address until an operator asserts the name resolves to the VIP **and** `substrate-server-external-tls` exists. Step 0 below stays the recommended pre-flight; it is no longer enforced by the code. |
| Step 2 covers the gateway and the orchestrator | **three** callers join the VPC: orchestrator, provisioner, admin | provisioner is the workload that most needs `SUBSTRATE_URL` (its `substrate.atespace` step answers every action SKIPPED without it) and admin lists per-org actors. `substrate_vpc_egress_enabled` in the app root gates all three; the orchestrator gets a union local because it also pushes OTLP. |
| `substrate_control_plane_public` flips false as part of this | it **stays true** on this deployment (the repo variable), and the module default stays false | nothing in this repo can serve the control plane from inside the cluster instead: `Service api` is headless, serves TLS, has no `BackendTLSPolicy`, and Cloud Run cannot dial a ClusterIP. Flipping it would have removed the only working path. What *was* wrong and is fixed here is the coupling: the token-minting Role/RoleBinding were gated on that flag, so turning the route off deleted the grant underneath a Job that still ran. It is now gated on the front alone (`local.substrate_token_minter_enabled`). |

Two things the doc left open are now closed: the front host is **21**, which is the number the design
chose and keeps — the `16/17/19/20` its notes reserved for the hosted edge's fronts went with that
edge, but renumbering onto a now-free host would change an address the docs, the tfvars example and any
test client already name, on a resource whose address field is immutable — and no Cloud DNS
permission is needed at all: the root creates no zone,
so `bootstrap.sh` grants no `roles/dns.admin` and the deployer's address role stays
permission-scoped rather than name-scoped.

What the doc did not anticipate is the debt this moves onto the operator. Two artifacts that used to
be Terraform's are now hand-maintained, both stated by `substrate_front_dns_tls_ready`:

* the **DNS answer** that points `substrate_ingress_hostname` at the VIP for VPC clients, and
* the **TLS Secret** `substrate-server-external-tls` in `ate-system`, including its renewal.

Line citations in the rest of this doc point at `main` at `1fdf7e22`, before this change. Where it matters:
the two address resources are now `substrate.tf:341-388` (`substrate_ip` at 331, `substrate_ip_internal` at 341,
with the selection locals at 390-420), the EnvoyProxy is `substrate.tf:457-500` with `envoyService` at 478-483,
and the Gateway is rendered from `substrate_front_listeners` rather than the inline block at 390-437.

Everything below is the design record, kept as written. Where the two disagree, this section wins.

It answers a question that came up from the console:

```
envoy-gateway-system   envoy-ate-system-substrate-ingress-31acfb64   LoadBalancer
                       10.24.12.69   34.14.188.214   443:32749/TCP,80:30773/TCP   4h55m
```

Why is there an external IP here, and should it be one?

Neighbours: [`SUBSTRATE_INTEGRATION.md`](./SUBSTRATE_INTEGRATION.md) is the design and operator tables,
[`SUBSTRATE_STATUS.md`](./SUBSTRATE_STATUS.md) is the progress ledger (its pending 2 / cause 9 rows are the
statements this doc partly supersedes, below).

## The external IP is by design, not drift

Three objects produce it, all in `deploy/gcp/terraform-substrate-gke/`:

| Object | Where | What it decides |
| --- | --- | --- |
| `google_compute_address.substrate_ip` | `substrate.tf:309-317` | a reserved **regional EXTERNAL** address named `substrate-ip` (no `address_type`, which defaults to `EXTERNAL`) |
| `EnvoyProxy.substrate-proxy-config` | `substrate.tf:344-388` | `envoyService.type: LoadBalancer`, `externalTrafficPolicy: Local`, and **one** static-IP source per branch: the internal front is pinned by `networking.gke.io/load-balancer-ip-addresses` = the address **name** only, while the public rollback branch additionally renders `loadBalancerIP` = the address **value** |
| Gateway `substrate-ingress` in `ate-system` | `substrate.tf:390-437` | `parametersRef` → that EnvoyProxy; listeners 443 (TLS Terminate) and 80 |

Envoy Gateway then builds the data plane as a Deployment + Service named
`envoy-<gatewayNamespace>-<gatewayName>-<hash>`, which is why the Service appears in
`envoy-gateway-system` while the Gateway lives in `ate-system`. Verified live: the Service carries
`gateway.envoyproxy.io/owning-gateway-name=substrate-ingress`, and the Gateway reports
`PROGRAMMED=True / ADDRESS=34.14.188.214`.

The name `substrate-ip` and the address are load-bearing in one specific way that has already bitten this
repo: the annotation takes the address **name** while the deprecated `loadBalancerIP` field takes the
**value**, because GKE feeds that annotation string into the forwarding rule's `address` field, which
validates against an address-name regex. An IP literal there produces a green apply, no forwarding rule,
`EXTERNAL-IP <pending>`, and a Gateway that says `AddressNotAssigned` while DNS, the certificate and every
pod read healthy. That whole failure mode is pinned by
`deploy/gcp/substrate-ingress-config.test.js` (the header and the two `FRONTS` assertions), and any edit here must keep both halves of that test
green.

Setting **both** fields is its own failure mode, and the cutover paid for it: GKE logs `MixedStaticIP`
on a Service that carries the address twice, then spent ~9 minutes in `DeletingLoadBalancer` →
`UnexpectedlyRemovedFinalizer gke.networking.io/l4-ilb-v2` → `SyncLoadBalancerFailed 409
OPERATION_CANCELED_BY_USER` before the internal VIP bound, with the Gateway at `AddressNotAssigned`
throughout. So the internal front — the default — renders the annotation only, and the value field lives
on the public rollback branch, reached through `local.substrate_front_service_ip_field`. A third
assertion in that test file fails if the heredoc ever spells `loadBalancerIP` directly again.

## Who dials it — and who does not

This is the finding that justifies the change, so it is stated with its limits.

**The actor data plane** (`substrateIngressUrl`) has exactly one call site:
`dispatchActorPrompt` at `packages/shared-core/src/agent/substrate-runner.js:159`, whose single
`fetch` `POST {url}/internal/plan/run` is at `:188` with the `ate-target-actor` header and an actor JWT,
response body read whole via `res.text()`. It is **not** websocket or SSE; no streaming upgrade exists
against this URL. Browser-facing SSE terminates at the orchestrator/gateway.

**The ateapi control plane** (`substrateUrl`) is the unary gRPC-over-HTTP/2 surface in
`packages/shared-core/src/agent/substrate.js:278` (`grpcCall`; `POST /substrate.ateapi.v1.Control/<Method>`
for ListActors, actor/template/atespace lifecycle, `MintActorJwt`, egress policy).

Resolution order for both values is the same three steps (`substrate.js:74-102`): an explicit argument →
the org settings row → `CONFIG.SUBSTRATE.url` / `.ingressUrl`, i.e. `SUBSTRATE_URL` /
`SUBSTRATE_INGRESS_URL` (`packages/shared-core/src/config.js:470-471`), seeded by
`deploy/gcp/terraform/substrate.tf:59,67` to the orchestrator (`pipeline.tf:26`), the provisioner
(`provisioner.tf:258`, consumed at `services/provisioner/src/handler.js:66`) and admin
(`admin_service.tf:92`, read at `services/admin/src/app.js:91-93`).

So:

- **Callers run on Cloud Run** — orchestrator (both planes: `services/orchestrator/src/routes/agent.js:656`
  for `/substrate/run` and `:708` for the guest demo, plus `substrate-access.js:83-133` for status),
  provisioner (control plane only), admin (control plane only).
- **No browser dials it.** `services/orchestrator/src/routes/substrate-access.js:133` echoes `ingressUrl`
  into a status payload for *display*, and `public/js/views/settings.js:1115-1138` only lets an operator
  save a value to `/api/settings`. The frontend's real call is `POST /api/agent/substrate/run` against the
  gateway (`public/js/api.js:608`).
- **No actor sandbox dials it.** An actor is dialed *to* by `atenet-router`. The only back-fetch is
  `SUBSTRATE_JWKS_URL` (`packages/shared/src/agent/substrate-jwks.js:41`), which points at the in-cluster
  ate-idp.
- Nothing in this repo dials the front from outside the VPC. `scripts/flexprice-actor-verify.js` **looks**
  like an external caller and is not one: it stubs `resolveSubstrateIngressUrl` to
  `http://127.0.0.1:1` (`:17`) and passes `fetchImpl: async () => new Promise(() => {})` (`:29`), so it
  exercises the session-monitor plumbing without touching the network.

The only thing that would break for an external client is a human following a documentation path — the
hostname and its A record appear in prose at `docs/SUBSTRATE_INTEGRATION.md:169-275,793-805`,
`docs/SUBSTRATE_STATUS.md:59,380`, `docs/GCP_DEPLOY.md:307-326` (which uses placeholder hosts, not this
one), and once in a config file: `litellm.yaml:37` at the repo root sets
`HTTP-Referer: "https://substrate.archagentix.com"` as an OpenRouter attribution header. That header is a
referrer string, not a dial, so it keeps working — but it is the one place the name is load-bearing
outside prose.

## Why internal is the better shape

`substrate_control_plane_public` is **true on this deployment**. `variables.tf:410-421` says of itself:

> Default false: the control plane creates and deletes actors and mints actor JWTs, and this config adds
> no caller authentication in front of it.

and `docs/SUBSTRATE_STATUS.md:210-212` records that "the CI repo variable — currently true — is what
decides it, not this module's default". Live confirmation: `kubectl -n ate-system get httproute` lists
`substrate-control-plane`, attached to the 443 listener of the front that the public internet can reach.

Putting the front on a VPC-only VIP removes that exposure **without waiting** for an authN policy on the
route. It is the cheaper of the two fixes and it is reversible.

**What internalizing does *not* fix, stated so nobody claims it later:** the control-plane path is still
broken for a different reason. `Service api` in `ate-system` is headless (`ClusterIP: None`, verified —
443/TCP and 8445/TCP, selector `app=ate-api-server`), it serves TLS from
`/run/servicedns.podcert.ate.dev/credential-bundle.pem`, and no `BackendTLSPolicy` exists anywhere in this
repo. So the HTTPS front terminates and then dials `api:443` in cleartext: the route resolves and fails.
That is cause 9 / pending 2 in the ledger (`docs/SUBSTRATE_STATUS.md:155,214-227`), and its remaining work
is listed there as *an internal front for `api:443`, a firewall rule admitting the subnet's primary range,
and the client's `ca` + TLS server-name*. Internalizing the Envoy front is the first of those three, not
all of them.

## What is missing, with the command that proved it

| Gap | Evidence |
| --- | --- |
| Cloud Run has no path into the VPC | `gcloud run services describe pipeline-orchestrator --project adlc-9e72f --region asia-south1 --format json` → `spec.template.spec.vpcAccess: null`, `networkInterfaces: null`, no egress annotation. Same for `gateway`. All nine services in `asia-south1` report the same. |
| No Cloud DNS zone holds the domain | `gcloud dns managed-zones list --project adlc-9e72f` → **0 items**. `dig +short NS archagentix.com` → `ns1.bmctech.in`, `ns2.bmctech.in`; SOA `web.bmcgroup.in`. `dig +short A substrate.archagentix.com` → `34.14.188.214`. |
| Workload Identity is off | `gcloud container clusters describe substrate-multitenant --zone asia-south1-a --format 'value(config.workloadIdentityConfig)'` → empty. `kubectl -n cert-manager get sa cert-manager -o jsonpath='{.metadata.annotations}'` → only Helm ownership annotations, no `iam.gke.io/gcp-service-account`. Nodes run `…-compute@developer.gserviceaccount.com` with the full cloud-platform scope. |
| Both ACME issuers are HTTP-01, welded to this Gateway | `helm_components.tf:103-145` renders `letsencrypt-staging` and `letsencrypt-prod` with `solvers[0].http01.gatewayHTTPRoute.parentRefs` from `local.acme_solver_parent_refs` (`substrate.tf:55-62`), which names `substrate-ingress`. Live: `kubectl get clusterissuer letsencrypt-prod -o jsonpath='{.spec.acme.solvers}'` returns exactly that one http01 solver. |
| No internal front for the substrate exists yet | `gcloud compute addresses list --filter 'name~substrate'` → the one EXTERNAL `substrate-ip`; `kubectl get svc -A | grep -i internal` → nothing for `ate-system`. The cluster's only internal L4 front is the telemetry one (`terraform-observability/front.tf`). |

## What is already fine

Three things that look like they need work and do not:

- **Firewall.** `substrate-allow-http-https` allows `tcp 80,443,30000-32767` from `0.0.0.0/0` with no
  target tags, so an in-VPC source reaches the nodePort path today. The GKE-managed pair
  `k8s2-9ubb73sz-envoy-gateway-envoy-ate-system-substrate-cg41xjsb` (allow `tcp 80,443` from `0.0.0.0/0` to
  the node tag) and its `-deny` sibling are already there. Caveat worth checking rather than assuming: the
  front uses NEGs (`cloud.google.com/neg` and `cloud.google.com/l4-rbs: enabled` on the Service), so the
  backend target is a pod port; Step 0 below is what proves the port is allowed, not this bullet.
- **Address space.** The subnet's **primary** range is `10.10.0.0/20`
  (`var.subnet_primary_cidr`), and **the whole `10.10.0.0/24` is free**: no reserved addresses in
  it, no instances holding `10.10.0.x` — all five nodes sit at `10.10.15.195-199`.
- **Routing.** `default-route-r-239a4763dc692884` is the local route for `10.10.0.0/20`; the VPC is
  `default` (auto mode) and `substrate-subnet` is `purpose=PRIVATE` in `asia-south1`, which is the region
  Cloud Run is running in — a regional ILB and a same-region DVE source range line up.

## Reuse the existing internal-front pattern

`deploy/gcp/terraform-observability/front.tf` is the in-repo precedent for exactly this, and
this doc deliberately does not invent a fifth way. (The other two files this section used to
cite — `terraform-substrate-gke/internal_fronts.tf` and `terraform-flexprice/internal_fronts.tf`
— were deleted with the hosted fleet edge they were built for; the rules below are restated here
so the precedent does not depend on them.) Copy the surviving decisions, not just the syntax:

- `purpose = "SHARED_LOADBALANCER_VIP"` — an L4 ILB forwarding rule **refuses** a plain internal
  address, and the rejection names the subnet rather than the field
  (`terraform-observability/front.tf:56-59`).
- VIPs from the subnet's primary range, high in the /24, because GCP keeps `.0-.1`, the network,
  the gateway and the broadcast, and reserves the low addresses for the internal LB's own
  machinery. The deleted substrate fronts claimed `.16-.20`; that map is gone, so the hosts are
  free now — but the address is still chosen once and referenced by name everywhere.
- The same NAME-on-annotation / VALUE-on-`loadBalancerIP` asymmetry, for the same reason
  (`front.tf:82-90`: the annotation wants the address's resource NAME, the spec field wants its value).
- `cloud.google.com/load-balancer-type: "Internal"`, plus the regional mode the GKE controller
  wants when the cluster is regional.
- **No** `networking.gke.io/internal-load-balancer-allow-global-access`, not even set to `"false"` —
  global access would advertise the VIP to anything peered or attached to the VPC.
- The front is a second Service, never a conversion of the workload's own. This doc is about
  converting, which is *not* a contradiction: the object being converted is one Terraform already owns
  end-to-end (`substrate.tf:344-388`), not a chart-owned Service that in-cluster callers depend on.

**Host to take: 21.** `.16-.20` were the deleted map's, and nothing in this repo reserves hosts in
the primary /24 any more; `.21` is taken here because it is the first address above every range GCP
itself pins (`.0-.15`), and the reservation should say so in the resource's own description. A
precondition that the chosen address is not claimed by another front in the same subnet is the point:
if someone later stands a front on the same VIP, the plan must fail loudly rather than bind two
Services to one address.

Note this front is **not** a map entry that clones an existing ClusterIP Service. The Envoy data
plane's Service is created and owned by Envoy Gateway from the `EnvoyProxy` CRD, so the change lands
in `substrate_envoy_proxy` instead. The headless/ExternalName guards the deleted map carried do not
apply, and neither does its `external_traffic_policy = "Cluster"` choice — keep `Local`, which is what
the front runs today and what preserves the caller's real IP.

## DNS-01, and the two things it costs

> **SUPERSEDED — this is the design record, not the delivered change.** The diagnosis below is still
> correct (an internal front cannot keep an HTTP-01 certificate) but the prescription was not taken: the
> operator handles DNS configuration, so this root creates no challenge zone and no solver identity, and
> the internal front creates **no `Certificate` at all**. Read the two costs as the reason the automation
> was declined rather than as work to do. See "As implemented" above.

An internal-only front cannot keep the current certificate. `substrate-server-tls` is a real Let's Encrypt
cert (`issuer=C=US, O=Let's Encrypt, CN=YR1`, `CN=substrate.archagentix.com`, issued 2026-11-09, expires
**2027-02-07**) obtained by **HTTP-01 through the port-80 listener of this very Gateway** — that is why the
listener exists, and `substrate.tf:417-423` says so: with only the HTTPS listener, no data plane is built
at all, and HTTP-01 "connects to port 80 of whatever the A record resolves to". Once the front has only a
VPC VIP, Let's Encrypt cannot reach it, renewal fails, and the front serves an expired cert to every
caller in February 2027. So hostname/issuer and LB mode must change together.

That February 2027 date is the operator's deadline, not a hypothetical: the delivered change removes the
`Certificate` that renews this leaf, and the Secret it wrote has no `ownerReferences`, so the leaf outlives
the object that minted it. Every in-VPC caller keeps working on it until then and stops working after it,
with no controller watching.

DNS-01 is the right validation for an unreachable front, and it has two costs that are not in the Terraform:

1. **A manual NS delegation at the DNS host.** Cloud DNS can only answer the challenge if the public chain
   points at it. Create a **public** zone whose `dns_name` is exactly
   `_acme-challenge.substrate.archagentix.com.`, then have whoever administers `bmctech.in` add NS records
   delegating that name to the zone's four name servers. Delegating the challenge label rather than
   `archagentix.com.` keeps the blast radius at one name nobody else uses. **Nothing issues until this is
   done**, and it is outside this repo and this project — which is why the Terraform that follows refuses
   to plan until it is asserted (`substrate_acme_delegated`), rather than assuming the operator has done it.
2. **A GCP credential for the solver.** `clouddns` needs write access to that zone, and this cluster has
   no Workload Identity. Two ways, both with a price:
   - *Service-account key JSON* — cert-manager's documented non-WI path
     (`clouddns.auth.secretRef.secretAccessKeySecret`), on a SA bound to `roles/dns.admin` **on that zone
     only**. This unblocks now. Be honest about the cost: the key ends up in Terraform state either as
     `google_service_account_key` or as a `kubectl_manifest` yaml body rendered from
     `data.google_secret_manager_secret_version` — reading it from Secret Manager moves the ciphertext, it
     does not remove the value from state. It is a control-plane pod, not an agent container, so it does not
     violate the "no provider secret in an agent env" invariant in `CLAUDE.md`; it is still a long-lived
     credential that needs a rotation owner.
   - *Enable Workload Identity* — the correct end state, but `--workload-pool` requires the node pools to be
     updated with `--workload-metadata=GKE_METADATA`, i.e. **rebooting the gVisor worker pool and killing
     live actors**. Wrong vehicle for this change.

   **Neither was built.** Cost 2's premise was false — the pool migration described above is already in
   place cluster-wide, so Workload Identity was available and a solver could have been bound to
   `roles/dns.admin` on one zone with no key in state. It does not matter: with DNS configuration out of
   scope there is no zone to write into, so there is no solver, no grant, and no identity
   (`deploy/gcp/bootstrap.sh` grants no `roles/dns.admin`, and `dns.googleapis.com` is enabled by no
   root here any more — the private zone that needed it went with the hosted fleet edge). Cost 1 was
   the deeper problem anyway — Workload Identity makes a
   solver able to *write* a zone, not able to *be asked* by Let's Encrypt, so the NS delegation at
   `bmctech.in` would have stayed a manual prerequisite no apply could satisfy. Both costs collapse into
   one manual step now: the operator supplies a certificate for the hostname.

## The shadow zone must be one label wide

> **SUPERSEDED — no zone is created here.** This section describes the private-zone answer that was
> designed and then declined with the rest of DNS configuration. Its warning still applies to whoever
> does the manual record: bind a zone to `var.vpc_name` at **one label**, never the apex.

Keep the hostname `substrate.archagentix.com` and make it resolve to the VIP inside the VPC by creating a
**private** Cloud DNS zone bound to `var.vpc_name` (`default`) whose `dns_name` is
`substrate.archagentix.com.` with a single `@ A <vip>` record. A private zone's answer wins over the public
one for clients in the bound network, and the record at bmctech.in is left alone.

Do **not** create the private zone as `archagentix.com.`. Cloud DNS private zones are authoritative for
their entire suffix inside the bound network, so an apex private zone would swallow every other
`*.archagentix.com` name for every VPC client and answer NXDOMAIN for names that only exist in the public
zone — `app.archagentix.com`, the platform origin that terraform-fleet's `allowed_origins` expects, and anything the
actor egress path resolves. One label, one record, no collateral.

There is no private zone to reuse here. The one this repo had — `fleet-internal`, publishing
`fleet.internal.` into the bound network from `terraform-substrate-gke/network.tf` — was deleted with the
hosted fleet edge, because the only consumer of `*.fleet.internal` was that edge. So this zone is new, and
it is deliberately a *different* suffix from a cluster-internal name: a Cloud Run instance on DVE asks
`169.254.169.164`, knows nothing about `*.svc.cluster.local`, and the failure this shape avoids is the
first cluster call returning SERVFAIL on a plan that succeeded.

## Why this is two applies, not one

`google_compute_address` treats `address_type`, `subnetwork` and `purpose` as immutable. Editing
`substrate_ip` from EXTERNAL to INTERNAL is therefore a **destroy then create** on the same resource name:
34.14.188.214 is released, and for the minutes it takes to re-provision the Gateway sits
`Programmed=False / AddressNotAssigned` while the A record at bmctech.in still points at the dead IP — every
in-flight planning run's data-plane POST fails, and the certificate renewal path is also down.

So: build the internal address and its DNS/cert side *alongside* the public front (Step 1), prove it from
Cloud Run, and only then delete the public half (Step 3). Same end state — exactly one front, one fixed
internal IP — with a verified cutover instead of an outage window, and a one-variable rollback until the
last step.

## Sequence

> As delivered, Steps 1 and 3 are one apply: `substrate_front_internal` **defaults true**, and the
> precondition on `substrate_front_dns_tls_ready` replaces the "prove it before you delete it" staging that
> Step 1 → Step 3 existed to provide. It asserts two things Terraform cannot see and, on this branch, does
> not create: that the hostname already answers with the VIP for VPC clients, and that
> `substrate-server-external-tls` exists in `ate-system`. Read Step 0 as the pre-flight it still is (the DVE
> probe is not enforced by any plan) and Step 2 as the app-root half, which shipped in the same change
> rather than a week later. **Step 1's DNS and certificate bullets are the part that did not ship** —
> resolution and the Secret are the operator's, so those lines read as the design that was declined.

### Step 0 — prove DVE before touching the load balancer

No Terraform. One throwaway Cloud Run job on Direct VPC egress, dialing the **existing** front:

```bash
gcloud run jobs create substrate-net-probe --project adlc-9e72f --region asia-south1 \
  --image us-docker.pkg.dev/cloudrun/container/hello \
  --vpc-egress private-ranges-only --vpc-network default --vpc-subnet substrate-subnet \
  --tasks 1 --container-command sh --container-arg=-c \
  --container-arg='curl -sv --max-time 15 https://substrate.archagentix.com/ 2>&1 | tail -30'
gcloud run jobs execute substrate-net-probe --project adlc-9e72f --region asia-south1 --wait
```

Pass = a completed TLS handshake whose answer is a real application response (a 301 from
`substrate-http-redirect`, or a 404 from Envoy). This proves Cloud Run → `substrate-subnet` → the front's
backend, and — because the front uses NEGs — it is also the only cheap way to learn whether the actual
backend port is firewalled. Delete the job afterwards; it exists to answer one question.

### Step 1 — the internal side, next to the public one

In `deploy/gcp/terraform-substrate-gke/`:

- `variables.tf`: ~~`substrate_front_internal` (bool, **default false** — dark until a repo variable turns it,
  matching every other network switch in this root)~~ — delivered with **default true**, at the operator's
  decision, so the next apply *is* the cutover; see "As implemented" above. `substrate_front_host` (number,
  default **21**) landed as planned. ~~`substrate_acme_zone` (name of the public challenge zone)~~ — not
  taken; `substrate_front_dns_tls_ready` is the variable that replaced both it and `substrate_acme_delegated`.
- `substrate.tf`: `google_compute_address.substrate_ip_internal`, mirroring
  `terraform-observability/front.tf:50-62` (the internal address this repo still provisions) —
  `subnetwork = google_compute_subnetwork.subnet.name`, `address_type = "INTERNAL"`,
  `purpose = "SHARED_LOADBALANCER_VIP"`, `address = cidrhost(var.subnet_primary_cidr,
  var.substrate_front_host)` — with preconditions for `host >= 16 && host <= 254` and for the
  chosen address not being the one the telemetry front pins.
- `substrate.tf`, `substrate_envoy_proxy`: select the address by `substrate_front_internal`, and when
  internal add the `Internal` + `Regional` annotations. Keep one
  `networking.gke.io/load-balancer-ip-addresses` line and keep it fed the **name**.
- `network.tf`: ~~the one-label private zone + `@ A` record, `force_destroy = true`~~ — **not taken.** No
  zone and no record are created for the front; the operator resolves the name, and the one-label warning
  above is written for whoever does. `dns.googleapis.com` therefore leaves the root's API list with them.
- ~~new `dns01.tf`: public challenge zone, `cert-manager-dns01` SA, `roles/dns.admin` on that zone, the key
  Secret in `cert-manager`, and a **new** `ClusterIssuer letsencrypt-dns01` with
  `solvers[0].clouddns { project, hostedZoneName }`~~ — **not taken**, for the same reason: no zone means no
  solver and no second issuer. `letsencrypt-prod` is untouched either way, which is the half that still
  matters: `agentgateway.tf` expects HTTP-01 if its hostname is ever set, and
  `local.acme_solver_parent_refs` is shared.
- `substrate.tf`, `substrate_certificate`: instead of repointing `issuerRef.name` at a DNS-01 issuer when
  internal, the resource is **gated off** that branch (`count = … && !local.substrate_front_internal_enabled`).
  `secretName = substrate-server-external-tls` (`:329` of the old file) stays the name on both branches,
  because the Gateway's `certificateRefs` names it and changing it mid-cutover forces a re-issue and a
  window with no served certificate. On the internal branch that Secret is now created by hand, and the
  name becomes a misnomer; renaming is listed as follow-up, not done here.
- `outputs.tf:45-62`: `substrate_ingress_ip`, `substrate_ingress_dns`, `substrate_ingress_url` and
  `substrate_control_plane_url` must follow the selected address. `substrate_ingress_dns` currently emits
  `"A record: <host> -> <ip>"` as an instruction for a **public** record that will no longer be the answer —
  rewrite it to name the private zone, or the next operator will "fix" the public record.
- `terraform.tfvars.example:98-108`: document the internal front, the chosen host, and the two manual
  prerequisites — the VPC answer for the name, and the TLS Secret — rather than a footnote.

### Step 2 — point the edge at it, and give it a route

In `deploy/gcp/terraform/`:

- `variables.tf`: add **`substrate_vpc_egress_enabled`**. The orchestrator currently reaches DVE only
  through `telemetry_vpc_egress_enabled` (`locals.tf:188`, consumed at `pipeline.tf:255` and
  `billing_service.tf:250`), which also drags **billing** in and refuses the plan when
  `telemetry_otlp_metrics_endpoint` is unset (`billing_service.tf:263-271`). Substrate reachability must not
  be a side effect of the OTLP switch, and the reverse: enabling the OTLP path should not silently repoint
  the substrate URL.
- `pipeline.tf`: `local.substrate_orchestrator_vpc_access = (var.telemetry_vpc_egress_enabled ||
  var.substrate_vpc_egress_enabled) ? [1] : []`. Keep the 0/1-element-list idiom — `locals.tf:185-187`
  explains why an empty `vpc_access {}` block is a *request* for VPC config rather than an absence of one.
- `cloud_run.tf`: reuse `gateway_vpc_egress_enabled` (`:198`, `:327`) for the gateway instead of adding a
  second gateway switch.
- `.github/workflows/deploy.yml`: thread `SUBSTRATE_FRONT_INTERNAL`, `SUBSTRATE_FRONT_HOST`,
  `SUBSTRATE_VPC_EGRESS_ENABLED` alongside the existing egress vars (`:863-877`) and the substrate root's
  `SUBSTRATE_INGRESS_HOSTNAME` / `SUBSTRATE_CONTROL_PLANE_PUBLIC` block (`:1206-1239`), plus
  `SUBSTRATE_URL` / `SUBSTRATE_INGRESS_URL` (`:891-892`).

### Step 3 — retire the public half

Only after Step 1's front is `Programmed=True` on the VIP, the operator's TLS Secret is serving that name, and
Step 0's probe reaches it by name over TLS:

- ~~delete `google_compute_address.substrate_ip` and its `.address` references~~ — **not done as a separate
  apply**: `substrate_front_internal` defaults true, so the same plan that creates `substrate-ip-internal`
  destroys the external address. That is the deliberate cutover a reviewer must read first.
- delete the port-80 listener (`substrate.tf:523-528`, the `local.substrate_front_internal_enabled ? []` arm of
  `substrate_front_listeners`) and `substrate_http_redirect` (`:559-596`). Both
  existed solely so HTTP-01 could reach the front (`substrate.tf:505-511`); every real route already pins
  `sectionName: https`, so nothing else loses a path. Leaving them is not neutral — it is a cleartext
  listener plus a redirect route whose stated reason for existing has disappeared;
- decide the public record at bmctech.in: delete it, or leave it with a note in `docs/GCP_DEPLOY.md` that
  the name is VPC-only. A public A record pointing at a released IP is the kind of thing that gets
  re-pointed at a *new* ephemeral public IP by someone trying to be helpful.

## Verification

1. **Egress path, before anything changes**: Step 0's job exits with a real TLS handshake.
2. **The address is what we asked for**:
   `gcloud compute addresses describe substrate-ip-internal --region asia-south1 --project adlc-9e72f
   --format 'value(address,addressType,purpose,subnetwork)'` →
   `10.10.0.21 INTERNAL SHARED_LOADBALANCER_VIP substrate-subnet`.
3. **It programmed, and to the right thing**:
   `kubectl -n ate-system get gateway substrate-ingress -o wide` → VIP in ADDRESS, `PROGRAMMED=True`;
   `kubectl -n envoy-gateway-system get svc -o wide` → `10.10.0.21`. **Read this column carefully: GKE
   prints an ILB's VIP under `EXTERNAL-IP`.** An internal front looking external is the same confusion that
   started this investigation, so record it here rather than in a screenshot someone loses.
4. **The served certificate is the internal front's, not a stale HTTP-01 leftover.** On the internal branch
   this root creates no `Certificate`, so the check is against the Secret the operator placed:
   `kubectl -n ate-system get secret substrate-server-external-tls -o jsonpath='{.data.tls\.crt}' | base64 -d |
   openssl x509 -noout -subject -issuer -enddate` must name `substrate.archagentix.com`, and
   `openssl s_client -connect 10.10.0.21:443 -servername substrate.archagentix.com </dev/null` must present
   that same leaf. `kubectl -n ate-system get certificate` should show **no** `substrate-server-tls` after the
   cutover apply — and the Secret should still be there, because it carries no `ownerReferences`; if the
   Secret vanished with the `Certificate`, the operator-managed name was wrong and the Gateway now has no
   `certificateRefs` answer.
5. **Renewal is a calendar entry, not a controller — record the deadline.** There is nothing to `kubectl
   cert-manager renew` here. The Let's Encrypt leaf this front inherited expires **2027-02-07**; after that date
   a VPC client gets a TLS failure with no reconciler to blame, so the operator's runbook needs a re-issue path
   (their own ACME client, a private CA the runners trust, or re-enabling `substrate_front_internal=false` until
   a DNS-01 solver exists). If a DNS-01 issuer is ever built, this item becomes the loop test it was written as:
   renew, wait for `Ready`, and prove `notAfter` **moved forward**. A front that issues once and cannot renew is
   worse than a plaintext one, because it fails on a date rather than on a config.
6. **Name resolution from the edge**: from the probe job, `getent hosts substrate.archagentix.com` →
   `10.10.0.21`. SERVFAIL here means the operator's answer is not bound to the right network (Cloud DNS zone →
   `var.vpc_name`, or the `/etc/hosts` equivalent), not that the LB is broken.
7. **Real traffic, both planes**:
   `curl -sS -X POST https://substrate.archagentix.com/internal/plan/run` → an application 401/400, not a
   connection error (proves TLS + `substrate-actors` route + `atenet-router:8444` backend resolution); and a
   gRPC `ListActors` to `/substrate.ateapi.v1.Control/ListActors` with the minted bearer
   (`audience api.ate-system.svc`, see the "one value in three files" test in `substrate-ingress-config.test.js`) reaching `api:443`.
   Expect item 7's control-plane half to **still fail** until the `BackendTLSPolicy` gap in pending 2 is
   closed — a failure there is the known separate blocker, not a regression from this change.
8. **Contract tests**: `node --test deploy/gcp/substrate-ingress-config.test.js
   deploy/gcp/internal-fronts.test.js`, then `npm test`.
9. **Timeouts survive the move**: `BackendTrafficPolicy` `substrate-actors-traffic` and
   `substrate-control-plane-traffic` set `requestTimeout: 0s` (`substrate.tf:524-544,587-607`) because a
   planning run holds one POST open for its whole life. If either is renamed or re-targeted during the
   cutover, runs die at Envoy's default 30s mid-stream — which reads as a client bug, not an infra one.

## Rollback

`substrate_front_internal=false` (or a destroy of the internal address and the annotations, plus whatever
private DNS answer the operator wrote) restores the public front, because Step 1 never removes it and the
public address still exists until Step 3. Repointing `SUBSTRATE_URL` / `SUBSTRATE_INGRESS_URL` and setting the
egress switches false returns Cloud Run to the public path. After Step 3, rollback is a re-apply plus a new
public IP and a new record at bmctech.in — which is the reason Step 3 is a separate, deliberate apply.

**As built, only the last sentence applies.** Because the cutover ships in one apply, `substrate-ip` is
released by the same plan that creates `substrate-ip-internal`, so rollback is always the post-Step-3 case:
`substrate_front_internal=false` re-creates a **new** public address (`google_compute_address` with
`address_type = "EXTERNAL"` has no `address` argument here, so the old value is not preserved), which means
every in-VPC client falls back to the public answer at bmctech.in — still the released IP until someone
repoints it. Two consequences worth stating plainly: the `Certificate` comes back with the external branch and
its HTTP-01 solver can only answer through the new public front once the A record follows it, so the
certificate is NotReady in that window until the name is repointed; and
the egress switches in the app root (`substrate_vpc_egress_enabled`) may
stay enabled after a rollback, because dialing a public IP over the VPC is harmless where the reverse is not.
Set `substrate_front_dns_tls_ready=true` only for the *forward* direction — it is the interlock on the internal
address, not on the rollback, so flipping `substrate_front_internal=false` alone always works.

## Corrections this investigation forces in the docs

`docs/SUBSTRATE_STATUS.md:214-227` states, in the block about the private branch:

> nothing in this repo provisions an internal LB for it (every front here is a public
> `type: LoadBalancer` with a public static IP)

That is not true as a general statement: `terraform-observability/front.tf` provisions an internal L4
front (SHARED_LOADBALANCER_VIP + `load-balancer-type: Internal` + a reserved address in the subnet's
primary range), which is the pattern this doc copies. The two `internal_fronts.tf` files that used to
sit beside it — in `terraform-substrate-gke` and `terraform-flexprice`, with the `fleet.internal.` zone
they published into — were deleted with the hosted fleet edge, the only thing that dialed them. It
remains true that no internal front exists **on this deployment** and that none fronts `api:443`. The
distinction matters because the sentence currently reads as "the capability does not exist," which is
exactly how a dark module stays dark. This doc PR fixes the sentence and links here; the substance of
pending 2 is unchanged.

`docs/SUBSTRATE_INTEGRATION.md:793-800` is also stale, in the useful direction. It states the front is
"applied but **not yet serving**": that the A record "still resolves to the previous box's address
(34.14.137.62)", that HTTP-01 "answers nothing", and that `substrate-server-external-tls` "has never been
issued". Live on 2026-12-08, `dig +short A substrate.archagentix.com` returns **34.14.188.214** — the
operator repointed it at bmctech.in — and `kubectl -n ate-system get certificate substrate-server-tls` is
`READY=True` with a secret holding a Let's Encrypt chain valid to 2027-02-07. The front is serving. Worth
recording here because the stale paragraph invites someone to "fix" a DNS record that is already correct,
and because it is the same nameserver fact (`ns1/ns2.bmctech.in`, not Cloud DNS) that means this root has no
issuer it can reach the name with — the reason the internal branch ships no `Certificate` and the Secret is
operator-owned.

## Files to touch, when this is implemented

Several rows below describe DNS work that was **declined** before merge — the `network.tf` shadow-zone row, the
whole `dns01.tf` row, and the DNS halves of `variables.tf`, `terraform.tfvars.example`, the test row and the
docs row. They are kept verbatim as the design that was written and then removed, so the deletion is
reviewable; the "as delivered" table records what replaced them.

| Path | Change |
| --- | --- |
| `deploy/gcp/terraform-substrate-gke/substrate.tf` | internal address resource, `substrate_envoy_proxy` LB-mode annotations, `substrate_certificate` issuer selection, listener/redirect retirement in Step 3 |
| `deploy/gcp/terraform-substrate-gke/network.tf` | one-label private zone + `@ A` record |
| `deploy/gcp/terraform-substrate-gke/dns01.tf` (new) | public challenge zone, SA, `roles/dns.admin` on the zone, key Secret, `letsencrypt-dns01` ClusterIssuer |
| `deploy/gcp/terraform-substrate-gke/variables.tf` | `substrate_front_internal`, `substrate_front_host`, `substrate_acme_zone` |
| `deploy/gcp/terraform-substrate-gke/outputs.tf:45-62` | IP / URL / DNS-hint outputs follow the selected front |
| `deploy/gcp/terraform-substrate-gke/terraform.tfvars.example:98-108` | internal front, host, and the bmctech.in prerequisite |
| `deploy/gcp/terraform-substrate-gke/README.md:51` | the public-front description |
| `deploy/gcp/terraform/variables.tf`, `locals.tf`, `pipeline.tf` | `substrate_vpc_egress_enabled` + the orchestrator access local |
| `deploy/gcp/terraform/cloud_run.tf` | none new — reuse `gateway_vpc_egress_enabled` |
| `.github/workflows/deploy.yml:928-957,1271-1304` | thread the new variables |
| `deploy/gcp/substrate-ingress-config.test.js` | extend `FRONTS` (`:56-59`) and the two asymmetry tests (`:61-88`) to the internal address; add assertions for `address_type = "INTERNAL"`, `purpose = "SHARED_LOADBALANCER_VIP"`, `subnetwork`, the `Internal`/`Regional` annotations, no `allow-global-access`, host-collision against `local.internal_front_addresses`, and `issuerRef` = the DNS-01 issuer when internal |
| `deploy/gcp/internal-fronts.test.js` | must stay green: hosts 16/17/19/20 reserved, `check "internal_front_dns"` and the `internal_front_urls`/`internal_front_ips` outputs unchanged |
| `docs/SUBSTRATE_STATUS.md:59,214-227`, `docs/SUBSTRATE_INTEGRATION.md:169-275,793-805`, `docs/GCP_DEPLOY.md:307-326` | replace "create the public A record" with the shadow-zone + DNS-01 reality |
| `CLAUDE.md` | a pointer to this doc in the Substrate/egress section (`AGENTS.md` is a symlink to it) |

## Files touched, as delivered

The table above is the plan as written; every row landed, with these deltas.

| Path | What differs from the plan |
| --- | --- |
| `substrate.tf` | plus a `substrate_front_enabled` / `substrate_front_internal_enabled` pair of derived gates and four selection locals (`substrate_front_address_name`, `_address_ip`, `_lb_annotations`, `_cert_issuer`) — the name/value asymmetry is what `substrate-ingress-config.test.js` pins, and inlining it across two branches is what made the annotation `:` become `=`. |
| `substrate.tf` | **not in the plan**: `local.acme_solver_parent_refs` had to drop `substrate-ingress` on the internal branch. `agentgateway.tf` issues against `letsencrypt-prod`, whose http01 solver shares this list; retire the port-80 listener and leave the parentRef and the agentgateway certificate breaks on its next renewal. This is the one piece of collateral damage the design read missed. |
| `substrate.tf` | the token-minting Role/RoleBinding move to `local.substrate_token_minter_enabled` (= the front alone). The control-plane HTTPRoute keeps its inline `&& var.substrate_control_plane_public`. |
| `variables.tf` | plus **`substrate_front_dns_tls_ready`** (default **false**) — the interlock the precondition needs, replacing `substrate_acme_delegated`. Terraform cannot `dig` the name or read the Secret, so the operator asserts both. |
| `network.tf`, `dns01.tf` | **the DNS half was written, then deleted.** No shadow zone, no challenge zone, no solver GSA, no Workload Identity binding, no `roles/dns.admin`, no second `ClusterIssuer`; `helm_components.tf` is unchanged from `main` (no KSA annotation, because there is no identity to bind). `letsencrypt-prod`/`-staging` and their `dns01`-free parentRefs are the only issuers in the root, exactly as before. |
| `substrate.tf` | `substrate_certificate` is gated **off** the internal branch rather than repointed at a DNS-01 issuer; `local.substrate_front_cert_issuer` does not exist. |
| `deploy/gcp/bootstrap.sh` | **no change**: the plan's project-level `roles/dns.admin` grant is unnecessary once this root creates no zone or record. |
| `deploy/gcp/bootstrap.sh` | **then it did change, and that is the outage to record**: the first cutover apply released `substrate_ip` and 403'd creating `substrate-ip-internal` — `Required 'compute.addresses.createInternal'`. `substrateStaticIpAdmin` had only ever needed `compute.addresses.create`, which authorizes an EXTERNAL address and does **not** imply the internal verb. `STATIC_IP_PERMS` now carries both, and the preflight's `check "static IP permission"` derives which verb to ask about from `SUBSTRATE_FRONT_INTERNAL` (it had reported PASS on `create` while the apply failed on `createInternal`). The live role was repaired with `gcloud iam roles update`, and `docs/GCP_CICD.md` plus this root's README spell out both verbs, because a hand-bootstrapped project follows the doc, not the script. |
| `substrate.tf` | **after the merge, one static-IP source per branch**: the internal front renders the NAME annotation only. The cutover set both and GKE said so (`MixedStaticIP`), then took ~9 minutes of forwarding-rule churn at `AddressNotAssigned` to bind `10.10.0.21`. `local.substrate_front_service_ip_field` carries the value field for the rollback branch only. |
| `.github/workflows/substrate-control-plane.yml` | the preflight's `check "internal front DNS"` (an `iam testPermissions` + a `dig +short NS`) became `check "internal front TLS Secret"` — a `kubectl get secret` + `openssl x509 -enddate`, which the job can actually run because it has cluster credentials. |
| `deploy/gcp/terraform/` | `provisioner.tf` and `admin_service.tf` join the orchestrator (the plan named `pipeline.tf` only); `locals.substrate_vpc_access` is dark-gated and `locals.orchestrator_vpc_access` is the union of the substrate and telemetry switches. |
| tests | `substrate-internal-front.test.js` (new; 13 tests at merge, **15** with the two that pin `createInternal` — one for the grant list and the preflight, one that fails if the runbook's permission literal drifts from `bootstrap.sh`) carries the internal-front invariants, including one that **fails if any Cloud DNS resource, solver identity, or DNS-01 issuer returns** to the root; `substrate-ingress-config.test.js`, `substrate-workflow-config.test.js`, `internal-dns.test.js` and `gateway-vpc-egress.test.js` were extended. `internal-dns.test.js` reverted to its `main` shape once the shadow zone went away, and `internal-fronts.test.js` needed no change and stayed green. Note what the 403 proved about this file's own limits: an IAM gap is invisible to `terraform validate`, to a plan, and to every assertion here — the preflight is the only gate that can see it, which is why the verb it asks about is now load-bearing. |

## Open, deliberately

- **~~The credential decision~~** — opened as Workload Identity, then **closed as neither**: the operator
  handles DNS by hand, so the root needs no credential for it at all. The corrected premise stays worth
  recording (the cluster already has the pool and the `GKE_METADATA` mode, so Workload Identity was never the
  maintenance window it was assumed to be) for whoever builds a DNS-01 issuer later.
- **DNS and the certificate are now operator-owned, on a date.** `substrate_front_dns_tls_ready` is the only
  thing standing between a merge and a front that resolves to nothing. The trade is explicit: this root can no
  longer self-heal the front's TLS, and the inherited leaf expires **2027-02-07** with no renewal controller
  behind it. Building the challenge-zone + Workload Identity half of the declined design is the fix; until
  then, renewal belongs in the operator runbook, and `docs/GCP_DEPLOY.md` says so.
- **~~`substrate_control_plane_public` should probably go false~~** — examined and **left true**. It is
  reachable from inside the VPC now, but nothing in this repo can *serve* it from inside the cluster
  instead (`Service api` is headless, serves TLS, has no `BackendTLSPolicy`, and Cloud Run cannot dial a
  ClusterIP), so false would remove the only working path rather than replace it. The coupling this doc
  suspected underneath it was real and is fixed here independently: the token-minting Role and RoleBinding
  were gated on the flag, and are now gated on the front alone.
- **Rename `substrate-server-external-tls`** to something honest, once there is no external front.
  Deliberately **not** done in the cutover: `secretName` is the only field of a `Certificate` that changes
  an in-flight consumer, and renaming it at the same moment the front moves buys a re-issue window on top of
  a re-address. Rename it on a quiet apply.
- **`agentgateway_ip`** (`agentgateway.tf:89-120`) is the same public-static-IP shape for the LLM data
  path. If the gateway should not hold a public address either, it converts by this recipe; its hostname is
  unset today, so the front does not exist here.
- **The NEG backend-port question** from Step 0 — answered by the probe, not by reading firewall rules.
  Still unanswered, and now the thing most likely to make the cutover apply look healthy while every gRPC
  call times out: the front's backend is a NEG attached to the Envoy Service, and the probe is the only
  cheap way to learn which port is actually reachable through it.
