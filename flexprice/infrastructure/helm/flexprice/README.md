# FlexPrice Helm Chart

Deploy the full FlexPrice billing platform on any Kubernetes cluster with a single `helm install`.

## Quickstart (production install)

For end-to-end walkthroughs see [docs/EKS-QUICKSTART.md](../docs/EKS-QUICKSTART.md) (AWS) or [docs/PLATFORMS.md](../docs/PLATFORMS.md) (GKE/AKS/bare-metal/local). The minimum-viable install:

```bash
# 1. Create namespace + Secret (every key the chart consumes)
kubectl create namespace flexprice

kubectl create secret generic flexprice-secrets -n flexprice \
  --from-literal=encryption-key="$(openssl rand -hex 32)" \
  --from-literal=auth-secret="$(openssl rand -hex 32)" \
  --from-literal=postgres-password='REPLACE-WITH-PG-PW' \
  --from-literal=clickhouse-password='REPLACE-WITH-CH-PW' \
  --from-literal=kafka-sasl-password='REPLACE-WITH-KAFKA-PW' \
  --from-literal=redis-password='REPLACE-WITH-REDIS-PW' \
  --from-literal=temporal-api-key='REPLACE-WITH-TEMPORAL-KEY'

# 2. Copy values-prod.example.yaml and fill in your endpoints
cp ../values-prod.example.yaml values-prod.yaml
$EDITOR values-prod.yaml   # set RDS / ClickHouse / Kafka / Redis / Temporal endpoints

# 3. Install
helm install flexprice \
  oci://ghcr.io/flexprice/charts/flexprice \
  --version 1.1.0 \
  -n flexprice \
  -f values-prod.yaml \
  --set secrets.existingSecret=flexprice-secrets \
  --wait --timeout 10m

# 4. Smoke test
helm test flexprice -n flexprice
```

What this assumes is already done:
- Kubernetes ≥ 1.27 with a working ingress controller (ingress-nginx by default), cert-manager for TLS, and one of EKS / GKE / AKS / bare-metal with persistent volumes if you flip on the bundled subcharts.
- External Postgres, ClickHouse, Kafka, Redis, and Temporal endpoints (managed or self-hosted). The chart's bundled subcharts default to **off** — production should point at managed services.
- See [docs/PREREQUISITES.md](../docs/PREREQUISITES.md) for the pre-flight checklist.

For the **secret key inventory** (which keys the chart looks up, and when), see [docs/SECRETS.md](../docs/SECRETS.md). For a full **values reference**, see [docs/CONFIGURATION-REFERENCE.md](../docs/CONFIGURATION-REFERENCE.md) and the inline comments in [values.yaml](values.yaml).

## Architecture

```
Internet
    │
    ▼
 Ingress (nginx)
    │
    ▼
 API Service  ─────────────────────────────────────────────┐
    │                                                       │
    ├── PostgreSQL  (auth, billing, subscriptions)         │
    ├── Redis       (caching, rate limiting)               │
    └── Kafka       (publish events)                       │
                         │                                 │
                         ▼                                 │
                    Consumer Service                       │
                         │                                 │
                         ├── ClickHouse  (events)          │
                         └── PostgreSQL  (reads)           │
                                                           │
                    Temporal Worker  <────────────────────-┘
                         │
                         └── Temporal Server
                                  │
                                  └── PostgreSQL (workflow state)
```

**Three Go services, one image** — mode is set via `FLEXPRICE_DEPLOYMENT_MODE`:

| Service | Mode | Role |
|---------|------|------|
| `api` | `api` | HTTP server, validates requests, publishes events to Kafka |
| `consumer` | `consumer` | Reads Kafka, writes to ClickHouse and Postgres |
| `worker` | `temporal_worker` | Runs billing workflows, invoicing, subscriptions |

**Infrastructure** — each component is either a subchart or your own managed service:

| Component | Subchart | Toggle |
|-----------|----------|--------|
| PostgreSQL | bitnami/postgresql | `postgresql.enabled` |
| Kafka | bitnami/kafka (KRaft, no Zookeeper) | `kafka.enabled` |
| Redis | bitnami/redis | `redis.enabled` |
| ClickHouse | hand-rolled StatefulSet | always internal or external |
| Temporal | temporalio/temporal | `temporal.enabled` |

