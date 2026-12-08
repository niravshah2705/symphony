# TROUBLESHOOTING-GCP — the GKE install, by symptom

Entries mirror fleet-local/docs/TROUBLESHOOTING.md: symptom first, then the
mechanism, then the fix that the `fleet-gcp/scripts/setup/` suite assumes you
will apply. Sources: `deploy/gcp/terraform-litellm/APPLY.md`,
`deploy/gcp/terraform-flexprice/APPLY.md`, and the 2026-12-08 incident that
brought the shared-Postgres install up for real.

## T-G01 — `fleet-postgres-0` in `CreateContainerConfigError`

The StatefulSet reads its password through `secretKeyRef` from
`shared-stores/shared-postgres-credentials`, and the CI mirror step (and s06's
block) write it BEFORE the apply. The Secret is missing because the mirror ran
against an unseeded container:

```
Secret Manager has no enabled version for fleet-postgres-password.
```

Fix: s04 (containers exist) → s05 (seed the version) → s06 Secret-mirror
block → apply again. `atomic` guarantees the failed release left nothing
behind to inspect — the evidence is the events, not `helm list`.

## T-G02 — litellm pods at `ErrImagePull`, release rolled back at ~900s

`var.image_tag` defaults to `lts`, a moving channel; the AR mirror only
contains `ci-<digest12>` content tags. Applying without passing the mirrored
tag points the chart at `<AR>/litellm:lts`, which exists in no registry.

Fix: run s06's mirror step FIRST and pass `-var=image_tag=ci-<digest12>` in
the same shell. Never "fix" it by pushing a `:lts` tag — the whole point of
the content tag is that a re-apply cannot silently move the gateway's bytes.

## T-G03 — `fleet-postgres` CrashLoopBackOff, events show `pg_isready: invalid option -- 'i'`

(2026-12-08, live.) The probes in `deploy/gcp/terraform-litellm/stores.tf`
must pass flags `pg_isready` actually accepts: `-h localhost`, never `-i`.
With `-i` the probe exits nonzero unconditionally: liveness kills a healthy
server every ~70s, the pod never turns Ready, the Service has no endpoints,
the `litellm-db-init` Job loops "no response", the `litellm-migrations`
pre-install Job hits `BackoffLimitExceeded`, and helm (`atomic`) uninstalls
the whole release. `deploy/gcp/fleet-gcp-parity.test.js` pins the flag set.
Diagnostic that misleads: the postgres log shows a perfectly healthy server
("ready to accept connections" then "received fast shutdown request" cycles —
the shutdown is kubelet, not postgres).

## T-G04 — STS updated but the pod still runs the broken template

After fixing `stores.tf` and applying, the StatefulSet's `updateRevision`
moved but the crash-looping old pod was never replaced: a rolling update
waits on pod availability, and a pod that never reaches Ready blocks its own
replacement. Fix: `kubectl --context $CTX -n shared-stores delete pod
fleet-postgres-0` — the StatefulSet recreates it from the new template. The
data is on the `fleet-retained` PVC; the pod is disposable (verify: PVC
stays Bound to the same PV across the delete).

## T-G05 — migration hook fails `database "litellm" does not exist`

initdb only creates `POSTGRES_DB` (`flexprice`); the `litellm` database is
made by the hashed db-init Job (`litellm-db-init-<hash>`), which carries
`ttlSecondsAfterFinished = 3600`. On a reconcile more than an hour after
db-init, the Job is gone — assert the database itself (CI's verify step
does):

```
kubectl -n shared-stores exec statefulset/fleet-postgres -- psql -U flexprice -d litellm -Atc 'SELECT 1'
```

## T-G06 — second `terraform plan` is not empty after a reconcile

Classify the drift before chasing it:
- **node-pool bounds** — `substrate-cluster-power` parked the pool (min=0,
  GKE omits `minNodeCount` when 0). s03 reads live bounds back for exactly
  this; a plan naming `autoscaling` changes means it ran without them.
- **image tag** — a reconcile applied `lts` instead of the mirrored content
  tag (T-G02).
- **Secret IAM/labels** — another root or a console edit touched a
  litellm-owned object; one-home rule violations show up here.

## T-G07 — proxy is up, `/health/liveliness` 200, but nothing lands in FlexPrice

The callback chain: `FLEXPRICE_API_URL` must be the in-cluster flexprice
Service (`http://flexprice-api.flexprice.svc.cluster.local`), the mounted
`/etc/litellm/config.yaml` must still list `flexprice_callback.flexprice_logger`
(helm REPLACES lists — check both callbacks), and `/v1/meters` unauthenticated
must answer 401: if it answers 200, the API key boundary is not enforced —
`flexprice-api-key-keys` names no seeded tenant.

## T-G08 — BYOK credentials became undecryptable after a re-seed

`LITELLM_SALT_KEY` rotated. The salt seals stored credentials in the litellm
DB; it must be STABLE across reseeds and reconciles (s05 prints why the recipe
uses a saved value, never a fresh `openssl rand`). There is no scripted
rotation — recovering means re-entering every org's keys.

## T-G09 — `/v1/models` answers 200 without a key

The gateway is an open proxy for whoever reaches the cluster network.
Check `litellm-masterkey` was mirrored before the apply (T-G01 mechanism),
and that no one re-rendered the chart's own master-key Secret (the smoke
render asserts the chart renders NO Secret; CI's mirror owns them).

## T-G10 — `Error acquiring the state lock`

Two reconciles against one prefix (a dispatch racing a push, or a colleague).
The prefixes are one-per-root (`substrate/gke`, `substrate/litellm`,
`substrate/flexprice`, `ai-fleet/gcp`) — a lock naming a *different* prefix
means a root was initialised with the wrong `-backend-config prefix=`. Stop,
fix the init line, don't force-unlock a running peer.

## T-G11 — CI apply succeeds but the shared DB is quietly broken

Never re-run an OLD failed attempt once the cluster has been fixed by hand:
the old commit's `stores.tf` still carries the broken flags, and applying it
reverts the live StatefulSet (this is the trap T-G03 walked into). Land the
fix on main first, then let a fresh run converge.
