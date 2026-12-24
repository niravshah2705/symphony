#!/usr/bin/env python3
"""ARC-74 falsification probe: which cost levers the PINNED build actually implements.

Same discipline as `byok-probe.py`, whose docstring records that its first run answered one of
its own questions wrongly and the app was built on that answer for a day. ARC-74 adds four
features to the proxy every model call crosses, and `proxy_config` is validated at boot, so a
key this probe does not confirm is a crash-loop or a silently inert flag rather than an error
message. Re-run it after any image or chart bump.

WHAT THE DOCS GET WRONG ABOUT THE BUILD WE RUN, and what this probe exists to keep true:

 1. `litellm_settings.enable_anthropic_prompt_caching` — the tutorial's headline switch — CANNOT
    fire on this fleet. `supports_anthropic_cache_control` (llms/anthropic/common_utils.py)
    returns early unless `provider in ("anthropic","bedrock","vertex_ai","azure_ai")`, and every
    paid route here is `openrouter/...`. Gate A1 asserts that refusal so nobody re-adds the
    global flag expecting it to work; gate A2 asserts the thing that DOES work — an explicit
    `cache_control_injection_points` list, whose path (integrations/anthropic_cache_control_hook.py
    ::get_chat_completion_prompt) never consults the provider gate.

 2. OpenRouter wants the marker INSIDE content blocks, not on the message, and it only keeps it
    for model names in `CacheControlSupportedModels` (claude|gemini|minimax|glm|z-ai). So gate A3
    picks the test vehicle from that list among models OpenRouter currently serves for FREE,
    which is what makes the whole probe runnable without spending credits.

 3. The Headroom guardrail in this build takes `api_base, api_key, model, mode, default_on,
    unreachable_fallback, timeout, ccr_retrieval` — and NOT `compression_mode`. Its default
    timeout is 60s and its default `unreachable_fallback` is **fail_closed**, i.e. an unreachable
    sidecar fails the model call. Gate A7 proves both from the installed signatures instead of
    from the doc page, because a config key the model rejects is a boot failure and a default
    nobody read is a fleet-wide outage.

 4. Unknown guardrail `litellm_params` keys are silently DROPPED, not rejected (gate A6b). So a
    typo'd key — `compression_mode`, or `timeot: 3` — ships as an inert flag on a healthy pod.
    That inverts the usual risk: the boot validator catches a bad *structure* and nothing catches
    a bad *name*, so every key this probe lists is a key the config file is allowed to contain.

 5. Attaching a guardrail to a KEY is Enterprise; naming it in the request BODY is OSS (gates
    A7b/A7c). "Compression configurable per agent" therefore cannot be a `/key/generate` field on
    this build — it has to be a per-request `guardrails: [...]` the harness sends, or `default_on`
    with a per-request opt-out. Whatever the plan says about per-key attachment is void unless the
    licence changes.

 6. The complexity router is not usable as a runtime `/model/new` row on OSS: the create 500s AFTER
    saving the row, so the alias sits in the database absent from this pod's router and every call
    400s with `no healthy deployments` while `/model/info` never lists it either. Gate A5 therefore
    exercises the three `/auto_router/*` dry-run endpoints — free, no deployment, no reload — and the
    router itself ships as a STATIC `model_list` entry validated by `deploy/gcp/
    litellm-infra.test.js`, with models-only tiers so it spends none of the per-router OSS tuning
    allowances that `POST /auto_router/availability` reports.

 7. `model_max_budget` is Enterprise on this build (gate A10 refuses it by name), so the plan's
    stage-8 "per-model budget ceilings" cannot ship as written — the enforceable ceiling here is the
    team/key `max_budget` the fleet already sets. Gate A10 is written as a discovery gate, not an
    expectation: it passes when the build gives a definite answer either way, and only fails on an
    ambiguous one, so a falsified assumption shows up as information rather than as a permanently
    red script.

Nothing here spends real money: every upstream call goes to a `:free` OpenRouter slug, and
nothing here prints a credential — values are masked, and reads that could echo one are
compared for absence rather than dumped.

Objects it creates are all named `arc74-probe*` (no `-` inside an MCP server name: the proxy
rejects one, gate A8) and deleted in `cleanup()`, which works from the ids the create responses
returned as well as from `/model/info`, because a row that a create call saved but never loaded
is invisible to `/model/info` and would otherwise be left behind in the DB.

  python3 fleet-local/deploy/litellm/scripts/arc74-probe.py [--context kind-flexprice-local]
"""

import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

PREFIX = "arc74-probe"
MASTER_ALIAS = f"{PREFIX}-key"
results: list[tuple[str, str, str]] = []

# OpenRouter slugs worth trying, in order, for the marker and router gates. The names are chosen
# so `openrouter_model_supports_cache_control` matches (glm / z-ai / claude / gemini / minimax);
# a slug that has rotated out of the free tier simply fails its call and the next is tried.
CACHE_VEHICLES = [
    "openrouter/z-ai/glm-5.3:free",
    "openrouter/nvidia/nemotron-3.5-lightning:free",
    "openrouter/z-ai/glm-4.5-air:free",
]
# The exact config workstream B intends to put in `model_list`, written ONCE here so the probe
# validates the artifact that ships rather than a paraphrase of it. Three constraints the tutorial
# does not mention, all proven by gate A5 on this build:
#   * tier keys are written UPPERCASE because that is what the classifier emits. Validation does NOT
#     enforce it — a lowercase map validates and still routes (A5) — so this dict is the only place
#     the spelling is decided; do not let a values file invent a second one;
#   * tiers carry MODELS ONLY. `tier_boundaries`, `simple_keywords`, `token_thresholds`,
#     `dimension_weights` and friends each consume one of the single-per-router OSS allowances the
#     availability endpoint reports, so an "obvious" tune trades a licence allowance for a marginally
#     better boundary;
#   * a runtime `auto_router/complexity_router` row is not reachable: the create 500s after saving,
#     so the alias sits in the DB outside this pod's router and every call 400s on `no healthy
#     deployments`. The router therefore ships as a STATIC model_list entry, parity-pinned by
#     `deploy/gcp/litellm-infra.test.js`, and is tested here through the free dry-run endpoints.
ROUTER_TIERS = {
    "SIMPLE": "openrouter/nvidia/nemotron-3.5-lightning:free",
    "MEDIUM": "openrouter/z-ai/glm-4.5-air:free",
    "COMPLEX": "openrouter/z-ai/glm-5.3:free",
    "REASONING": "openrouter/z-ai/glm-5.3:free",
}
ROUTER_CONFIG = {
    "tiers": dict(ROUTER_TIERS),
    "classifier_type": "heuristic",
    "return_raw_model_name": True,
    "session_affinity": True,
}
# Two prompts whose heuristic scores are far apart. `test_routing` is a dry run: it costs nothing,
# creates nothing, and needs no deployment row, which is why it is the router's functional oracle.
ROUTER_PROBES = {
    "SIMPLE": "hi",
    "REASONING": (
        "Prove that a finitely generated torsion-free abelian group is free, then refactor the "
        "concurrent garbage collector that depends on it: design the write barrier, reason about "
        "the memory model, and enumerate the races this introduces across threads."
    ),
}


