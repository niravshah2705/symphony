#!/usr/bin/env bash
# clickhouse-syslogs.test.sh — helm-template assertions for the ClickHouse
# system-log / background-pool override added in 1.11.0.
#
# Run: bash templates/tests/clickhouse-syslogs.test.sh   (from the chart root)
# Run after helm dependency build; CHART_DIR may select a prepared chart copy.
set -euo pipefail
export CHART_DIR="${CHART_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
python3 - <<'PYTEST'
import os
import re
import subprocess
import xml.dom.minidom

base = [os.environ.get("HELM", "helm"), "template", "syslog-check", os.environ["CHART_DIR"],
        "--set", "secrets.existingSecret=syslog-check",
        "--show-only", "templates/infra/clickhouse.yaml"]


def render(*settings):
    args = base.copy()
    for setting in settings:
        args.extend(["--set", setting])
    return subprocess.run(args, capture_output=True, text=True)


def fragment(result):
    """The XML body of the rendered ConfigMap, or None if it was not rendered."""
    m = re.search(r"^\s*00-flexprice-system-logs\.xml: \|\n((?:[ ]{4}.*\n)+)", result.stdout, re.M)
    if not m:
        return None
    return "".join(line[4:] for line in m.group(1).splitlines(True))


def render_full(*settings):
    args = [os.environ.get("HELM", "helm"), "template", "syslog-check", os.environ["CHART_DIR"],
            "--set", "secrets.existingSecret=syslog-check"]
    for setting in settings:
        args.extend(["--set", setting])
    return subprocess.run(args, capture_output=True, text=True)


def children(xml_text):
    doc = xml.dom.minidom.parseString(xml_text)
    return {n.tagName: n for n in doc.documentElement.childNodes if n.nodeType == 1}


def without_comments(xml_text):
    """The explanatory comments in the fragment quote the inert syntax, so the
    "we did not write the inert syntax" checks must look at markup only."""
    return re.sub(r"<!--.*?-->", "", xml_text, flags=re.S)


# --- default standalone render -------------------------------------------------
result = render()
assert result.returncode == 0, result.stderr
xml_text = fragment(result)
assert xml_text is not None, "standalone mode must render the syslogs ConfigMap"
nodes = children(xml_text)
assert nodes["background_pool_size"].firstChild.data == "2"

# the whole point of the change: bounded retention, slow collection, sampling off
for table in ("metric_log", "asynchronous_metric_log", "text_log", "part_log"):
    assert table in nodes, table
    body = nodes[table].toxml()
    assert "toYYYYMMDD(event_date)" in body, table + " must partition daily"
    assert "INTERVAL 7 DAY DELETE" in body, table + " must carry the default TTL"
assert nodes["metric_log"].getElementsByTagName("collect_interval_milliseconds")
assert not nodes["asynchronous_metric_log"].getElementsByTagName("collect_interval_milliseconds"), \
    "SystemLog only reads collect_interval for metric_log and error_log"
assert nodes["text_log"].getElementsByTagName("level")[0].firstChild.data == "warning"
for removed in ("trace_log", "query_thread_log"):
    assert removed in nodes, removed
    assert nodes[removed].attributes.get("remove"), removed + " must use remove, not <enabled>"
markup = without_comments(xml_text)
assert "<enabled>" not in markup, "SystemLog reads no 'enabled' key: it would be inert"

# the pod must actually read it, and must roll when it changes
assert "name: syslog-check-flexprice-clickhouse-syslogs" in result.stdout
assert "subPath: 00-flexprice-system-logs.xml" in result.stdout, \
    "a directory mount would hide the image's docker_related_config.xml"
assert "checksum/clickhouse-syslogs:" in result.stdout
assert "syslogs-config" in result.stdout

# --- the sanityCheck invariant -------------------------------------------------
# MergeTreeSettings::sanityCheck throws at startup if any of these three exceeds
# background_pool_size * background_merges_mutations_concurrency_ratio.
defaults = {"number_of_free_entries_in_pool_to_execute_mutation": 20,
            "number_of_free_entries_in_pool_to_lower_max_size_of_merge": 8,
            "number_of_free_entries_in_pool_to_execute_optimize_entire_partition": 25}