---

## Quick start

```bash
# Add Helm repos
helm repo add bitnami https://charts.bitnami.com/bitnami
helm repo add temporalio https://go.temporal.io/helm-charts
helm repo update

# Pull subchart dependencies
helm dependency update ./helm/flexprice

# Install — everything runs in-cluster, no HA
helm install flexprice ./helm/flexprice \
  --set postgres.password=changeme \
  --set postgresql.auth.password=changeme \
  --set clickhouse.password=changeme \
  --set auth.secret=changeme \
  --set secrets.encryptionKey=$(openssl rand -hex 32)
```

Before the application pods start, the migration job:
1. Waits for Postgres and ClickHouse to be ready
2. Creates the Postgres `extensions` schema and `uuid-ossp` extension
3. Creates all Kafka topics (idempotent)
4. Runs ClickHouse SQL migrations
5. Runs Ent ORM schema migrations via the `migrate` binary

---

## Required values

| Key | Description |
|-----|-------------|
| `postgres.password` | PostgreSQL password used by the app |
| `postgresql.auth.password` | Must match `postgres.password` (passed to bitnami subchart) |
| `clickhouse.password` | ClickHouse password |
| `auth.secret` | JWT signing secret |
| `secrets.encryptionKey` | 64-char hex key — generate with `openssl rand -hex 32` |

---

## Exposing the API

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
  hosts:
    - host: api.yourcompany.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: flexprice-tls
      hosts:
        - api.yourcompany.com
```

---

## Using external managed services

Disable the subchart and point to your own endpoint. Mix and match freely.

### PostgreSQL (e.g. RDS)

```yaml
postgresql:
  enabled: false

postgres:
  external:
    enabled: true
  host: mydb.us-west-2.rds.amazonaws.com
  port: 5432
  user: flexprice
  password: yourpassword
  dbname: flexprice
  sslmode: require
```

### Kafka (e.g. MSK, Confluent Cloud)

```yaml
kafka:
  enabled: false
  external:
    enabled: true
  brokers:
    - broker-1.kafka.us-west-2.amazonaws.com:9092
    - broker-2.kafka.us-west-2.amazonaws.com:9092
  tls: true
  useSASL: true
  saslMechanism: SCRAM-SHA-512
  saslUser: flexprice
  saslPassword: yourpassword
```

### Redis (e.g. ElastiCache)

```yaml
redis:
  enabled: false
  external:
    enabled: true
  host: mycluster.abc123.ng.0001.use1.cache.amazonaws.com
  port: 6379
  useTLS: true
```

### ClickHouse (e.g. ClickHouse Cloud)

```yaml
clickhouse:
  external:
    enabled: true
  address: abc123.us-east-1.aws.clickhouse.cloud:9440
  tls: true
  username: flexprice
  password: yourpassword
  database: flexprice