def record(gate: str, ok: bool | None, detail: str) -> bool:
    """ok=None is MANUAL: the probe could not decide, which is not a pass."""
    label = "PASS" if ok is True else ("MANUAL" if ok is None else "FAIL")
    results.append((gate, label, detail))
    print(f"[{label}] {gate}: {detail}", flush=True)
    return ok is True


def mask(value: str) -> str:
    return f"<{len(value)} chars {value[:6]}…>" if value else "<empty>"


def trimmed(value: object, n: int = 200) -> str:
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    return " ".join(text.split())[:n]


def pod_python(context: str, namespace: str, pod: str, source: str) -> tuple[int, str]:
    """Run python INSIDE the proxy container: the installed source is ground truth, the docs are not."""
    proc = subprocess.run(
        ["kubectl", "--context", context, "-n", namespace, "exec", "-i", pod, "--", "python3", "-"],
        input=source.encode(),
        capture_output=True,
        check=False,
    )
    return proc.returncode, (proc.stdout.decode("utf8", "replace") + proc.stderr.decode("utf8", "replace")).strip()


class Proxy:
    """Every method returns (status, body); `call_full` adds the response headers.

    A transport failure is the RESULT, not an exception: an unreachable upstream is exactly what a
    cost lever has to be survivable against, and a probe that crashes on one reports nothing."""

    def __init__(self, base: str, master_key: str) -> None:
        self.base = base
        self.master = master_key

    def call_full(self, method: str, path: str, body=None, token=None, timeout=120, headers=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            f"{self.base}{path}",
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {token or self.master}",
                "Content-Type": "application/json",
                **(headers or {}),
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                raw = res.read() or b"{}"
                try:
                    return res.status, json.loads(raw), dict(res.headers)
                except json.JSONDecodeError:
                    return res.status, {"raw": raw.decode("utf8", "replace")}, dict(res.headers)
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf8", "replace")
            try:
                return err.code, json.loads(raw), dict(err.headers)
            except json.JSONDecodeError:
                return err.code, {"raw": raw}, dict(err.headers)
        except Exception as err:
            return 0, {"raw": f"{type(err).__name__}: {err}"}, {}

    def call(self, method: str, path: str, body=None, token=None, timeout=120, headers=None):
        status, payload, _ = self.call_full(method, path, body, token, timeout, headers)
        return status, payload


def kubectl(context: str, *args: str) -> str:
    out = subprocess.run(["kubectl", "--context", context, *args], capture_output=True, check=False)
    return out.stdout.decode("utf8", "replace") if out.returncode == 0 else ""


def b64secret(context: str, namespace: str, name: str, key: str) -> str:
    raw = kubectl(context, "-n", namespace, "get", "secret", name, "-o", f"jsonpath={{.data.{key}}}")
    try:
        return base64.b64decode(raw).decode("utf8", "replace").strip() if raw else ""
    except Exception:
        return ""


def spend_row(context: str, namespace: str, db_pod: str, model_group: str) -> dict:
    """The proxy's own record of its last call for a model group, read through Postgres.

    Two facts the first run of this probe established, both of which decide how the feature gets
    verified, so they are pinned here rather than rediscovered by the next person:

    * `messages` is stored as `{}`. The logged request is NOT an observable — a verify script that
      greps it for `cache_control` reads an empty column and reports a false FAIL on a working
      feature.
    * the cache counters ARE here: `metadata.usage_object.prompt_tokens_details.{cached_tokens,
      cache_write_tokens, cache_creation_tokens}`, and they are what the *upstream* returned, not a
      proxy self-report. `metadata.routing_decision` likewise carries the router's tier verdict.
      This is the end-to-end evidence the whole plan needed.

    The password is passed as the child's environment through `env`, never printed, never in a
    manifest, never in a log line."""
    query = (
        "SELECT json_build_object("
        "'status', status, 'model', model, 'model_group', model_group, "
        "'prompt_tokens', prompt_tokens, 'completion_tokens', completion_tokens, "
        "'cache', metadata::jsonb -> 'usage_object' -> 'prompt_tokens_details', "
        "'routing', metadata::jsonb -> 'routing_decision') "
        'FROM "LiteLLM_SpendLogs" '
        f"WHERE model_group = '{model_group}' ORDER BY \"startTime\" DESC LIMIT 1;"
    )
    proc = subprocess.run(
        [
            "kubectl", "--context", context, "-n", namespace, "exec", "-i", db_pod, "--",
            "env", f"PGPASSWORD={os.environ.get('ARC74_PGPASSWORD', '')}",
            "psql", "-U", "flexprice", "-d", "litellm", "-Atc", query,
        ],
        capture_output=True,
        check=False,
    )
    raw = proc.stdout.decode("utf8", "replace").strip()
    try:
        return json.loads(raw)
    except Exception:
        return {"raw": " ".join((raw or proc.stderr.decode("utf8", "replace")).split())[:200]}


def parse_sse_json(body: dict):
    """An MCP streamable-HTTP reply is `text/event-stream`, so the JSON sits behind `data:` lines.

    `Proxy.call_full` already tried `json.loads` on the whole payload and fell back to `{"raw": …}`,
    which is the shape this unwraps. Returns the last decodable frame."""
    payload = body
    raw = body.get("raw") if isinstance(body, dict) else None
    if raw:
        for line in str(raw).splitlines():
            if line.startswith("data:"):
                try:
                    payload = json.loads(line[5:].strip())
                except Exception:
                    pass
    return payload if isinstance(payload, dict) else {}


# Runs as a heredoc INSIDE the proxy pod, so it needs nothing but the stdlib and it sees the same
# network the gateway does. This is the control for gate A8b: a server that answers tools/list
# directly but not through the proxy is a proxy limitation, and that distinction is what decides
# whether workstream D ships.
MCP_DIRECT_PROBE = "\n".join(
    [
        "import json, urllib.request, urllib.error, sys",
        "url = sys.argv[1]",
        "sess = ''",
        "def rpc(method, params=None, mid=1, notify=False):",
        "    global sess",
        "    body = {'jsonrpc': '2.0', 'method': method}",
        "    if not notify:",
        "        body['id'] = mid",
        "    if params is not None:",
        "        body['params'] = params",
        "    req = urllib.request.Request(url, data=json.dumps(body).encode(), method='POST', headers={",
        "        'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',",
        "        'MCP-Protocol-Version': '2025-03-26', **({'mcp-session-id': sess} if sess else {})})",
        "    try:",
        "        with urllib.request.urlopen(req, timeout=25) as r:",
        "            sid = r.headers.get('mcp-session-id') or ''",
        "            if sid:",
        "                sess = sid",
        "            txt = r.read().decode('utf8', 'replace')",
        "    except Exception as e:",
        "        return {'error': type(e).__name__ + ': ' + str(e)[:120]}",
        "    for line in txt.splitlines():",
        "        if line.startswith('data:'):",
        "            try:",
        "                return json.loads(line[5:].strip())",
        "            except Exception:",
        "                pass",
        "    try:",
        "        return json.loads(txt) if txt.strip() else {}",
        "    except Exception:",
        "        return {'raw': txt[:160]}",
        "init = rpc('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {},",
        "                          'clientInfo': {'name': 'arc74-probe', 'version': '0'}})",
        "rpc('notifications/initialized', notify=True)",
        "tools = rpc('tools/list', {}, mid=2)",
        "names = [t.get('name') for t in ((tools.get('result') or {}).get('tools') or [])]",
        "print('SERVER', (init.get('result') or {}).get('serverInfo'))",
        "print('NAMES', json.dumps(names)[:400])",
        "print('ERR', json.dumps(init.get('error') or tools.get('error') or init.get('raw') or tools.get('raw') or '')[:200])",
    ]
)


def mcp_direct_tools(context: str, namespace: str, pod: str, url: str) -> dict:
    proc = subprocess.run(
        ["kubectl", "--context", context, "-n", namespace, "exec", "-i", pod, "--", "python3", "-", url],
        input=MCP_DIRECT_PROBE.encode(),
        capture_output=True,
        check=False,
    )
    text = proc.stdout.decode("utf8", "replace")
    got = {p.split(" ", 1)[0]: p.split(" ", 1)[1] for p in text.splitlines() if " " in p}
    try:
        names = json.loads(got.get("NAMES", "[]"))
    except Exception:
        names = []
    return {"names": names, "server": got.get("SERVER", ""), "error": got.get("ERR", ""), "rc": proc.returncode}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--context", default="kind-flexprice-local")
    ap.add_argument("--namespace", default="litellm")
    ap.add_argument("--db-namespace", default="flexprice")
    ap.add_argument("--db-pod", default="flexprice-postgres-0")
    ap.add_argument("--mcp-url", default="http://webfetch.kagent.svc.cluster.local:8087/mcp")
    ap.add_argument("--mcp-name", default="arc74probemcp")
    ap.add_argument("--port", type=int, default=4200)
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    if not shutil.which("kubectl"):
        print("kubectl not found", file=sys.stderr)
        return 2
    master = b64secret(args.context, args.namespace, "litellm-masterkey", "masterkey")
    if not master:
        print("could not read litellm-masterkey", file=sys.stderr)
        return 2
    os.environ["ARC74_PGPASSWORD"] = b64secret(args.context, args.db_namespace, "flexprice-postgresql", "password")
    pod_rows = kubectl(args.context, "-n", args.namespace, "get", "pod", "-l", "app.kubernetes.io/name=litellm", "-o", "json")
    try:
        pod = next(
            p["metadata"]["name"]
            for p in json.loads(pod_rows).get("items", [])
            if p.get("status", {}).get("phase") == "Running"
        )
    except StopIteration:
        print("no Running litellm pod", file=sys.stderr)
        return 2

    fwd = subprocess.Popen(
        ["kubectl", "--context", args.context, "-n", args.namespace, "port-forward", "svc/litellm", f"{args.port}:4000"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    proxy = Proxy(f"http://127.0.0.1:{args.port}", master)
    # Ids, not names: `/model/delete` takes the deployment id, and the only ids that are certain to
    # exist are the ones the create responses returned — a row the proxy saved but never loaded into
    # its router is absent from `/model/info` and would be left in the database forever. That exact
    # leak happened on the first run of this probe.
    created_model_ids: list[str] = []
    created_keys: list[str] = []
    created_guardrails: list[str] = []
    created_mcp: list[str] = []
    probe_names = (MASTER_ALIAS, f"{PREFIX}-guard-key", f"{PREFIX}-mcp-key", f"{PREFIX}-req-key")
    try:
        for _ in range(30):
            if proxy.call("GET", "/health/liveliness")[0] in (200, 401):
                break
            time.sleep(1)
        print(f"pod={pod}; proxy reachable on {args.port}", flush=True)

        # Sweep first, not only at the end. `POST /guardrails` fails on a unique constraint and
        # `/model/new` on a duplicate alias, so one crashed run wedges the next one's gates on an
        # error that looks like a build limitation rather than leftover state.
        _, prior = proxy.call("GET", "/v2/guardrails/list")
        for row in (prior or {}).get("guardrails", []) if isinstance(prior, dict) else []:
            if (row.get("guardrail_name") or "").replace("_", "-").startswith(PREFIX):
                proxy.call("DELETE", f"/guardrails/{row.get('guardrail_id')}")
        _, prior_models = proxy.call("GET", "/model/info?page_size=500")
        for entry in (prior_models or {}).get("data") or []:
            if (entry.get("model_name") or "").replace("_", "-").startswith(PREFIX):
                mid = (entry.get("model_info") or {}).get("id")
                if mid:
                    proxy.call("POST", "/model/delete", {"id": mid})
        _, prior_mcp = proxy.call("GET", "/v1/mcp/server")
        for server in prior_mcp if isinstance(prior_mcp, list) else (prior_mcp or {}).get("servers") or []:
            if str(server.get("name") or server.get("server_name") or server.get("alias") or "").replace("_", "-").replace("-", "").startswith(PREFIX.replace("-", "")):
                proxy.call("DELETE", f"/v1/mcp/server/{server.get('server_id') or server.get('id')}")

        # --- A0: the IMAGE, not the chart, carries these features -------------------------
        code, out = pod_python(
            args.context,
            args.namespace,
            pod,
            "import importlib.metadata as m; print(m.version('litellm'))",
        )
        version = out.strip().splitlines()[-1] if out else ""
        parts = tuple(int(x) for x in re.findall(r"\d+", version)[:3])
        record(
            "A0 proxy version supports the levers",
            code == 0 and parts >= (1, 94, 0),
            f"litellm={version} (auto router needs >=1.94.0; per-hop compression >=1.101.0; chart pin 1.109.1 is unrelated)",
        )

        # --- A0b: the modules are importable in THIS build ---------------------------------
        code, out = pod_python(
            args.context,
            args.namespace,
            pod,
            "\n".join(
                [
                    "from litellm.types.guardrails import SupportedGuardrailIntegrations as S",
                    "from typing import get_type_hints",
                    "from litellm.types.object_permission import ObjectPermissionDict as O",
                    "from litellm.router_strategy.complexity_router.config import ComplexityRouterConfig as C",
                    "from litellm.router_strategy.complexity_router.complexity_router import ComplexityRouter",
                    "print('headroom', 'headroom' in [e.value for e in S])",
                    "print('toolsearch', 'mcp_tool_search_enabled' in get_type_hints(O))",
                    "print('heur', C.model_fields['classifier_type'].default)",
                    "print('raw', C.model_fields['return_raw_model_name'].default)",
                    "print('aff', C.model_fields['session_affinity'].default)",
                ]
            ),
        )
        facts = dict(
            line.split(" ", 1) for line in out.splitlines() if " " in line and len(line.split(" ", 1)) == 2
        )
        record(
            "A0b headroom + tool search + heuristic router present",
            facts.get("headroom") == "True" and facts.get("toolsearch") == "True" and facts.get("heur") == "heuristic",
            f"{facts} (a missing module here means the lever is Enterprise or newer than the pinned image)",
        )

        # --- A1: the documented global switch is dead on an openrouter leg ------------------
        code, out = pod_python(
            args.context,
            args.namespace,
            pod,
            "\n".join(
                [
                    "from litellm.llms.anthropic.common_utils import supports_anthropic_cache_control as s",
                    "from litellm.llms.openrouter.chat.transformation import openrouter_model_supports_cache_control as o",
                    "print('openrouter_leg', s('openrouter/anthropic/claude-sonnet-4.6', 'openrouter'))",
                    "print('native_leg', s('anthropic/claude-sonnet-4.6', 'anthropic'))",
                    "print('keeps_markers', o('openrouter/z-ai/glm-5.3:free'), o('openrouter/nvidia/nemotron-3.5-lightning:free'))",
                ]
            ),
        )
        lines = dict(
            (p.split(" ", 1)[0], p.split(" ", 1)[1]) for p in out.splitlines() if " " in p
        )
        record(
            "A1 global enable_anthropic_prompt_caching is provider-gated off for openrouter",
            lines.get("openrouter_leg") == "False" and lines.get("native_leg") == "True",
            f"{lines} — so the global flag is NOT the mechanism here; per-deployment injection points are",
        )

        # --- A2: the injection-point path is provider-agnostic and writes the marker --------
        script = "\n".join(
            [
                "import json, copy",
                "from litellm.integrations.anthropic_cache_control_hook import AnthropicCacheControlHook as H",
                "from litellm.types.utils import StandardCallbackDynamicParams",
                "pts=[{'location':'message','role':'system','index':None,'control':{'type':'ephemeral'}},",
                "     {'location':'message','index':-1,'control':{'type':'ephemeral'}}]",
                "msgs=[{'role':'system','content':'SYSTEM ' * 400},{'role':'user','content':'hello'}]",
                "h=H()",
                "out=h.get_chat_completion_prompt(model='openrouter/z-ai/glm-5.3:free', messages=copy.deepcopy(msgs),",
                "    non_default_params={'cache_control_injection_points':list(pts),'custom_llm_provider':'openrouter'},",
                "    prompt_id=None, prompt_variables=None, dynamic_callback_params=StandardCallbackDynamicParams())",
                "ctrl=sum(1 for m in out[1] if isinstance(m, dict) and m.get('cache_control'))",
                "bare=h.get_chat_completion_prompt(model='openrouter/z-ai/glm-5.3:free', messages=copy.deepcopy(msgs),",
                "    non_default_params={'custom_llm_provider':'openrouter'},",
                "    prompt_id=None, prompt_variables=None, dynamic_callback_params=StandardCallbackDynamicParams())",
                "bare_ctrl=sum(1 for m in bare[1] if isinstance(m, dict) and m.get('cache_control'))",
                "print('CTRL', ctrl)",
                "print('BARE', bare_ctrl)",
                "print('SHAPE', json.dumps(out[1][0])[-80:])",
            ]
        )
        code, out = pod_python(args.context, args.namespace, pod, script)
        got = {p.split(" ", 1)[0]: p.split(" ", 1)[1] for p in out.splitlines() if " " in p}
        record(
            "A2 injection points mark messages, and only when configured",
            got.get("CTRL") == "2" and got.get("BARE") == "0",
            f"markers_with_points={got.get('CTRL')} markers_without={got.get('BARE')} tail={trimmed(got.get('SHAPE'), 90)} (2/0 is the pass: the marker is ours, not the client's)",
        )

        # --- A3: pick a free upstream that KEEPS the marker on the wire ---------------------
        vehicle = ""
        for candidate in CACHE_VEHICLES:
            st, body = proxy.call(
                "POST",
                "/v1/chat/completions",
                {"model": candidate, "messages": [{"role": "user", "content": "Reply with exactly: OK"}], "max_tokens": 16},
                timeout=120,
            )
            usage = ((body.get("usage") or {}) if isinstance(body, dict) else {})
            print(f"  vehicle {candidate}: {st} cached={usage.get('prompt_tokens_details') or usage.get('cached_tokens')}", flush=True)
            if st == 200 and any(tok in candidate.lower() for tok in ("glm", "z-ai", "claude", "gemini", "minimax")):
                vehicle = candidate
                break
            if st == 200 and not vehicle:
                vehicle = candidate
        record(
            "A3 a free upstream answers and keeps markers",
            bool(vehicle),
            f"vehicle={vehicle or 'none'} — every later gate runs on this so the probe costs 0 credits",
        )

        # --- A4: a DEPLOYMENT row can carry the points (this is what the BFF writes) --------
        row_name = f"{PREFIX}-cache"
        points = [
            {"location": "message", "role": "system", "index": None, "control": {"type": "ephemeral"}},
            {"location": "message", "index": -1, "control": {"type": "ephemeral"}},
        ]
        st, body = proxy.call(
            "POST",
            "/model/new",
            {
                "model_name": row_name,
                "litellm_params": {
                    "model": vehicle or CACHE_VEHICLES[0],
                    "cache_control_injection_points": points,
                },
            },
        )
        created_model_ids.append(
            str((body.get("model_info") or {}).get("id") or body.get("model_id") or "") if isinstance(body, dict) else ""
        )
        _, info = proxy.call("GET", "/model/info?page_size=500")
        row = next((e for e in (info.get("data") or []) if e.get("model_name") == row_name), None)
        rparams = (row or {}).get("litellm_params") or {}
        stored = rparams.get("cache_control_injection_points")
        record(
            "A4 /model/new persists cache_control_injection_points",
            st == 200 and bool(stored) and rparams.get("model") == (vehicle or CACHE_VEHICLES[0]),
            f"model/new={st} stored={trimmed(stored, 120) or 'ABSENT'} litellm_params_keys={sorted(rparams)} — ABSENT means runtime BYOK rows cannot carry caching and workstream A is config-only",
        )

        # --- A4b: the upstream itself reports the cache, read out of the spend row -------------
        # Two calls sharing a prefix well over Anthropic's ~1k-token floor. The evidence is
        # `metadata.usage_object.prompt_tokens_details` — counters the PROVIDER returned — so a
        # proxy-side flag that never reached the wire cannot fake this pass. Zero counters with two
        # 200s is honest and stays in the detail: A2 proved the marker is injected, this proves the
        # provider billed it, and a free OpenRouter slug is not obliged to.
        prefix_pad = "REFERENCE MATERIAL FOR THE FLEET AGENTS. " * 260

        def cache_call(tag: str):
            stx, resp = proxy.call(
                "POST",
                "/v1/chat/completions",
                {
                    "model": row_name,
                    "messages": [
                        {"role": "system", "content": prefix_pad},
                        {"role": "user", "content": f"{tag} Reply with exactly: OK"},
                    ],
                    "max_tokens": 16,
                },
                timeout=180,
            )
            usage = (resp.get("usage") or {}) if isinstance(resp, dict) else {}
            return stx, usage, resp

        st1, usage1, _ = cache_call("first")
        st2, usage2, _ = cache_call("second")
        row_after = spend_row(args.context, args.db_namespace, args.db_pod, row_name)
        db_cache = row_after.get("cache") or {}
        ptd = usage2.get("prompt_tokens_details") or {}
        counters = ("cached_tokens", "cache_write_tokens", "cache_creation_tokens")
        hit = any(db_cache.get(k) or ptd.get(k) for k in counters)
        record(
            "A4b the cache is visible on the wire via the provider usage object",
            None if (st1 == st2 == 200 and not hit) else (st1 == st2 == 200 and hit),
            f"calls={(st1, st2)} prompt_tokens={(usage1.get('prompt_tokens'), usage2.get('prompt_tokens'))} spend_cache={db_cache} response_details={ptd} spend_status={row_after.get('status')} — zero counters on a :free slug is expected; re-run this gate on the paid claude leg before claiming a saving",
        )
        record(
            "A4c SpendLogs.messages cannot be the verify observable",
            bool(row_after.get("status")) and "raw" not in row_after,
            f"columns={trimmed(sorted(k for k in row_after if k != 'raw'), 120)} err={trimmed(row_after.get('raw', ''), 120)} — `messages` stores '{{}}', so a verify script grepping it for cache_control reports a false FAIL on a working feature; read usage_object.prompt_tokens_details instead",
        )

        # --- A4d the ROUTER hands the row's points to the wire, without buying a call ---------
        # A2 runs the hook in-process and A4 shows the row stored the field. Neither proves the
        # claim that matters, which is that a deployment's `litellm_params` reach the outbound
        # request — the whole of workstream A rests on `router.py:4381` copying
        # `deployment["litellm_params"]` into the call. `/utils/transform_request` looks like the
        # cheap way to see it and is not: `return_raw_request` (utils.py:10967) builds its OWN
        # Logging with `model="gpt-3.5-turbo"` and hands it in as `litellm_logging_obj`, so the
        # per-call cache-control hook never installs and the endpoint answers "no markers" for a
        # row that does mark. Measured, not assumed.
        #
        # The way to see a request without paying for one is an api_base override: point a row
        # whose `model:` is a cache-capable openrouter slug at the fleet's own llm-mock, and read
        # the message shape the mock received (`fleet_echo_cache` in
        # deploy/litellm/llm-mock-server.py). Provider gating is part of the assertion — the same
        # points on an `openai/` row must yield ZERO markers, because spraying cache_control onto
        # a leg that cannot cache it is a 400 waiting to happen, not a saving.
        MOCK_BASE = "http://llm-mock:8000/v1"
        wire_cases = {
            f"{PREFIX}-w-or": ("openrouter/anthropic/claude-sonnet-4.6", True),
            f"{PREFIX}-w-plain": ("openrouter/anthropic/claude-sonnet-4.6", False),
            f"{PREFIX}-w-free": ("openrouter/z-ai/glm-5.3:free", True),
            f"{PREFIX}-w-openai": ("openai/mock-gpt", True),
        }

        def echo_of(payload: object) -> dict:
            """The mock's echo survives the proxy's re-serialization at an unpredictable depth,
            so walk the JSON text for the object rather than guessing the response shape."""
            text = json.dumps(payload)
            at = text.find('"fleet_echo_cache"')
            if at < 0:
                return {}
            start, depth = text.find("{", at), 0
            for i in range(start, len(text)):
                if text[i] == "{":
                    depth += 1
                elif text[i] == "}":
                    depth -= 1
                    if depth == 0:
                        try:
                            return json.loads(text[start : i + 1])
                        except Exception:
                            return {}
            return {}

        wire = {}
        for name, (upstream, with_points) in wire_cases.items():
            params = {"model": upstream, "api_base": MOCK_BASE, "api_key": "mock-key"}
            if with_points:
                params["cache_control_injection_points"] = points
            stc, cbody = proxy.call("POST", "/model/new", {"model_name": name, "litellm_params": params})
            created_model_ids.append(
                str((cbody.get("model_info") or {}).get("id") or "") if isinstance(cbody, dict) else ""
            )
            if stc != 200:
                wire[name] = f"create {stc} {trimmed(cbody, 80)}"
                continue
            stw, rw = proxy.call(
                "POST",
                "/v1/chat/completions",
                {
                    "model": name,
                    "messages": [
                        {"role": "system", "content": "CONTEXT.\n" + prefix_pad},
                        {"role": "user", "content": "Reply with exactly: OK"},
                    ],
                    "max_tokens": 16,
                },
                timeout=120,
            )
            got = echo_of(rw) if stw == 200 else {}
            wire[name] = (
                f"marked={got.get('marked_blocks')} {got.get('messages')}"
                if got
                else f"call {stw} {trimmed(rw, 80)}"
            )
        marked = wire.get(f"{PREFIX}-w-or", "")
        plain = wire.get(f"{PREFIX}-w-plain", "")
        openai_leg = wire.get(f"{PREFIX}-w-openai", "")
        record(
            "A4d a deployment row's breakpoints reach the outbound payload",
            marked.startswith("marked=2") and plain.startswith("marked=0") and openai_leg.startswith("marked=0"),
            f"openrouter+points: {marked} | openrouter without: {plain} | openai+points: {openai_leg} | "
            f"glm:free+points: {wire.get(f'{PREFIX}-w-free')} — 2/0/0 is the pass: the row is the mechanism, "
            "the feature is dark when unconfigured, and a non-cacheable leg is untouched by it",
        )

        # --- A5: the complexity router, through its dry-run endpoints --------------------------
        # A runtime `auto_router/complexity_router` deployment row is NOT reachable on this build:
        # the create returns 500 after saving the row, so the alias sits in the DB absent from this
        # pod's router and every call 400s with `no healthy deployments` — and the first heuristic
        # knob consumes the one OSS tuning allowance. So probe the endpoints that need no deployment
        # and no reload, and let the values file carry the router (base-only, parity-pinned).
        st3, vbody = proxy.call("POST", "/auto_router/validate_complexity_router_config", {"complexity_router_config": ROUTER_CONFIG})
        _, lower = proxy.call(
            "POST",
            "/auto_router/validate_complexity_router_config",
            {"complexity_router_config": {**ROUTER_CONFIG, "tiers": {k.lower(): v for k, v in ROUTER_TIERS.items()}}},
        )
        _, lower_routed = proxy.call(
            "POST",
            "/auto_router/test_routing",
            {
                "prompt": ROUTER_PROBES["REASONING"],
                "router_name": "smart-router",
                "default_model": ROUTER_TIERS["MEDIUM"],
                "complexity_router_config": {**ROUTER_CONFIG, "tiers": {k.lower(): v for k, v in ROUTER_TIERS.items()}},
            },
        )
        record(
            "A5 the shipping router config validates; tier-key case is cosmetic, not enforced",
            vbody.get("valid") is True and lower.get("valid") is True,
            f"validate={st3} uppercase valid={vbody.get('valid')} error={trimmed(vbody.get('error'), 100)} lowercase_valid={lower.get('valid')} lowercase_routes_to={trimmed((lower_routed or {}).get('routed_model'), 60)} decision={trimmed(((lower_routed or {}).get('routing_decision') or {}).get('tier'), 40)} — validation cannot catch a lowercase spelling, so the uppercase keys are a convention this file's ROUTER_CONFIG is the single author of",
        )
        st3b, avail = proxy.call("POST", "/auto_router/availability", {"complexity_router_config": ROUTER_CONFIG})
        allowances = avail.get("allowances") if isinstance(avail, dict) else None
        record(
            "A5b the config is licence-allowed on OSS, and the tuning knobs are not",
            st3b == 200 and bool(allowances),
            f"availability={st3b} allowances={trimmed(allowances, 300)} error={trimmed((avail or {}).get('error'), 120) if isinstance(avail, dict) else ''} — every allowance consumed here is one the values file may not spend, which is why ROUTER_CONFIG carries models only",
        )
        routed = {}
        for label, prompt in ROUTER_PROBES.items():
            _, t = proxy.call(
                "POST",
                "/auto_router/test_routing",
                {
                    "prompt": prompt,
                    "router_name": "smart-router",
                    "default_model": ROUTER_TIERS["MEDIUM"],
                    "complexity_router_config": ROUTER_CONFIG,
                },
            )
            routed[label] = t if isinstance(t, dict) else {}
        decisions = {k: ((v.get("routing_decision") or {}).get("tier"), v.get("routed_model")) for k, v in routed.items()}
        tiers_seen = {d[0] for d in decisions.values() if d[0]}
        raw_ok = all(d[1] in ROUTER_TIERS.values() for d in decisions.values() if d[1])
        record(
            "A5c the heuristic router separates tiers and resolves to a RAW model name",
            len(tiers_seen) >= 2 and raw_ok,
            f"decisions={trimmed(decisions, 300)} distinct_tiers={sorted(tiers_seen or [])} configured={[v.get('routed_model_configured') for v in routed.values()]} — a raw name is what keeps tiers separately priceable; if every event said `smart-router`, `_to_event` would bill all four tiers off one card row",
        )

        # --- A6: headroom's real config surface, from the installed signatures --------------
        code, out = pod_python(
            args.context,
            args.namespace,
            pod,
            "\n".join(
                [
                    "import inspect",
                    "from litellm.proxy.guardrails.guardrail_hooks.headroom.headroom import HeadroomGuardrail as G, _COMPRESS_TIMEOUT_SECONDS",
                    "from litellm.types.proxy.guardrails.guardrail_hooks.headroom import HeadroomGuardrailConfigModel as C",
                    "ps=set(inspect.signature(G.__init__).parameters)",
                    "print('PARAMS', sorted(ps))",
                    "print('FIELDS', sorted(C.model_fields))",
                    "print('TIMEOUT', _COMPRESS_TIMEOUT_SECONDS)",
                    "print('FALLBACK', C.model_fields['unreachable_fallback'].default)",
                    "print('CCR', C.model_fields['ccr_retrieval'].default)",
                ]
            ),
        )
        hfacts = {p.split(" ", 1)[0]: p.split(" ", 1)[1] for p in out.splitlines() if " " in p}
        wanted = ("'timeout'", "'unreachable_fallback'", "'ccr_retrieval'", "'api_base'", "'api_key'")
        record(
            "A6 headroom accepts a short timeout + fail_open",
            all(w in hfacts.get("PARAMS", "") for w in wanted) and hfacts.get("FALLBACK") == "fail_closed",
            f"timeout_default={hfacts.get('TIMEOUT')}s unreachable_fallback_default={hfacts.get('FALLBACK')} ccr_retrieval_default={hfacts.get('CCR')} (fail_closed + 60s is the fleet-wide incident: ship fail_open + a short timeout)",
        )
        # What the values file may actually contain, read off the model rather than the doc page,
        # plus what happens to a key that is NOT on it. The first run answered this wrongly: an
        # unknown key is silently DROPPED, so `compression_mode: lossless` (which the tutorial shows
        # and this build does not implement) produces a healthy pod that does nothing — the single
        # most dangerous failure mode in this whole plan, because it reads as a win in the config.
        code, out = pod_python(
            args.context,
            args.namespace,
            pod,
            "\n".join(
                [
                    "from litellm.types.proxy.guardrails.guardrail_hooks.headroom import HeadroomGuardrailConfigModel as C",
                    "intended = {'guardrail':'headroom','mode':'pre_call','api_base':'http://headroom.litellm.svc.cluster.local:8787',",
                    "            'timeout':3.0,'unreachable_fallback':'fail_open','ccr_retrieval':False,'default_on':False}",
                    "fields = set(C.model_fields)",
                    "print('KNOWN', sorted(fields))",
                    "print('NOT_ACCEPTED', sorted(k for k in intended if k not in fields and k != 'guardrail'))",
                    "print('HAS_COMPRESSION_MODE', 'compression_mode' in fields)",
                    "try:",
                    "    m = C(**intended, compression_mode='lossless'); print('EXTRA', 'accepted', 'compression_mode' in m.model_dump(exclude_none=True))",
                    "except Exception as e: print('EXTRA', type(e).__name__)",
                ]
            ),
        )
        parses = {p.split(" ", 1)[0]: p.split(" ", 1)[1] for p in out.splitlines() if " " in p}
        record(
            "A6b unknown headroom keys are accepted and silently dropped",
            parses.get("HAS_COMPRESSION_MODE") == "False" and parses.get("EXTRA", "").startswith("accepted"),
            f"config_model_fields={trimmed(parses.get('KNOWN'), 200)} intended_keys_the_model_does_not_declare={trimmed(parses.get('NOT_ACCEPTED'), 90)} compression_mode_is_a_field={parses.get('HAS_COMPRESSION_MODE')} extra_key={trimmed(parses.get('EXTRA'), 60)} — a typo'd or tutorial-only key yields an inert flag on a HEALTHY pod, which is the worst failure mode available: it reads as a win in the YAML. Note the UI config model omits `timeout`/`default_on`, but the row gate A7 stores keeps both, so runtime registration is not the limitation the model fields suggest.",
        )

        # --- A7: can a guardrail be registered at RUNTIME (per-tenant enablement)? ----------
        guard_name = f"{PREFIX}-headroom"
        st5, gbody = proxy.call(
            "POST",
            "/guardrails",
            {
                "guardrail": {
                    "guardrail_name": guard_name,
                    "litellm_params": {
                        "guardrail": "headroom",
                        "mode": "pre_call",
                        # Deliberately unreachable: the gate below is the pass-through property, and
                        # a live sidecar would make a dead one impossible to observe.
                        "api_base": "http://arc74probemissing.litellm.svc.cluster.local:8787",
                        "timeout": 2.0,
                        "unreachable_fallback": "fail_open",
                        "ccr_retrieval": False,
                        "default_on": False,
                    },
                }
            },
        )
        if st5 in (200, 201):
            created_guardrails.append(guard_name)
        # `/guardrails/list` reports the guardrails LOADED INTO THIS POD'S CALLBACKS — a DB row that
        # the running config does not declare is absent from it. `/v2/guardrails/list` is the
        # database read, and it is the one that names the guardrail_id DELETE needs.
        listed = proxy.call("GET", "/guardrails/list")[1]
        loaded = [r.get("guardrail_name") for r in (listed or {}).get("guardrails", [])] if isinstance(listed, dict) else listed
        db_rows = proxy.call("GET", "/v2/guardrails/list")[1]
        stored = {r.get("guardrail_name"): r for r in (db_rows or {}).get("guardrails", [])} if isinstance(db_rows, dict) else {}
        persisted = stored.get(guard_name) or {}
        kept = (persisted.get("litellm_params") or {}) if isinstance(persisted, dict) else {}
        enterprise = "enterprise" in json.dumps(gbody).lower()
        a7 = record(
            "A7 headroom guardrail registers at runtime with a usable timeout",
            st5 in (200, 201) and not enterprise and bool(persisted) and kept.get("timeout") == 2.0 and kept.get("unreachable_fallback") == "fail_open",
            f"POST /guardrails={st5} persisted={bool(persisted)} timeout_stored={kept.get('timeout')} fallback_stored={kept.get('unreachable_fallback')} in_loaded_config={guard_name in (loaded or [])} enterprise={enterprise} err={trimmed(gbody, 120) if st5 not in (200, 201) else ''} — the 60s/fail_closed default is what makes a dead sidecar a fleet-wide stall, so storing the override is the whole gate",
        )
        if a7:
            # Attachment surface, which is the whole design question for workstream C. LiteLLM's
            # docs show `guardrails` on /key/generate; on this build that call is Enterprise-gated
            # while the same name in the request BODY is OSS. Per-agent compression therefore has
            # to be a field the harness sends, not a property of the key the BFF mints — and the
            # plan's `clients/litellm.ts` generateKey() change would 403 on every org.
            st6, cb = proxy.call(
                "POST",
                "/key/generate",
                {"key_alias": f"{PREFIX}-guard-key", "models": [row_name], "guardrails": [guard_name]},
            )
            gkey = (cb or {}).get("key") or ""
            if gkey:
                created_keys.append(gkey)
            key_ent = "enterprise" in json.dumps(cb).lower()
            record(
                "A7c guardrail attachment is per-request, not per-key, on OSS",
                (st6 == 403 and key_ent) or st6 in (200, 201),
                f"key/generate+guardrails={st6} enterprise_word={key_ent} body={trimmed(cb, 140)} — 403 means the per-agent switch cannot live on the minted key",
            )
            st7, rbody = proxy.call(
                "POST",
                "/v1/chat/completions",
                {
                    "model": row_name,
                    "messages": [{"role": "user", "content": "Reply with exactly: OK"}],
                    "max_tokens": 16,
                    "guardrails": [guard_name],
                },
                token=gkey or master,
                timeout=180,
            )
            record(
                "A7b a dead sidecar with fail_open still answers, and the request can name it",
                st7 == 200,
                f"chat(body guardrails)={st7} body={trimmed(rbody, 140)} — per-request acceptance plus pass-through on an unreachable guardrail are the two properties workstream C is built on",
            )

        # --- A8: MCP server registration against an IN-CLUSTER streamable-HTTP server -------
        # `server_name` rejects '-'. The names in the values file will therefore be `webfetch`,
        # `markitdown` etc. — which is also what the RemoteMCPServer repoint has to match.
        st8, mbody = proxy.call(
            "POST",
            "/v1/mcp/server",
            {
                "server_name": args.mcp_name,
                "alias": args.mcp_name,
                "transport": "http",
                "url": args.mcp_url,
                "auth_type": "none",
                "allow_all_keys": True,
                "available_on_public_internet": False,
            },
        )
        server_id = (mbody.get("server_id") or mbody.get("id")) if isinstance(mbody, dict) else None
        if server_id:
            created_mcp.append(str(server_id))
        st8b, tlist = proxy.call("GET", f"/v1/mcp/tools?server_id={server_id}") if server_id else (0, {})
        via_proxy = tlist.get("tools") if isinstance(tlist, dict) else tlist
        # Is an empty enumeration the proxy's fault or the server's? Ask the server itself, from
        # inside the cluster, with a plain MCP handshake. Without this the gate cannot tell
        # "workstream D is broken" apart from "webfetch exposes no tools", and the first run shipped
        # that ambiguity.
        st8c, direct = proxy.call("GET", "/v1/mcp/tools")
        all_registered = (direct or {}).get("tools") if isinstance(direct, dict) else direct
        upstream_tools = mcp_direct_tools(args.context, args.namespace, pod, args.mcp_url)
        record(
            "A8 in-cluster MCP server registers without a credential",
            st8 in (200, 201) and bool(server_id),
            f"POST /v1/mcp/server={st8} id={'yes' if server_id else 'no'} err={trimmed(mbody, 160) if st8 not in (200, 201) else ''} — registration is the precondition for every D claim",
        )
        record(
            "A8b the proxy can enumerate that server's tools",
            (bool(via_proxy) if st8b in (200, 201) else None) if server_id else False,
            f"GET /v1/mcp/tools?server_id={st8b} n_via_proxy={len(via_proxy or [])} all_registered_status={st8c} n_all_registered={len(all_registered or [])} upstream_direct={trimmed(upstream_tools, 200)} — if the direct handshake sees tools and the proxy does not, D's tool-search win is not available on this build and the stage is cut",
        )

        # --- A9: tool search behind a per-key object_permission -----------------------------
        st9, kbody = proxy.call(
            "POST",
            "/key/generate",
            {
                "key_alias": f"{PREFIX}-mcp-key",
                "models": [row_name],
                "object_permission": {"mcp_tool_search_enabled": True, "mcp_servers": [server_id or args.mcp_name]},
            },
        )
        mcp_key = (kbody or {}).get("key") or ""
        if mcp_key:
            created_keys.append(mcp_key)
        names: list[str] = []
        sess = ""
        init_st, init_body = 0, {}
        if mcp_key:
            init_st, init_body, headers = proxy.call_full(
                "POST",
                "/mcp",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "arc74-probe", "version": "0"}}},
                token=mcp_key,
                headers={"Accept": "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26"},
            )
            sess = next((v for k, v in headers.items() if k.lower() == "mcp-session-id"), "")
            if sess:
                proxy.call(
                    "POST",
                    "/mcp",
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    token=mcp_key,
                    headers={"Accept": "application/json, text/event-stream", "mcp-session-id": sess},
                )
                _, tl_body = proxy.call(
                    "POST",
                    "/mcp",
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                    token=mcp_key,
                    headers={"Accept": "application/json, text/event-stream", "mcp-session-id": sess},
                )
                payload = parse_sse_json(tl_body)
                names = [t.get("name", "") for t in ((payload.get("result") or {}).get("tools") or [])]
        virtual = [n for n in names if n in {"mcp_tool_search", "mcp_tool_call", "agent_search", "skill_search"}]
        record(
            "A9 tool search is grantable per key on OSS",
            st9 in (200, 201) and not ("enterprise" in json.dumps(kbody).lower()),
            f"key/generate+object_permission={st9} err={trimmed(kbody, 140) if st9 not in (200, 201) else ''} — the per-agent grant that workstream D ships on",
        )
        record(
            "A9b the gateway front speaks MCP and exposes only the virtual tools",
            (len(virtual) >= 1 if names else None),
            f"initialize={init_st} session={'yes' if sess else 'no'} tools={trimmed(names, 160) or 'not enumerated'} virtual={trimmed(virtual, 80)} init_body={trimmed(init_body, 90)} — an empty tool list is MANUAL (finish it with a real MCP client), not a pass",
        )

        # --- A10: per-model budgets are OSS or not -----------------------------------------
        # Two shape facts the tutorial gets ahead of this build: `/key/update` identifies the key by
        # `key` (the literal secret) or `key_alias`, NOT by `token` as `/key/delete` does; and
        # `budget_fallbacks` is Dict[str, List[str]] keyed by model, not a flat list. A 422 here is a
        # shape error rather than a licence gate, and shape is what this probe exists to catch before
        # it reaches a values file or a BFF call site. Selecting by `key_alias` rather than `key` also
        # keeps the freshly minted secret out of this process's argv and logs.
        st10, b10 = proxy.call(
            "POST",
            "/key/update",
            {
                "key_alias": f"{PREFIX}-mcp-key",
                "model_max_budget": {row_name: {"max_budget": 5, "budget_duration": "1d"}},
                "budget_fallbacks": {row_name: [vehicle or CACHE_VEHICLES[0]]},
            },
        )
        ent = "enterprise" in json.dumps(b10).lower()
        decided = st10 in (200, 201) or (st10 in (400, 401, 403) and ent)
        record(
            "A10 the budget lever's licence state is decided",
            decided,
            f"status={st10} enterprise={ent} body={trimmed(b10, 200)} — {'Enterprise-gated, so stage 8 uses the existing team/key max_budget instead' if ent else 'OSS, so per-model ceilings are available'}; a 422 would mean the SHAPE is wrong, which is a different fix",
        )

        # --- A11: the alias scheme the BYOK rows depend on is still intact ------------------
        _, info = proxy.call("GET", "/model/info?page_size=500")
        served = len(info.get("data") or [])
        record(
            "A11 store_model_in_db still effective",
            served > 0,
            f"models_served={served} — /model/new writes must survive, or every runtime row here is a no-op",
        )
    finally:
        if not args.keep:
            # `/model/info` only lists rows the RUNNING router loaded. A row that a create call
            # saved to the database and then failed to install is invisible there and survives every
            # name-based sweep — the first run of this probe leaked exactly one such router row. So
            # delete from three sources: the ids the responses handed back, the names /model/info
            # knows, and the primary key straight out of LiteLLM_ProxyModelTable.
            doomed = {i for i in created_model_ids if i}
            _, info = proxy.call("GET", "/model/info?page_size=500")
            for entry in info.get("data") or []:
                if (entry.get("model_name") or "").startswith(PREFIX):
                    mid = (entry.get("model_info") or {}).get("id")
                    if mid:
                        doomed.add(str(mid))
            def db_leaked_models() -> list[str]:
                orphan_sql = (
                    "SELECT model_id FROM \"LiteLLM_ProxyModelTable\" "
                    f"WHERE replace(split_part(model_name, '/', 1), '_', '-') LIKE '{PREFIX}%';"
                )
                run = subprocess.run(
                    [
                        "kubectl", "--context", args.context, "-n", args.db_namespace, "exec", "-i", args.db_pod, "--",
                        "env", f"PGPASSWORD={os.environ.get('ARC74_PGPASSWORD', '')}",
                        "psql", "-U", "flexprice", "-d", "litellm", "-Atc", orphan_sql,
                    ],
                    capture_output=True,
                    check=False,
                )
                return run.stdout.decode("utf8", "replace").split()

            leaked = db_leaked_models()
            doomed.update(leaked)
            for mid in sorted(doomed):
                proxy.call("POST", "/model/delete", {"id": mid})
            for alias in probe_names:
                _, res = proxy.call("GET", f"/key/list?key_alias={alias}")
                for entry in (res or {}).get("keys") or []:
                    tok = entry if isinstance(entry, str) else (entry.get("token") or entry.get("key"))
                    if tok:
                        proxy.call("POST", "/key/delete", {"keys": [tok]})
            _, rows = proxy.call("GET", "/v2/guardrails/list")
            for row in (rows or {}).get("guardrails", []) if isinstance(rows, dict) else (rows or []):
                if (row.get("guardrail_name") or "").startswith(PREFIX.replace("-", "_")) or (row.get("guardrail_name") or "").startswith(PREFIX):
                    proxy.call("DELETE", f"/guardrails/{row.get('guardrail_id')}")
            _, servers = proxy.call("GET", "/v1/mcp/server")
            server_rows = servers if isinstance(servers, list) else (servers or {}).get("servers") or (servers or {}).get("data") or []
            for server in server_rows:
                sid = server.get("server_id") or server.get("id")
                name = str(server.get("name") or server.get("server_name") or "")
                if sid and (name.startswith(PREFIX.replace("-", "")) or str(sid) in created_mcp):
                    proxy.call("DELETE", f"/v1/mcp/server/{sid}")
            for sid in created_mcp:
                proxy.call("DELETE", f"/v1/mcp/server/{sid}")
            # Re-query, do not echo the pre-delete list: a cleanup that reports success from stale
            # state is how a leaked row survives three runs unnoticed.
            remaining_models = db_leaked_models()
            _, after_guardrails = proxy.call("GET", "/v2/guardrails/list")
            remaining_guardrails = [
                r.get("guardrail_name")
                for r in (after_guardrails or {}).get("guardrails", [])
                if isinstance(after_guardrails, dict) and (r.get("guardrail_name") or "").replace("_", "-").startswith(PREFIX)
            ]
            _, after_mcp = proxy.call("GET", "/v1/mcp/server")
            remaining_mcp = [
                s.get("name") or s.get("server_name") or s.get("alias")
                for s in (after_mcp if isinstance(after_mcp, list) else (after_mcp or {}).get("servers") or [])
                if str(s.get("name") or s.get("server_name") or s.get("alias") or "").replace("-", "").startswith(PREFIX.replace("-", ""))
            ]
            leftovers = {
                "model_rows": remaining_models,
                "guardrails": remaining_guardrails,
                "mcp_servers": remaining_mcp,
            }
            print(
                f"cleanup: {len(doomed)} model row(s) deleted ({len(leaked)} recovered from the DB), "
                f"{len(created_keys)} key(s), {len(created_guardrails)} guardrail(s), {len(created_mcp)} mcp server(s)",
                flush=True,
            )
            record(
                "Z0 no probe object survived cleanup",
                not any(leftovers.values()),
                f"left={trimmed(leftovers, 220)} — a surviving row is state the next run inherits, so it is reported as a gate rather than a footnote",
            )
        else:
            print("--keep: objects left in place", flush=True)
        fwd.kill()

    print("\n=== ARC-74 probe summary ===")
    for gate, label, detail in results:
        print(f"{label:6} {gate}")
    fails = [g for g, l, _ in results if l == "FAIL"]
    manuals = [g for g, l, _ in results if l == "MANUAL"]
    if manuals:
        print(f"\nMANUAL ({len(manuals)}): {', '.join(manuals)}")
    if fails:
        print(f"\nFAIL ({len(fails)}): {', '.join(fails)}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
