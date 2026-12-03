#!/usr/bin/env bash
# infra-probes.test.sh — helm-template assertions for .Values.infra.probes.
#
# These two fields used to be literals in templates/infra/*.yaml while the local dev path
# widened them on the live objects out-of-band, so `helm upgrade` always re-rendered four
# StatefulSet pod templates and cold-started every database at once. The defaults below are
# the historical literals, asserted here so a future "tidy up" of values.yaml cannot quietly
# change what an upgrade does to a running cluster.
#
# Run: bash templates/tests/infra-probes.test.sh   (from the chart root)
# Run after helm dependency build; CHART_DIR may select a prepared chart copy.
set -euo pipefail
export CHART_DIR="${CHART_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
python3 - <<'PYTEST'
import os
import re
import subprocess

RELEASE = "probe-check"
# service -> probe -> the fields the chart emitted before infra.probes existed. A key that is
# absent here is a key the chart does not set, and must stay absent at the defaults.
DEFAULTS = {
    "postgres": {
        "livenessProbe": {"timeoutSeconds": "5", "failureThreshold": "3"},
        "readinessProbe": {"timeoutSeconds": "3", "failureThreshold": "3"},
    },
    "kafka": {
        "livenessProbe": {"timeoutSeconds": "10", "failureThreshold": "3"},
        "readinessProbe": {"timeoutSeconds": "10", "failureThreshold": "5"},
        "startupProbe": {"timeoutSeconds": "5", "failureThreshold": "30"},
    },
    "redis": {
        "livenessProbe": {"timeoutSeconds": "5", "failureThreshold": "3"},
        "readinessProbe": {"timeoutSeconds": "3", "failureThreshold": "3"},
    },
    "clickhouse": {
        # The chart set no timeoutSeconds here, so the kubelet's 1 s default applied.
        "livenessProbe": {"timeoutSeconds": None, "failureThreshold": "5"},
        "readinessProbe": {"timeoutSeconds": None, "failureThreshold": "3"},
    },
}


def render(*settings):
    args = [os.environ.get("HELM", "helm"), "template", RELEASE, os.environ["CHART_DIR"],
            "-n", "flexprice",
            "--set", "secrets.existingSecret=" + RELEASE]
    for setting in settings:
        args.extend(["--set", setting])
    return subprocess.run(args, capture_output=True, text=True)


def statefulset(documents, service):
    for d in documents:
        if re.search(r"^kind: StatefulSet", d, re.M):
            name = re.search(r"^  name: (\S+)", d, re.M)
            if name and name.group(1).endswith("-flexprice-" + service):
                return d
    raise AssertionError("no StatefulSet named flexprice-%s" % service)


def probes(result):
    """service -> probe -> {field: value}, for the four bundled databases."""
    documents = result.stdout.split("\n---\n")
    found = {}
    for service in DEFAULTS:
        doc = statefulset(documents, service)
        per_service = {}
        for m in re.finditer(r"^(\s*)(livenessProbe|readinessProbe|startupProbe):", doc, re.M):
            indent, kind = len(m.group(1)), m.group(2)
            fields = {}
            for line in doc[m.end():].splitlines():
                if not line.strip():
                    continue
                if len(line) - len(line.lstrip()) <= indent:
                    break
                f = re.match(r"\s*(\w+):\s*(\S+)", line)
                if f:
                    fields[f.group(1)] = f.group(2)
            per_service[kind] = fields
        found[service] = per_service
    return found


def assert_timings(actual, expected, what):
    for probe, fields in expected.items():
        assert probe in actual, "%s: %s is missing" % (what, probe)
        for field, want in fields.items():
            if want is None:
                assert field not in actual[probe], \
                    "%s: %s must omit %s at the default (got %s)" % (
                        what, probe, field, actual[probe][field])
            else:
                assert actual[probe].get(field) == want, \
                    "%s: %s %s expected %s, got %s" % (
                        what, probe, field, want, actual[probe].get(field))


# --- defaults reproduce the literals the chart used to hardcode -----------------
result = render()
assert result.returncode == 0, result.stderr
rendered = probes(result)
for service, expected in DEFAULTS.items():
    assert_timings(rendered[service], expected, "defaults for %s" % service)
print("PASS defaults equal the pre-refactor literals for all four databases")

# --- widening via values reaches one probe and nothing else ---------------------
result = render("infra.probes.postgres.liveness.timeoutSeconds=20",
                "infra.probes.postgres.liveness.failureThreshold=6")