```

### ClickHouse self-monitoring tables (standalone and altinity modes)

`clickhouse.mode: standalone` renders a `config.d` override bounding the server's own
`system.*_log` tables. By default the image leaves all of them on, collects
`metric_log` every second, flushes every 7.5 s, and gives none of them a TTL, with
`PARTITION BY toYYYYMM(event_date)`. Every flush is a new part in one ever-growing
monthly partition, so the background merge pool compacts telemetry indefinitely — a pod
can sit at its CPU limit with no user query in `system.processes`.

| Key | Default | Effect |
|-----|---------|--------|
| `clickhouse.standalone.systemLogs.enabled` | `true` | `false` renders no override: exactly the pre-1.11 behaviour |
| `...backgroundPoolSize` | `2` | merge/mutation threads. The image sizes this from the **node's** cores, not `limits.cpu` |
| `...mergesMutationsRatio` | `1` | mutation tasks per background thread |
| `...retentionDays` | `7` | TTL for the metric/async-metric/text/part/query logs; `0` omits the TTL clause |
| `...diagnosticsRetentionDays` | `30` | TTL for the error/processors-profile/async-insert/opentelemetry-span logs; `0` omits the TTL clause |
| `...metricsIntervalMs` | `60000` | collect + flush interval for the metric logs, and the `query_log` flush (image defaults: 1000 ms collect, 7500 ms flush) |
| `...textLogLevel` | `warning` | the image writes at `trace`, so the merge pipeline logs its own Debug output into a table it must then merge |
| `...querySampling` | `false` | `false` removes `trace_log` and `query_thread_log` from the config entirely |

Two constraints worth knowing before overriding:

- `backgroundPoolSize * mergesMutationsRatio` must be >= each of the three
  `number_of_free_entries_in_pool_to_*` merge_tree settings (image defaults 20, 8, 25)
  or the server exits at startup with `BAD_ARGUMENTS`. The chart emits that clamp, so
  changing the thread count is safe on its own.
- `retentionDays` / `diagnosticsRetentionDays` and the daily partition only reach tables
  created after the change.
  ClickHouse does not rewrite an existing `system.*_log` table: on a mismatched
  definition it renames the old one to `<name>_0` and creates a fresh table under the
  canonical name. The renamed table is no longer written to, but it keeps its monthly
  partition and stays in the merge queue, so the clamped threads spend their whole
  budget compacting dead telemetry. Drop the orphans once — they hold server telemetry,
  not billing data. Do not drop the plain `<name>` tables; those are the live ones.

  ```sql
  DROP TABLE IF EXISTS system.asynchronous_metric_log_0;
  DROP TABLE IF EXISTS system.text_log_0;
  DROP TABLE IF EXISTS system.metric_log_0;
  DROP TABLE IF EXISTS system.part_log_0;
  DROP TABLE IF EXISTS system.query_log_0;
  -- the four diagnostics logs, bounded in 1.12.0:
  DROP TABLE IF EXISTS system.error_log_0;
  DROP TABLE IF EXISTS system.processors_profile_log_0;
  DROP TABLE IF EXISTS system.asynchronous_insert_log_0;
  DROP TABLE IF EXISTS system.opentelemetry_span_log_0;
  -- querySampling=false stops writing these but leaves them on disk:
  DROP TABLE IF EXISTS system.trace_log;
  DROP TABLE IF EXISTS system.query_thread_log;
  ```

  `TRUNCATE` is not the remedy: it empties the old table but leaves its
  `PARTITION BY toYYYYMM` in place, so new parts land in one wide partition again.
- **`opentelemetry_span_log` must be bounded inside `<engine>`, never with a sibling
  `partition_by`/`ttl`.** It is the only system log the image declares an engine for
  (`/etc/clickhouse-server/config.xml:1226` in `24.9-alpine`), and for a table that has one,
  ClickHouse rejects a separate `partition_by` setting at metadata load:
  `Code: 36 (BAD_ARGUMENTS)`, the server exits about 45 s after starting and CrashLoops.
  The chart therefore overrides the whole clause and copies the image's
  `ORDER BY (finish_date, finish_time_us, trace_id)` unchanged. If you add a system log to
  this override, check whether the image gives it an engine before choosing the shape.

The nine bounded tables split into two groups on purpose. `metric_log`,
`asynchronous_metric_log`, `text_log`, `part_log` and `query_log` are per-second samplers
and a traffic ledger: a month of them is worth nothing and they are the ones that grew, so
they get `retentionDays` plus a slowed flush. `error_log`, `processors_profile_log`,
`asynchronous_insert_log` and `opentelemetry_span_log` are what you read *after* something
broke, so they keep a month and their image flush intervals stay untouched — delaying a
failure's entry to save merge work would remove the only reason to have the row.
`opentelemetry_span_log` keys on `finish_date`, not `event_date`: it is the one table of the
nine whose SystemLog timestamp column is the span's own end.

Two tests cover this override, and only one of them proves the server accepts it:

```bash
npm run billing:flexprice:syslogs:check  # helm-template assertions on the rendered XML
npm run billing:flexprice:syslogs:live   # boots clickhouse-server:24.9 with that XML
```

The first proves we *asked* for the right thing. It cannot tell that a `partition_by` next to
an image-declared `<engine>` is a startup failure, nor that ClickHouse silently keeps an
existing table's old definition when only the columns match — 1.12.0 shipped through 24 green
render assertions and then CrashLooped a working database on exit 36. The live test boots a
real server, fails if it will not come up, and reads `PARTITION BY`/`TTL` back out of
`system.tables` after `SYSTEM FLUSH LOGS`. It needs docker and skips cleanly when no daemon is
reachable, so it is not part of `npm test`; run it after changing
`templates/infra/_clickhouse-syslogs.tpl` or the altinity `server_settings.xml` block.

### Temporal (e.g. Temporal Cloud)

```yaml
temporal:
  enabled: false
  external:
    enabled: true
  address: yournamespace.tmprl.cloud:7233
  namespace: yournamespace.account
  tls: true
  apiKey: yourapikey
