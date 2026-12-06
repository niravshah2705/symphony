#!/usr/bin/env python3
"""Step-0 falsification probe for per-tenant OpenRouter credentials inside LiteLLM.

Answers, against the running proxy, before any app code is written: can a DB-persisted
deployment carry a named credential, does an org-PREFIXED alias route only that org's traffic
to it, and does every other caller keep routing to the platform wildcard.
A "no" to any of these falsifies the design and forces the fallback, so nothing else in
this repo should be built on top of a guess. Re-run it after any LiteLLM version bump: the
first run of this probe answered one of its own questions wrongly (see the mechanism note)
and the app was built on that answer for a day.

MECHANISM NOTE — this file tests the org-prefixed alias, not team scoping. Probed live on
1.108.14 (2026-12-06): `model_info.team_id` on /model/new is refused at the AUTH layer with
"You must be a LiteLLM Enterprise user", before even the store_model_in_db check runs, so
per-tenant deployments under ONE shared alias are not reachable on the OSS build we run.
The prefix is what replaces team_id as the isolation boundary, and it works because
PatternMatchRouter.route() matches with re.match (anchored at the start): the platform's
`openrouter/*` pattern can never match a request named `<token>/openrouter/...`.

WHAT THE FIRST RUN OF THIS PROBE GOT WRONG, and why gate C now asserts it: the probe asked
"does a prefixed deployment exist that names our credential?" and a 200-plus-a-listing said
yes. It never asked "is there a row named exactly what the agent dials?" — and there is not.
`/model/new` EXPANDS a `*` in `model_name` into one row per catalogued upstream model and
drops the provider segment, so `<token>/openrouter/*` became 21 rows of the shape
`<token>/<author>/<model>`, all of them naming the credential and none of them dialable.
The `*` is therefore a GRANT pattern (where nothing expands), never a stored `model_name`;
the rows are created one per model. `set_deployment_model_name()` — the prefix-stripping the
first run credited with making the wildcard work — is not on the path for an exact row: the
bare alias in `litellm_params.model` is what the upstream sees.

WHY THE CONTROLS COMPARE ERROR SIGNATURES INSTEAD OF STATUS CODES: the platform
OPENROUTER_API_KEY is currently expired, so a correct platform route is a 401 and a hijacked
route is also a 401. The two 401s say different things — OpenRouter names the credential it
refused — so the decisive question ("whose key got dialled?") is still answerable while the
platform key is dead. Once it is rotated, gate E's `expected` flips to a 200.

Touches only objects named byok-probe-*. Never prints a credential value.

  python3 deploy/litellm/scripts/byok-probe.py [--context kind-flexprice-local]
"""

import argparse
import base64
import json
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

PROBE_TEAM = "byok-probe-team"
PROBE_CRED = "byok-probe-cred"
PROBE_ALIAS = "sk-or-v1-probe-invalid-0000000000000000"
PROBE_TOKEN = "byokprobe0000"
PROBE_PREFIX = f"{PROBE_TOKEN}/openrouter/*"
DEFAULT_MODEL = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"

results: list[tuple[str, str, str]] = []


