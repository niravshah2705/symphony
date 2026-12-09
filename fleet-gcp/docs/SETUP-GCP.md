# SETUP-GCP — dry-run manual setup reference for the GKE cloud install

`fleet-gcp/scripts/setup-gcp.sh` is the cloud twin of
`fleet-local/scripts/setup-env.sh`: the same step-script shape
(`say/warn/die`, idempotent skips, `STEPn OK` closers), pointed at the four
terraform roots of the GKE install instead of kind.

**Contract: the suite prints, it never runs mutating commands.** Read-only
probes (live node-pool bounds, `terraform state list`, enabled-version checks)
execute so every skip-guard reports real facts; everything that could touch
shared cloud state — `terraform apply`, `gcloud secrets versions add`, the
Secret mirrors, the image/chart pushes — is printed verbatim for the operator
to paste. fleet-local applies by default because a wrong step on kind costs a
`kind delete cluster`; a wrong `-target` on the shared tfstate or a bad seed
on `fleet-postgres-password` is billable and irrecoverable. That asymmetry is
the whole design.

## Steps

| # | Script | What it converges | CI twin (deploy.yml) |
|---|--------|-------------------|----------------------|
| 1 | `setup/s01-bootstrap.sh` | project bootstrap (delegates `deploy/gcp/bootstrap.sh`) | precondition of every job |
| 2 | `setup/s02-cluster-creds.sh` | kubeconfig + repo-variable preflight (the only step that writes: local kubeconfig) | job `Cluster credentials` steps |
| 3 | `setup/s03-substrate-gke.sh` | `terraform-substrate-gke` — cluster, pools, network, fronts | `gke_reconcile` |
| 4 | `setup/s04-litellm-bootstrap.sh` | targeted applies: APIs, AR repo, namespaces, the 3 Secret containers | `litellm_reconcile` "Ensure the artifacts" + the manual half the job assumes |
| 5 | `setup/s05-litellm-seed.sh` | seed-once recipes: fleet-postgres-password / litellm-masterkey / litellm-fleet-secrets | none — CI refuses to mint material (its error text points here) |
| 6 | `setup/s06-litellm.sh` | image mirror, SM→k8s Secret mirror, plan+apply, §7 verify | `litellm_reconcile` |
| 7 | `setup/s07-flexprice-bootstrap.sh` | targeted applies: APIs, 2 AR repos, namespace+pool | `flexprice_reconcile` "Ensure the artifacts" |
| 8 | `setup/s08-flexprice-seed.sh` | seed-once the 4 flexprice-owned containers (never fleet-postgres-password — one-home rule) | none, same as s05 |
| 9 | `setup/s09-flexprice.sh` | pinned image build, chart staging+push, Secret mirror, plan+apply | `flexprice_reconcile` (the image step runs only when `deploy/flexprice/VERSION`, the tracked chart or the staging script moved — `flexprice_build` forces it) |
| 10 | `setup/s10-app-root.sh` | app root (delegates `deploy/gcp/deploy.sh`, prefix `ai-fleet/gcp`) | separate flows |
| 11 | `setup/s11-verify.sh` | cross-root gate: shared DB host, callbacks digest, wiring outputs, re-plan checks | the two `Verify` jobs' assertions |
| 12 | `setup/s12-telemetry-seed.sh` | seed-once the telemetry containers: grafana admin pair (one k8s Secret — never half), agentevals judge key when the flag is on | `reconcile telemetry plane (gke)` mirror step (fails closed without them; the 2026-12-08 incident) |

Ordering that is load-bearing: **s04-s06 before s07-s09** (flexprice has no
database of its own; `flexprice_reconcile` declares `needs: litellm_reconcile`
and hard-fails if `shared-stores/fleet-postgres` is missing). s10 is
independent of 03-09. s05 exists because CI's mirror step reads Secret
Manager *before* the apply creates the containers — the chicken-and-egg
`APPLY.md §2-§3` documents in prose and the 2026-12-08 incident proved live.
s12 is likewise independent of 03-11 and exists for the same reason on the
telemetry plane: its CI mirror step reads `grafana-admin-user` +
`grafana-admin-password` and fails closed (or, worse, ships a half pair —
Grafana boots and refuses every login).

## Host prereqs

gcloud SDK (authenticated, project set or `PROJECT_ID=`), `gh` (authenticated,
`REPO=owner/repo`), `kubectl` + `gke-gcloud-auth-plugin`, `helm`, `docker`
(with permission to push to `$REGION-docker.pkg.dev`), `jq`, terraform 1.9.8
(match CI). Secrets arrive via operator-controlled files/stdin — never argv,
never printed.

## Usage

```bash
fleet-gcp/scripts/setup-gcp.sh --list     # the step map
fleet-gcp/scripts/setup-gcp.sh            # walk all steps
fleet-gcp/scripts/setup-gcp.sh --step 5   # one step
fleet-gcp/scripts/setup-gcp.sh --from 7   # resume
```

Each step ends with a contiguous `------8<------` paste block re-printing
everything it planned, so the operator runs one coherent sequence per root.

Troubleshooting: see `docs/TROUBLESHOOTING-GCP.md` (T-G01… referenced by the
scripts' `die` messages).