```

---

## Infrastructure probe windows

`timeoutSeconds` and `failureThreshold` for the four bundled databases are values, not
literals:

```yaml
infra:
  probes:
    postgres:
      liveness: { timeoutSeconds: 5, failureThreshold: 3 }   # defaults = the old literals
      readiness: { timeoutSeconds: 3, failureThreshold: 3 }
    clickhouse:
      liveness: { timeoutSeconds: 0, failureThreshold: 5 }    # 0 omits timeoutSeconds
```

Only those two fields. Commands, ports, `periodSeconds` and `initialDelaySeconds` stay in
the templates, and `templates/infra/temporal.yaml` still hardcodes its own.

Widen them here rather than patching the running StatefulSets. A `kubectl patch` of a probe
makes the deployed pod template differ from the chart's render, so the next `helm upgrade`
rewrites four pod templates in the same second and cold-starts postgres, kafka, redis and
ClickHouse simultaneously; on a single-node cluster that is an OOM, not a slow rollout. It is
also the reason to be conservative in the other direction: `pg_isready` and
`kafka-metadata-quorum` are **exec** probes, and one that is CPU-throttled does not return
inside its timeout — the kubelet then kills a healthy database mid-migration. Keep the CPU
limit high enough to answer the probe (`values-prod.example.yaml` and the local values file
both document hitting exactly this).

`templates/tests/infra-probes.test.sh` asserts the defaults still equal the literals they
replaced, that a per-service override reaches only its own probe, and that a bad or unknown
key fails the render with the reason.

---

## Data protection — keep PVs across `helm uninstall`

By default the chart treats in-cluster database volumes as long-lived. Two
mechanisms work together:

1. **A chart-managed `StorageClass` with `reclaimPolicy: Retain`** — rendered
   when `dataProtection.retainStorage: true` (default) and you set a
   `provisioner`. Name: `<release>-retain` (override with
   `dataProtection.storageClass.name`).
2. **`helm.sh/resource-policy: keep` annotation** on every chart-rendered
   StatefulSet and PVC template, plus `persistentVolumeClaimRetentionPolicy:
   Retain` on the Bitnami subchart StatefulSets. This makes `helm uninstall`
   leave the PVCs in place.

### Quick start — production cluster (e.g. EKS)

```yaml
dataProtection:
  retainStorage: true
  storageClass:
    provisioner: ebs.csi.aws.com   # EKS, see provisioner list below
    parameters:
      type: gp3
      fsType: ext4

# Point Bitnami subchart PVCs at the same Retain class.
# Replace "flexprice" with your actual release name if different.
postgresql:
  primary:
    persistence:
      storageClass: flexprice-retain

kafka:
  controller:
    persistence:
      storageClass: flexprice-retain
  broker:
    persistence:
      storageClass: flexprice-retain

redis:
  master:
    persistence:
      storageClass: flexprice-retain