def record(gate: str, ok: bool, detail: str) -> bool:
    results.append((gate, "PASS" if ok else "FAIL", detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {gate}: {detail}", flush=True)
    return ok


def mask(value: str) -> str:
    return f"<{len(value)} chars {value[:6]}…>" if value else "<empty>"


def signature(body: object) -> str:
    """The part of an upstream failure that identifies WHICH credential was refused.

    A probe-credential answer and a platform-credential answer must be distinguishable;
    a status code alone is not, because both credentials can be dead at once.
    """
    text = json.dumps(body)[:600] if isinstance(body, (dict, list)) else str(body)[:600]
    return " ".join(text.lower().split())


class Proxy:
    def __init__(self, base: str, master_key: str) -> None:
        self.base = base
        self.master = master_key

    def call(self, method: str, path: str, body=None, token=None, timeout=90):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            f"{self.base}{path}",
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {token or self.master}",
                "Content-Type": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return res.status, json.loads(res.read() or b"{}")
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf8", "replace")
            try:
                return err.code, json.loads(raw)
            except json.JSONDecodeError:
                return err.code, {"raw": raw}
        except Exception as err:  # a transport error is a probe result, not a crash
            return 0, {"raw": f"{type(err).__name__}: {err}"}


def kubectl(context: str, *args: str) -> str:
    out = subprocess.run(["kubectl", "--context", context, *args], capture_output=True, check=False)
    return out.stdout.decode("utf8", "replace") if out.returncode == 0 else ""


def b64secret(context: str, namespace: str, name: str, key: str) -> str:
    raw = kubectl(context, "-n", namespace, "get", "secret", name, "-o", f"jsonpath={{.data.{key}}}")
    if not raw:
        return ""
    try:
        return base64.b64decode(raw).decode("utf8", "replace").strip()
    except Exception:
        return ""


def chat(proxy: Proxy, token: str, model: str, extra=None):
    body = {
        "model": model,
        "messages": [{"role": "user", "content": "Say OK."}],
        "max_tokens": 8,
        "stream": False,
    }
    if extra:
        body.update(extra)
    return proxy.call("POST", "/v1/chat/completions", body, token=token)


def deployments(proxy: Proxy, needle: str) -> list[dict]:
    # page_size must exceed the catalog: /model/info is paginated, and a truncated listing
    # reads as "no rows" — which the wiring then reports as unwired, or re-creates.
    _, info = proxy.call("GET", "/model/info?page_size=500")
    rows = []
    for entry in info.get("data") or []:
        name = entry.get("model_name") or ""
        if needle not in name:
            continue
        params = entry.get("litellm_params") or {}
        mi = entry.get("model_info") or {}
        rows.append(
            {
                "name": name,
                "id": mi.get("id"),
                "credential": params.get("litellm_credential_name"),
                "inline_key": "PRESENT" if params.get("api_key") else None,
            }
        )
    return rows


def cleanup(proxy: Proxy, key_alias: list[str], teams: list[str]) -> None:
    """Delete by what the proxy reports, not by what the create call echoed: an id we failed
    to parse out of a response would otherwise leave a live deployment dialling a dead
    credential under a prefix no one owns."""
    _, info = proxy.call("GET", "/model/info?page_size=500")
    # First delete under a prefix can clear the whole family (the observed router reload is
    # 40s of 400s for the rest), so the loop ignores status and the listing is the report.
    for entry in info.get("data") or []:
        if PROBE_TOKEN in (entry.get("model_name") or ""):
            model_id = (entry.get("model_info") or {}).get("id")
            if model_id:
                proxy.call("POST", "/model/delete", {"id": model_id})
    for alias in key_alias:
        _, res = proxy.call("GET", f"/key/list?key_alias={alias}")
        for entry in res.get("keys") or []:
            token = entry if isinstance(entry, str) else (entry.get("token") or entry.get("key"))
            if token:
                proxy.call("POST", "/key/delete", {"keys": [token]})
    proxy.call("DELETE", f"/credentials/{PROBE_CRED}")
    proxy.call("DELETE", "/credentials/byok-probe-rogue")
    for team in teams:
        proxy.call("POST", "/team/delete", {"team_ids": [team]})


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--context", default="kind-flexprice-local")
    ap.add_argument("--namespace", default="litellm")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--tenant-ns", default="org-apple")
    ap.add_argument("--tenant-secret", default="litellm-apple-default")
    ap.add_argument("--port", type=int, default=4199)
    ap.add_argument("--keep", action="store_true", help="leave the probe objects for inspection")
    args = ap.parse_args()

    if not shutil.which("kubectl"):
        print("kubectl not found", file=sys.stderr)
        return 2
    master = b64secret(args.context, args.namespace, "litellm-masterkey", "masterkey")
    if not master:
        print("could not read litellm-masterkey", file=sys.stderr)
        return 2
    tenant_key = b64secret(args.context, args.tenant_ns, args.tenant_secret, "key")

    fwd = subprocess.Popen(
        [
            "kubectl",
            "--context",
            args.context,
            "-n",
            args.namespace,
            "port-forward",
            "svc/litellm",
            f"{args.port}:4000",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    proxy = Proxy(f"http://127.0.0.1:{args.port}", master)
    aliases: list[str] = [f"{PROBE_TEAM}-key", f"{PROBE_TEAM}-routes-key"]
    try:
        for _ in range(30):
            if proxy.call("GET", "/health/liveliness")[0] in (200, 401):
                break
            time.sleep(1)
        # The prefixed alias the design actually uses, and the unprefixed one the platform
        # wildcard serves — the pair whose separation every later gate depends on.
        prefixed = args.model.replace("openrouter/", f"{PROBE_TOKEN}/openrouter/", 1)
        print(f"proxy reachable; platform alias = {args.model}")
        print(f"probe alias under test = {prefixed}")
        print(f"tenant key for the controls: {mask(tenant_key)}")

        # --- Gate A: DB model storage actually EFFECTIVE ---
        # Probed 2026-12-06: /config/field/update persists general_settings.store_model_in_db
        # to the DB (source=db, survives restart) but the /model/new guard imports the MODULE
        # GLOBAL, which only boot-time config sets. So the honest test is whether model/new is
        # reachable, not whether the flag reads back true — a true flag with an unset env is
        # exactly the state that looks configured and is not.
        code, _ = proxy.call(
            "POST",
            "/config/field/update",
            {"field_name": "store_model_in_db", "field_value": True, "config_type": "general_settings"},
        )
        _, info = proxy.call("GET", "/config/field/info?field_name=store_model_in_db&config_type=general_settings")
        _, before = proxy.call("GET", "/model/info?page_size=500")
        before_count = len(before.get("data") or [])
        record(
            "A store_model_in_db effective",
            code == 200 and info.get("field_value") is True and before_count > 0,
            f"POST {code} value={info.get('field_value')} source={info.get('source')} models_served={before_count} "
            "(a FAIL here with models_served>0 means the pod env STORE_MODEL_IN_DB is unset — the DB row alone is not enough)",
        )

        # --- Gate B: credential store round-trip is masked ---
        # credential_info is required on CreateCredentialItem; omitting it is a 422. The mask
        # is partial, not an omission ("sk****00"), so the assertion is that OUR plaintext
        # string appears nowhere in any read.
        proxy.call("DELETE", f"/credentials/{PROBE_CRED}")
        code, _ = proxy.call(
            "POST",
            "/credentials",
            {"credential_name": PROBE_CRED, "credential_info": {}, "credential_values": {"api_key": PROBE_ALIAS}},
        )
        _, listed = proxy.call("GET", "/credentials")
        _, by_name = proxy.call("GET", f"/credentials/by_name/{PROBE_CRED}")
        dumps = [json.dumps(listed), json.dumps(by_name), json.dumps(proxy.call("GET", "/model/info?page_size=500")[1])]
        b_ok = record(
            "B credential masked",
            code == 200 and all(PROBE_ALIAS not in d for d in dumps),
            f"create={code} mask_shape={(by_name.get('credential_values') or {}).get('api_key')} "
            f"source={by_name.get('source')} plaintext_leaks={sum(PROBE_ALIAS in d for d in dumps)}/3",
        )
        if not b_ok:
            print("  a stored credential is readable in the clear — stop.", file=sys.stderr)
            return 1

        # --- Gate C: an exact prefixed row referencing the credential ---
        # ONE row per catalog model, not one wildcard per org. The assertion that the first run
        # of this probe omitted: a row named EXACTLY what the agent dials. `any()` over the
        # prefix directory passed on 21 expanded rows, and the app shipped on that.
        proxy.call("POST", "/team/delete", {"team_ids": [PROBE_TEAM]})
        code, res = proxy.call(
            "POST",
            "/model/new",
            {
                "model_name": prefixed,
                "litellm_params": {"model": args.model, "litellm_credential_name": PROBE_CRED},
            },
        )
        shown = deployments(proxy, PROBE_TOKEN)
        by_name = {d["name"]: d for d in shown}
        c_ok = record(
            "C exact prefixed row created",
            code == 200 and prefixed in by_name and by_name[prefixed]["credential"] == PROBE_CRED,
            f"model/new={code} rows={sorted(by_name) or (res if code != 200 else [])}",
        )
        if not c_ok:
            print("  cannot store a prefixed deployment — the alias scheme is dead; stop.", file=sys.stderr)
            return 1
        # litellm_params.model must be the BARE alias: a prefixed value here would be sent
        # upstream verbatim and openrouter.ai would answer "model does not exist".
        _, detail = proxy.call("GET", "/model/info?page_size=500")
        upstream = [
            (e.get("litellm_params") or {}).get("model")
            for e in (detail.get("data") or [])
            if (e.get("model_name") or "") == prefixed
        ]
        record(
            "C0 row dials the bare alias",
            upstream and upstream[0] == args.model,
            f"litellm_params.model={upstream} (expected {args.model!r}) — the token must never reach the vendor",
        )

        # --- Gate C1: a `*` in model_name is EXPANDED, so it cannot be a row name ---
        # Recorded as PASS when the expansion is confirmed, because that is the fact the row
        # design rests on. A future proxy that stores the wildcard verbatim fails this gate,
        # which is the correct signal: re-derive the shape, do not assume it still holds.
        w_code, _ = proxy.call(
            "POST",
            "/model/new",
            {"model_name": PROBE_PREFIX, "litellm_params": {"model": "openrouter/*", "litellm_credential_name": PROBE_CRED}},
        )
        expanded = [d["name"] for d in deployments(proxy, PROBE_TOKEN) if d["name"] != prefixed]
        record(
            "C1 wildcard model_name expands",
            w_code == 200 and PROBE_PREFIX not in expanded,
            f"model/new={w_code} extra_rows={len(expanded)} wildcard_stored_verbatim={PROBE_PREFIX in expanded} "
            "(extra rows that are not the requested name are the expansion; a grant still uses this pattern)",
        )

        # --- Gate C2: unknown credential name at create ---
        # Decides whether the app must order credential-before-deployment itself.
        code2, res2 = proxy.call(
            "POST",
            "/model/new",
            {"model_name": f"{PROBE_TOKEN}/openrouter/probe2/x", "litellm_params": {"model": args.model, "litellm_credential_name": "no-such-credential"}},
        )
        record(
            "C2 unknown credential at create",
            code2 == 400,
            f"status={code2} body={str(res2)[:120]} — 400 means the proxy enforces wiring order; anything else means we must order it ourselves",
        )

        # --- Baseline: what does the PLATFORM credential's refusal sound like? ---
        _, plat = chat(proxy, tenant_key or master, args.model)
        plat_sig = signature(plat)
        print(f"platform-route signature: {plat_sig[:150]}")

        # --- Gate D: the org's own key dials the org credential ---
        code3, gend = proxy.call(
            "POST",
            "/key/generate",
            {"key_alias": f"{PROBE_TEAM}-key", "models": [PROBE_PREFIX], "metadata": {"fleet_org": "byok-probe"}},
        )
        probe_token = gend.get("key") or ""
        d_status, d_body = chat(proxy, probe_token, prefixed)
        d_sig = signature(d_body)
        record(
            "D prefixed call dials its credential",
            bool(probe_token) and d_sig != plat_sig,
            f"generate={code3} status={d_status} sig_matches_platform_credential={d_sig == plat_sig} error={d_sig[:140]}",
        )

        # --- Gate E: the decisive non-hijack control ---
        # The same upstream model, requested WITHOUT the prefix, must still be served by the
        # platform wildcard. Status cannot decide this while the platform key is expired, so
        # the credential named in the refusal does.
        if tenant_key:
            e_status, e_body = chat(proxy, tenant_key, args.model)
            e_sig = signature(e_body)
            record(
                "E unprefixed call keeps the platform key",
                e_sig == plat_sig and PROBE_CRED not in e_sig,
                f"status={e_status} signature_drifted_from_platform={e_sig != plat_sig} e={e_sig[:140]}",
            )
            # --- Gate F: the prefixed name is not callable by a key that lacks it ---
            f_status, f_body = chat(proxy, tenant_key, prefixed)
            record(
                "F another org cannot dial the prefixed alias",
                f_status in (401, 403, 404),
                f"status={f_status} error={str(f_body)[:140]}",
            )
        else:
            record("E unprefixed call keeps the platform key", False, f"no tenant key at {args.tenant_ns}/{args.tenant_secret}")

        # --- Gate G: keys confined to inference routes still work ---
        # The rogue body is well-formed on purpose: a 422 from a missing field would be
        # mistaken for the 403 we are looking for.
        code4, gen2 = proxy.call(
            "POST",
            "/key/generate",
            {"key_alias": f"{PROBE_TEAM}-routes-key", "models": [PROBE_PREFIX], "allowed_routes": ["llm_api_routes"]},
        )
        restricted = gen2.get("key") or ""
        ok_chat = chat(proxy, restricted, prefixed)[0] if restricted else 0
        code_try = (
            proxy.call(
                "POST",
                "/credentials",
                {"credential_name": "byok-probe-rogue", "credential_info": {}, "credential_values": {"api_key": "x"}},
                token=restricted,
            )[0]
            if restricted
            else 0
        )
        read_plain = proxy.call("GET", "/credentials", token=probe_token) if probe_token else (0, {})
        names = sorted(c.get("credential_name", "?") for c in (read_plain[1].get("credentials") or []))
        record(
            "G allowed_routes confines a tenant key",
            bool(restricted) and ok_chat != 0 and code_try == 403,
            f"generate={code4} chat_status={ok_chat} POST_credentials={code_try}",
        )
        # The read half is the leak that matters on a shared proxy: if any tenant virtual key
        # can list credentials, one org sees every other org's credential names.
        record(
            "G2 tenant key cannot list credentials",
            read_plain[0] in (401, 403) or PROBE_CRED not in names,
            f"status={read_plain[0]} names={names}",
        )

        # --- Gate H: the live grant list must gain the prefix ---
        # Probed 2026-12-06: every tenant key grants `openrouter/*` AND the literal. Neither
        # matches a `<token>/openrouter/...` request (route() is anchored), so key/update must
        # add the org's own pattern — this is the grant surgery the team design was supposed
        # to avoid, and it is a far smaller change than access groups. Note the asymmetry gate
        # C1 establishes: the `*` is valid HERE (a grant list is matched, never expanded) and is
        # a trap as a model_name.
        _, ki = proxy.call("GET", "/key/info", token=tenant_key) if tenant_key else (0, {})
        grants = ((ki.get("info") or {}).get("models")) or (ki.get("models") if isinstance(ki.get("models"), list) else [])
        record(
            "H live key grants need the org prefix",
            PROBE_PREFIX not in (grants or []) and "openrouter/*" in (grants or []),
            f"team={(ki.get('info') or {}).get('team_id') or ki.get('team_id')} models={grants} (expected: contains the wildcard, not the probe prefix — so a rewire must grant it)",
        )
    finally:
        if args.keep:
            print("-- keep: probe objects left in place")
        else:
            cleanup(proxy, aliases, [PROBE_TEAM])
        fwd.terminate()
        try:
            fwd.wait(timeout=10)
        except Exception:
            fwd.kill()

    print("\n=== probe result ===")
    for gate, verdict, detail in results:
        print(f"{verdict:4}  {gate}\n      {detail}")
    failed = [g for g, v, _ in results if v == "FAIL"]
    if failed:
        print(f"\nFAILED: {', '.join(failed)}")
        return 1
    print("\nAll gates passed: per-tenant credentials via org-prefixed aliases are viable.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
