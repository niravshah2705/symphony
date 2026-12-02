#!/usr/bin/env bash
# clickhouse-syslogs-live.test.sh — boots a real ClickHouse 24.9 with the rendered
# system-log override and asserts the server accepts it and creates the tables as intended.
#
# Why this exists next to clickhouse-syslogs.test.sh rather than being covered by it:
# that file is a `helm template` test, and a render test cannot see this class of bug.
# ClickHouse validates partition_by / ttl against the table's <engine> only while loading
# metadata at startup, and refuses to boot when they collide: Code: 36 BAD_ARGUMENTS,
# "If 'engine' is specified for system table, PARTITION BY parameters should be specified
# directly inside 'engine'". 24 render assertions passed on XML that did exactly that, and
# the pod CrashLooped. So: render tests prove what we asked for, this proves the server
# agrees. It also asserts the resulting PARTITION BY / TTL, because ClickHouse silently
# keeps an existing table's definition when only the columns match.
#
# Run: bash templates/tests/clickhouse-syslogs-live.test.sh   (from the chart root)
# Requires docker. Exits 0 without running when docker is unavailable so it can be wired
# into a suite that also runs on machines without a daemon.
set -euo pipefail
export CHART_DIR="${CHART_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
export IMAGE="${CLICKHOUSE_TEST_IMAGE:-clickhouse/clickhouse-server:24.9-alpine}"

if ! docker info >/dev/null 2>&1; then
    echo "SKIP: no reachable docker daemon (set CLICKHOUSE_TEST_IMAGE to override the image)"
    exit 0
fi

python3 - <<'PYTEST'
import os
import re
import subprocess
import sys
import tempfile
import time

HELM = os.environ.get("HELM", "helm")
CHART = os.environ["CHART_DIR"]
IMAGE = os.environ["IMAGE"]
CONTAINER = "flexprice-syslogs-live-%d" % os.getpid()
FRAG_NAME = "00-flexprice-system-logs.xml"

# The five from 1.11.0 plus the four diagnostics logs from 1.12.0. opentelemetry_span_log
# keys on finish_date: it is the one table here whose timestamp column is not event_date.
TABLES = {
    "metric_log": "toYYYYMMDD(event_date)",
    "asynchronous_metric_log": "toYYYYMMDD(event_date)",
    "text_log": "toYYYYMMDD(event_date)",
    "part_log": "toYYYYMMDD(event_date)",
    "query_log": "toYYYYMMDD(event_date)",
    "error_log": "toYYYYMMDD(event_date)",
    "processors_profile_log": "toYYYYMMDD(event_date)",
    "asynchronous_insert_log": "toYYYYMMDD(event_date)",
    "opentelemetry_span_log": "toYYYYMMDD(finish_date)",
}


def sh(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw)


def fail(msg, detail=""):
    print("FAIL: " + msg)
    if detail:
        print(detail.strip()[-4000:])
    sys.exit(1)


rendered = sh([HELM, "template", "syslog-live", CHART,
               "--set", "secrets.existingSecret=syslog-live",
               "--show-only", "templates/infra/clickhouse.yaml"])
if rendered.returncode != 0:
    fail("helm template failed", rendered.stderr)

match = re.search(r"^\s*%s: \|\n((?:[ ]{4}.*\n)+)" % re.escape(FRAG_NAME),
                  rendered.stdout, re.M)
if not match:
    fail("the override was not rendered", rendered.stdout)
# ClickHouse config.d values must be namespaced exactly as the pod mounts them, or the
# server starts having ignored every key we set.
xml_text = "".join(line[4:] for line in match.group(1).splitlines(True))

tmp = tempfile.mkdtemp(prefix="flexprice-syslogs-")
frag = os.path.join(tmp, FRAG_NAME)
with open(frag, "w") as handle:
    handle.write(xml_text)

started = sh(["docker", "run", "-d", "--name", CONTAINER,
              "-e", "ACCEPT_EULA=Y",
              "--memory=1g", "--cpus=2",
              "-v", "%s:/etc/clickhouse-server/config.d/%s:ro" % (frag, FRAG_NAME),
              IMAGE])


def cleanup():
    sh(["docker", "rm", "-f", CONTAINER])
    subprocess.run(["rm", "-rf", tmp])


if started.returncode != 0:
    cleanup()
    fail("docker run failed", started.stderr)

deadline = time.time() + 180
ready = False
try:
    while time.time() < deadline:
        running = sh(["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER])
        if running.stdout.strip() != "true":
            exited = sh(["docker", "inspect", "-f", "{{.State.ExitCode}}", CONTAINER])
            logs = sh(["docker", "logs", CONTAINER])
            cleanup()
            fail("the server refused the rendered config (exit %s) — this is the class of "
                 "bug a render test cannot catch" % (exited.stdout.strip(),),
                 logs.stdout + logs.stderr)
        probe = sh(["docker", "exec", CONTAINER, "clickhouse-client", "--query", "SELECT 1"])
        if probe.returncode == 0:
            ready = True
            break
        time.sleep(2)
    if not ready:
        logs = sh(["docker", "logs", CONTAINER])
        fail("the server never became ready within 180 s", logs.stdout + logs.stderr)
    print("PASS: a real clickhouse-server:24.9 boots with the rendered override")

    # SystemLog creates the tables on the first flush, not at startup.
    flushed = sh(["docker", "exec", CONTAINER, "clickhouse-client",
                  "--query", "SYSTEM FLUSH LOGS"])
    if flushed.returncode != 0:
        fail("SYSTEM FLUSH LOGS failed", flushed.stderr)

    rows = sh(["docker", "exec", CONTAINER, "clickhouse-client", "--query",
               "SELECT name, partition_key, coalesce(extract(create_table_query, "
               "'TTL [^\\\\n]+'), '') FROM system.tables WHERE database = 'system' "
               "AND name IN %s FORMAT TSVRaw" % str(tuple(TABLES)).replace('"', "'")])
    if rows.returncode != 0:
        fail("querying system.tables failed", rows.stderr)
    seen = {}
    for line in rows.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) == 3:
            seen[parts[0]] = (parts[1], parts[2])

    orphans = sh(["docker", "exec", CONTAINER, "clickhouse-client", "--query",
                  "SELECT count() FROM system.tables WHERE database = 'system' "
                  "AND match(name, '_[0-9]+$')"])
    for table, want in TABLES.items():
        if table not in seen:
            fail("system.%s was never created" % table, str(sorted(seen)))
        partition, ttl = seen[table]
        if partition != want:
            fail("system.%s partitions by %r, expected %r" % (table, partition, want))
        if not ttl:
            fail("system.%s has no TTL — it would grow forever" % table)
    print("PASS: all %d tables are day-partitioned and carry a TTL" % len(TABLES))

    # Sampling off must actually stop the table, not merely write <enabled>0</enabled>.
    extra = sh(["docker", "exec", CONTAINER, "clickhouse-client", "--query",
                "SELECT name FROM system.tables WHERE database = 'system' "
                "AND name IN ('trace_log', 'query_thread_log') FORMAT TSVRaw"])
    if extra.stdout.strip():
        fail("remove=1 did not stop the sampling tables", extra.stdout)
    print("PASS: trace_log / query_thread_log are absent (remove=1 is honoured)")

    if orphans.returncode == 0 and orphans.stdout.strip() not in ("0", ""):
        fail("unexpected renamed orphans on a fresh install", orphans.stdout)
finally:
    cleanup()

print("ClickHouse system-log live acceptance checks passed")
PYTEST