```

| Cluster | `provisioner` |
|---|---|
| AWS EKS | `ebs.csi.aws.com` |
| GKE | `pd.csi.storage.gke.io` |
| AKS | `disk.csi.azure.com` |
| kind / dev | `rancher.io/local-path` |

### What this protects against

- `helm uninstall <release>` — StatefulSets/PVCs stay (keep annotation).
- StatefulSet scale-down — PVC retained (Bitnami
  `persistentVolumeClaimRetentionPolicy: Retain`).
- A user accidentally `kubectl delete pvc` — Kubernetes still removes the
  PVC, but the underlying PV (and disk) survives because the StorageClass is
  `Retain`. You can reclaim it by editing the orphan PV's `claimRef`.

### Opting out

Set `dataProtection.retainStorage: false`. The chart-managed StorageClass is
skipped, no annotations are added, and PVCs follow the cluster default
StorageClass `reclaimPolicy` (almost always `Delete` on cloud providers).
Existing PVCs are unchanged — `storageClassName` is immutable on a bound PVC.

### Cleanup after `helm uninstall`

Because PVs are `Retain`ed, the disks behind them stick around (and so does
the bill). Manual cleanup:

```bash
# 1. Find orphan PVCs in the release namespace
kubectl get pvc -n <namespace>

# 2. Delete them — the underlying PV moves to "Released" but is NOT reclaimed
kubectl delete pvc -n <namespace> <pvc-name>

# 3. Find the released PVs and delete them (this releases the disk for the
#    CSI driver to deprovision)
kubectl get pv | grep Released
kubectl delete pv <pv-name>
```

If you want to keep the data and remount it in a new release, do step 2 only,
then patch the freed PV with the new PVC's `claimRef`.

### Multi-release in the same cluster

`StorageClass` is cluster-scoped. If you run two Flexprice releases side by
side, both will try to create a chart-managed SC. Set
`dataProtection.storageClass.name` to a shared value (e.g. `flexprice-retain`)
on all releases so they reference the same StorageClass, or enable
`retainStorage` only on the first release and point the others at the same
SC name via per-component `persistence.storageClass`.

---

## High Availability

HA is off by default — everything runs as a single replica. To enable for production, put overrides in a separate file and layer it on:

```bash
helm upgrade flexprice ./helm/flexprice -f values.yaml -f values-prod.yaml
```

**Example `values-prod.yaml`:**

```yaml
# Go services
api:
  replicaCount: 3
  autoscaling:
    enabled: true
    minReplicas: 3
    maxReplicas: 10

consumer:
  replicaCount: 3

worker:
  replicaCount: 2

# Postgres: primary + 1 read replica
postgresql:
  primary:
    replicaCount: 1
  readReplicas:
    replicaCount: 1

# Point app at the read replica for read-heavy queries
postgres:
  readerHost: myreplica.us-west-2.rds.amazonaws.com

# Kafka: 3 brokers (replication factor <= broker count)
kafka:
  replicaCount: 3
  controller:
    replicaCount: 3

# Redis: primary + replica + sentinel for automatic failover
redis:
  architecture: replication
  sentinel:
    enabled: true

# Temporal: multiple server pods
temporal:
  server:
    replicaCount: 2