assert result.returncode == 0, result.stderr
widened = probes(result)
assert widened["postgres"]["livenessProbe"]["timeoutSeconds"] == "20"
assert widened["postgres"]["livenessProbe"]["failureThreshold"] == "6"
# Same STS, other probe; and every other service: three places a values key could leak.
for field in ("timeoutSeconds", "failureThreshold"):
    assert widened["postgres"]["readinessProbe"][field] == \
        rendered["postgres"]["readinessProbe"][field], "leaked into postgres readiness"
for service in ("kafka", "redis", "clickhouse"):
    for probe in DEFAULTS[service]:
        for field in ("timeoutSeconds", "failureThreshold"):
            assert widened[service][probe].get(field) == \
                rendered[service][probe].get(field), "leaked into %s %s" % (service, probe)
print("PASS postgres.liveness widens alone")

# --- timeoutSeconds 0 means omit, and a positive number means emit --------------
result = render("infra.probes.clickhouse.liveness.timeoutSeconds=15",
                "infra.probes.clickhouse.startup.failureThreshold=1")
assert result.returncode == 0, result.stderr
ch = probes(result)["clickhouse"]
assert ch["livenessProbe"]["timeoutSeconds"] == "15", "a positive timeout must be emitted"
assert ch["readinessProbe"].get("timeoutSeconds") is None, "readiness keeps the omitted default"
print("PASS clickhouse timeoutSeconds toggles between omitted and emitted")

# --- kafka startup is its own knob ---------------------------------------------
result = render("infra.probes.kafka.startup.failureThreshold=60")
assert result.returncode == 0, result.stderr
k = probes(result)["kafka"]
assert k["startupProbe"]["failureThreshold"] == "60"
assert k["livenessProbe"]["failureThreshold"] == "3", "startup must not widen liveness"
assert k["startupProbe"]["periodSeconds"] == \
    rendered["kafka"]["startupProbe"]["periodSeconds"], \
    "periodSeconds is not a values key: the chart's choice must survive"
print("PASS kafka startup widens without touching period or liveness")

# --- only the two fields are exposed -------------------------------------------
# periodSeconds, initialDelaySeconds, successThreshold and the probe commands stay in the
# templates: the chart chose them and a values key for each would be a second way to make
# the same mistake. A key the helper does not read must therefore not reach the render.
result = render("infra.probes.postgres.liveness.periodSeconds=99",
                "infra.probes.kafka.readiness.initialDelaySeconds=99")
assert result.returncode == 0, result.stderr
untouched = probes(result)
assert untouched["postgres"]["livenessProbe"]["periodSeconds"] == \
    rendered["postgres"]["livenessProbe"]["periodSeconds"], "periodSeconds leaked into the render"
assert untouched["kafka"]["readinessProbe"]["initialDelaySeconds"] == \
    rendered["kafka"]["readinessProbe"]["initialDelaySeconds"], "initialDelaySeconds leaked"
for service, probeset in DEFAULTS.items():
    assert_timings(untouched[service], {p: {"failureThreshold": v["failureThreshold"]}
                                        for p, v in probeset.items()},
                   "%s after unknown keys" % service)
assert "startupProbe" not in rendered["postgres"], "postgres has no startup probe to widen"
assert "startupProbe" not in rendered["redis"], "redis has no startup probe to widen"
assert "startupProbe" not in rendered["clickhouse"], "clickhouse has no startup probe to widen"
print("PASS period/initialDelay stay with the templates")

# --- invalid input fails with an actionable message ----------------------------
for setting, needle in [
        ("infra.probes.redis.liveness.failureThreshold=0", "must be >= 1"),
        ("infra.probes.redis.liveness.timeoutSeconds=-1", "must be >= 0"),
        ("infra.probes.kafka.readiness.failureThreshold=-3", "must be >= 1"),
        ("infra=null", "is missing — restore the `infra` block from values.yaml"),
        ("infra.probes.mystery.timeoutSeconds=5", "names no bundled infrastructure"),
]:
    result = render(setting)
    assert result.returncode != 0, setting
    assert "infra.probes" in result.stderr, (setting, result.stderr)
    assert needle in result.stderr, (setting, needle, result.stderr)
    print("PASS rejected %s" % setting)

print("infra.probes rendering checks passed")
PYTEST