for pool, ratio in [("1", "1"), ("2", "1"), ("4", "2"), ("8", "2"), ("16", "2"), ("64", "2")]:
    result = render("clickhouse.standalone.systemLogs.backgroundPoolSize=" + pool,
                    "clickhouse.standalone.systemLogs.mergesMutationsRatio=" + ratio)
    assert result.returncode == 0, (pool, ratio, result.stderr)
    nodes = children(fragment(result))
    assert int(nodes["background_pool_size"].firstChild.data) == int(pool)
    assert int(nodes["background_merges_mutations_concurrency_ratio"].firstChild.data) == int(ratio)
    merge_tree = nodes.get("merge_tree")
    emitted = {}
    if merge_tree is not None:
        for key, default in defaults.items():
            found = merge_tree.getElementsByTagName(key)
            emitted[key] = int(found[0].firstChild.data) if found else default
    budget = int(pool) * int(ratio)
    for key, value in emitted.items():
        assert value <= budget, (pool, ratio, key, value, budget)
    if budget >= 25:
        assert merge_tree is None, "no clamp needed at or above the image defaults"
    print("PASS invariant pool=%s ratio=%s budget=%d" % (pool, ratio, budget))

# --- opt-outs ------------------------------------------------------------------
result = render("clickhouse.standalone.systemLogs.enabled=false")
assert result.returncode == 0, result.stderr
assert fragment(result) is None
for absent in ("syslogs", "checksum/clickhouse-syslogs", "syslogs-config"):
    assert absent not in result.stdout, absent
print("PASS enabled=false renders nothing")

result = render("clickhouse.standalone.systemLogs.retentionDays=0")
assert result.returncode == 0, result.stderr
assert "<ttl>" not in fragment(result), "retentionDays=0 must omit the TTL clause, not emit INTERVAL 0 DAY"
print("PASS retentionDays=0")

result = render("clickhouse.standalone.systemLogs.querySampling=true")
assert result.returncode == 0, result.stderr
nodes = children(fragment(result))
assert "trace_log" not in nodes and "query_thread_log" not in nodes
print("PASS querySampling=true keeps the sampling tables")

# --- invalid input fails with an actionable message ----------------------------
for setting in ["clickhouse.standalone.systemLogs.backgroundPoolSize=0",
                "clickhouse.standalone.systemLogs.mergesMutationsRatio=0",
                "clickhouse.standalone.systemLogs.retentionDays=-1",
                "clickhouse.standalone.systemLogs.metricsIntervalMs=500",
                "clickhouse.standalone.systemLogs.textLogLevel=verbose"]:
    result = render(setting)
    assert result.returncode != 0 and "clickhouse.standalone.systemLogs" in result.stderr, \
        (setting, result.stderr)
    print("PASS rejected", setting)

# --- altinity mode -------------------------------------------------------------
result = render("clickhouse.mode=altinity")
assert result.returncode == 0, result.stderr
assert fragment(result) is None, "the standalone ConfigMap must not leak into altinity mode"
assert "syslogs-config" not in result.stdout
chi = without_comments(result.stdout)
assert 'remove="1"' in chi and chi.count('remove="1"') == 2, \
    'trace_log and query_thread_log must use remove, not an inert <enabled> child'
assert "<enabled>" not in chi
# backgroundPoolSize 8 x backgroundPoolRatio 2 = 16 budget: the 20/25 defaults are
# fatal at that budget, so the clamp must appear inside merge_tree.
mt = re.search(r"<merge_tree>\n((?: {12}.*\n)+) {10}</merge_tree>", chi)
assert mt, "altinity merge_tree must carry the sanityCheck clamp"
body = mt.group(1)
for key, default in defaults.items():
    found = re.search(r"<%s>(\d+)</%s>" % (key, key), body)
    assert found, key
    value = int(found.group(1))
    assert value <= 16, (key, value)
    if default > 16:
        assert value < default, key + " must be clamped below its fatal default"
assert "<background_merges_mutations_concurrency_ratio>2</" in chi
print("PASS altinity renders the clamp and remove=")

# --- external mode stays empty -------------------------------------------------
# No --show-only: external renders nothing from this file, which helm reports as
# "could not find template" rather than as an empty document.
result = render_full("clickhouse.mode=external", "clickhouse.address=ch.example.com:9000")
assert result.returncode == 0, result.stderr
# Only ClickHouse objects are in scope: the rest of the chart still renders its own
# ConfigMaps and the enabled subcharts render their own StatefulSets.
for absent in ("name: syslog-check-flexprice-clickhouse", "-clickhouse-syslogs",
               "kind: ClickHouseInstallation"):
    assert absent not in result.stdout, absent
print("PASS external mode renders no ClickHouse objects")

print("ClickHouse system-log rendering checks passed")
PYTEST