```

---

## Migration job

Runs as a Helm `pre-install` / `pre-upgrade` hook. The release will not proceed until all steps pass.

| Step | values.yaml flag | What it does |
|------|-----------------|--------------|
| 1. Wait for Postgres | always runs | Polls `pg_isready` until the DB accepts connections |
| 2. Wait for ClickHouse | `migration.steps.clickhouse` | `nc` check on HTTP port |
| 3. Wait for Kafka | `migration.steps.kafka` | `nc` check on port 9092 |
| 4. Postgres schema | `migration.steps.postgresSetup` | `CREATE SCHEMA extensions` + `uuid-ossp` extension |
| 5. ClickHouse migrations | `migration.steps.clickhouse` | Runs `/app/migrations/clickhouse/*.sql` in order |
| 6. Kafka topics | `migration.steps.kafka` | Creates all required topics with `--if-not-exists` |
| 7. Ent migrations | `migration.steps.ent` | Runs `/app/migrate` binary for ORM schema changes |
| 8. Seed data | `migration.steps.seed` | Optional seed data, disabled by default |

Topic creation and ClickHouse migrations are idempotent — safe on every upgrade.

---

## Kafka topics

| Topic | Purpose |
|-------|---------|
| `events` | Raw usage events from API |
| `events_lazy` | Events on the lazy processing path |
| `events_post_processing` | Post-processed event queue |
| `events_post_processing_backfill` | Backfill queue |
| `system_events` | Webhook delivery events |

`autoCreateTopicsEnable` is deliberately `false` on the broker. All topics are created explicitly by the migration job so partition counts and replication factors are always under your control.

---

## Auth providers

```yaml
# Built-in API key auth (default)
auth:
  provider: flexprice
  secret: yourjwtsecret
  apiKey:
    header: x-api-key
```

```yaml
# Supabase
auth:
  provider: supabase
  supabase:
    baseUrl: https://yourproject.supabase.co
    serviceKey: yourservicekey
```

---

## Optional integrations

```yaml
sentry:
  enabled: true
  dsn: https://...@sentry.io/...
  environment: production

pyroscope:
  enabled: true
  serverAddress: https://pyroscope.example.com

s3:
  enabled: true
  region: us-west-2
  invoice:
    bucket: my-flexprice-invoices

email:
  enabled: true
  resendApiKey: re_...
  fromAddress: billing@yourcompany.com

webhook:
  svixConfig:
    enabled: true
    authToken: yoursvixtoken
```

---

## Repository layout

```
helm/flexprice/
├── Chart.yaml              # metadata + subchart dependencies
├── values.yaml             # all defaults with inline comments
├── README.md               # this file
└── templates/
    ├── _helpers.tpl        # service address resolution (edit here, not in each template)
    ├── NOTES.txt
    ├── app/                # the three Go services
    │   ├── configmap.yaml
    │   ├── secret.yaml
    │   ├── serviceaccount.yaml
    │   ├── deployment-api.yaml
    │   ├── deployment-consumer.yaml
    │   ├── deployment-worker.yaml
    │   ├── service.yaml
    │   └── ingress.yaml
    ├── infra/              # fallback internal infra (used when subcharts are disabled)
    │   ├── clickhouse.yaml   # always rendered (no subchart for ClickHouse)
    │   ├── postgres.yaml     # only rendered when postgresql.enabled=false AND external=false
    │   ├── kafka.yaml        # only rendered when kafka.enabled=false AND external=false
    │   ├── redis.yaml        # only rendered when redis.enabled=false AND external=false
    │   └── temporal.yaml     # only rendered when temporal.enabled=false AND external=false
    ├── jobs/
    │   └── migration.yaml  # pre-install/pre-upgrade hook
    ├── autoscaling/
    │   ├── hpa-api.yaml
    │   ├── hpa-consumer.yaml
    │   └── hpa-worker.yaml
    └── reliability/
        └── pdb-api.yaml    # ensures at least 1 API pod during node drain
```

### How address resolution works

`_helpers.tpl` defines one named template per infrastructure service. Every other template calls these — nothing hardcodes a hostname:

| Template | Subchart mode | External mode |
|----------|--------------|---------------|
| `flexprice.postgresHost` | `<release>-postgresql` | `postgres.host` |
| `flexprice.postgresPort` | `5432` | `postgres.port` |
| `flexprice.kafkaBrokers` | `<release>-kafka:9092` | `kafka.brokers` joined |
| `flexprice.redisHost` | `<release>-redis-master` | `redis.host` |
| `flexprice.redisPort` | `6379` | `redis.port` |
| `flexprice.clickhouseAddress` | `<release>-clickhouse:9000` | `clickhouse.address` |
| `flexprice.temporalAddress` | `<release>-temporal-frontend:7233` | `temporal.address` |

To switch from internal to external for any component, flip two flags — no template changes needed.

---

## Provisioning Script

[`../provision.sh`](../provision.sh) `--mode prod` provisions the full cluster in the correct order. It handles the dependency chain that Helm hooks alone cannot guarantee on a cold cluster.

### Running order

| Step | What happens | How it waits |
|------|-------------|--------------|
| 1 | Create namespace + write K8s Secret | `kubectl apply` (idempotent) |
| 2 | Deploy infra only (apps + migration disabled) | `kubectl rollout status statefulset/...` |
| 3 | Ping each database | psql `SELECT 1`, ClickHouse `/ping`, Redis `PING`, `nc -z` for Kafka |
| 4 | Enable migration job (apps still off) | `helm --wait` blocks until pre-upgrade hook job completes |
| 5 | Enable app deployments, ingress off | `kubectl rollout status deployment/...` + port-forward health check |
| 6 | Enable ingress | `helm --wait` |
| 7 | External health check via `INGRESS_HOST` | 24 × 5s retries |

### Usage

```bash
# Required secrets
export POSTGRES_PASSWORD=...
export CLICKHOUSE_PASSWORD=...
export AUTH_SECRET=...           # JWT signing key
export ENCRYPTION_KEY=...        # secrets encryption key

# Optional
export REDIS_PASSWORD=...
export KAFKA_SASL_PASSWORD=...
export INGRESS_HOST=api.your-domain.com

# Run
./helm/provision.sh --mode prod \
  --release flexprice \
  --namespace flexprice \
  --values ./helm/flexprice/values.yaml

# Dry-run (prints commands, executes nothing)
./helm/provision.sh --mode prod --dry-run

# Upgrade only — skip infra deploy, still pings and re-runs migrations
./helm/provision.sh --mode prod --skip-infra
```

### Why not rely solely on the migration hook?

The migration job is a `pre-install`/`pre-upgrade` Helm hook. On a cold cluster, Kubernetes creates all resources in parallel — the migration pod and the database StatefulSets race each other. The migration's init containers retry for ~2 minutes, which is usually enough, but not guaranteed.

The provisioning script eliminates this race by:
1. Deploying infra first and waiting for `rollout status` before proceeding
2. Confirming each database responds to a real query (not just a port check)
3. Only then running the migration helm upgrade

### Secrets design

Passwords are injected once in Step 1 as a Kubernetes Secret (`<release>-secrets`). The Helm chart reads them via `secretKeyRef` — passwords never need to appear in `values.yaml` in production. The provisioning script takes passwords from environment variables so nothing sensitive touches disk or version control.

---

## Custom labels

The chart applies labels at three scopes. All default to `{}`, so the rendered
output with default values is unchanged from chart 1.1.0.

| Value | Applies to |
|---|---|
| `labels` | Every object this chart renders itself — app workloads, in-cluster ClickHouse/Kafka/Redis, the migration and bootstrap Jobs |
| `podLabels` | Every FlexPrice pod (api, consumer, worker, frontend) |
| `<component>.labels` | That component's objects — Deployment, Service, HPA, PDB, Ingress, ServiceAccount |
| `<component>.podLabels` | That component's pods only |

`<component>` is one of `api`, `consumer`, `worker`, `frontend`. Per-component
values merge on top of the global ones and win on key collisions.

Resources created by the bundled **subcharts** (Bitnami PostgreSQL, Kafka, Redis
and Temporal) are outside this chart's templates, so `labels` does not reach
them. Use each subchart's own mechanism instead — for the Bitnami charts that is
`postgresql.commonLabels`, `kafka.commonLabels`, and so on.

The common case is tagging pods for a log shipper (Filebeat/ELK, Fluent Bit,
Datadog), all of which enrich log records from pod metadata:

```yaml
# Everything lands in one index...
podLabels:
  logging.company.io/index: flexprice

# ...except the API, which gets its own.
api:
  podLabels:
    logging.company.io/index: flexprice-api
  labels:
    company.io/tier: edge
```

### Reserved keys

`app.kubernetes.io/name`, `app.kubernetes.io/instance`, and
`app.kubernetes.io/component` are owned by the chart and cannot be set through
`labels` or `podLabels`. The chart emits them last, so a value supplied for one
of these keys is silently discarded. This is deliberate: overriding them on a pod
would leave it unmatched by its own Deployment selector, Service, PDB, and
NetworkPolicy.

### Selectors are never touched

These labels are deliberately excluded from `spec.selector.matchLabels` on
Deployments and from Service `spec.selector`. Deployment selectors are immutable
in the Kubernetes API: if a user-supplied label ended up there, the next
`helm upgrade` would fail with `field is immutable` and the release would need to
be deleted and reinstalled. Object labels and pod labels are both mutable —
changing `podLabels` triggers an ordinary rolling update.

---

## Node groups (EKS)

This Helm chart deploys workloads onto existing nodes — it does **not** create node groups. Node groups are AWS EC2 Auto Scaling Groups registered with EKS and must be provisioned before `helm install`.

### Recommended node group layout for production

| Node group | Instance type | Purpose |
|------------|--------------|---------|
| `flexprice-app` | `t3.large` (2 vCPU, 8 GB) | api, consumer, worker pods |
| `flexprice-infra` | `r6g.large` (2 vCPU, 16 GB) | PostgreSQL, Redis, ClickHouse StatefulSets (memory-heavy) |
| `flexprice-kafka` | `m6i.large` (2 vCPU, 8 GB) | Kafka controller + broker StatefulSets (I/O-heavy) |

A single `general` node group works fine for development.

### Provision node groups with eksctl

```bash
eksctl create nodegroup \
  --cluster  my-eks-cluster \
  --region   ap-south-1 \
  --name     flexprice-app \
  --node-type t3.large \
  --nodes-min 2 \
  --nodes-max 6 \
  --managed

eksctl create nodegroup \
  --cluster  my-eks-cluster \
  --region   ap-south-1 \
  --name     flexprice-infra \
  --node-type r6g.large \
  --nodes-min 1 \
  --nodes-max 3 \
  --managed \
  --node-labels role=infra \
  --node-taints dedicated=infra:NoSchedule
```

EKS automatically labels every node with `eks.amazonaws.com/nodegroup: <name>`.

### Pin pods to node groups via values.yaml

Use `nodeSelector` to target a specific node group. Set it globally (all pods) or per component (api/consumer/worker independently):

```yaml
# Pin all FlexPrice app pods to the flexprice-app node group
nodeSelector:
  eks.amazonaws.com/nodegroup: flexprice-app

# Or pin each component to a different node group
api:
  nodeSelector:
    eks.amazonaws.com/nodegroup: flexprice-app

consumer:
  nodeSelector:
    eks.amazonaws.com/nodegroup: flexprice-app

worker:
  nodeSelector:
    eks.amazonaws.com/nodegroup: flexprice-app

# Pin ClickHouse StatefulSet to infra nodes
clickhouse:
  standalone:
    nodeSelector:
      eks.amazonaws.com/nodegroup: flexprice-infra
    tolerations:
      - key: dedicated
        operator: Equal
        value: infra
        effect: NoSchedule
```

### Spread pods across Availability Zones

For HA, use `affinity` to prefer different AZs:

```yaml
api:
  affinity:
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            labelSelector:
              matchLabels:
                app.kubernetes.io/name: flexprice
                app.kubernetes.io/component: api
            topologyKey: topology.kubernetes.io/zone
```

### Provision node groups with Terraform

If you manage infrastructure with Terraform, use the `aws_eks_node_group` resource:

```hcl
resource "aws_eks_node_group" "flexprice_app" {
  cluster_name    = aws_eks_cluster.main.name
  node_group_name = "flexprice-app"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = var.private_subnet_ids

  instance_types = ["t3.large"]

  scaling_config {
    desired_size = 2
    min_size     = 2
    max_size     = 6
  }

  labels = {
    role = "app"
  }
}
```

The chart's `nodeSelector` key `eks.amazonaws.com/nodegroup: flexprice-app` matches the node group name automatically — no additional label configuration needed.

### Worker GC memory budget

Enable `worker.gc.enabled` to calculate `GOMEMLIMIT` from
`worker.resources.limits.memory` at Helm render time. `worker.gc.memoryLimitRatio`
defaults to `0.8`; `worker.gc.gogc` defaults to `100`. Settings apply only to the
Temporal worker, and are disabled by default. A 1Gi limit produces an 858993459-byte
Go budget; changing the limit to 2Gi produces 1717986918 bytes automatically on
redeployment. This uses the hard limit, never the memory request.

The memory limit must be positive and use bytes, binary Ki/Mi/Gi/Ti/Pi/Ei, or decimal
k/M/G/T/P/E units. Missing limits, unsupported quantities, invalid ratios, and
conflicting global GC environment settings fail rendering. The ratio must be
strictly between zero and one. Go's limit is soft: live data and non-Go memory can
still cause OOMs. Disable `worker.gc.enabled` to remove these generated settings.
