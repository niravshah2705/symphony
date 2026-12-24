#!/usr/bin/env python3
"""Fleet-local tenant onboarding companion: one script for the whole BFF flow.

Mirrors fleet-local/apps/control-plane/src/onboarding/ (machine.ts, names.ts,
steps/*) and clients/*. Default is dry-run: it PRINTS the helm/kubectl/curl
commands; --apply / --exec run them.

Subcommands:
  steps   review the onboarding + offboarding step DAG
  crds    install/verify all cluster CRDs and base helm releases
  tenant  derive tenant names + helm install of the kagent-tenant chart
  curls   curl commands for every external service the onboarding touches
"""

import argparse
import json
import os
import re
import shlex
import subprocess
import sys

# ---------------------------------------------------------------- constants

# fleet-local/packages/shared/src/index.ts ONBOARDING_STEPS / OFFBOARDING_STEPS
ONBOARDING_STEPS = [
    ("org", 1, []),
    ("namespace", 6, ["org"]),
    ("project", 2, ["org"]),
    ("plan", 10, ["org"]),
    ("flexprice", 5, ["org", "plan"]),
    ("key", 8, ["org", "project"]),
    ("workflow", 3, ["namespace", "key"]),
    ("agent", 7, ["workflow"]),
    ("attach", 4, ["project", "agent"]),
    ("limits", 9, ["flexprice", "key"]),
]
OFFBOARDING_STEPS = [
    ("release", 3, []),
    ("detach", 4, ["release"]),
    ("key", 8, ["release"]),
    ("workspace", 6, ["release"]),
    ("team", 2, ["key"]),
    ("namespace", 6, ["workspace", "key"]),
    ("substrate", 6, ["namespace"]),
    ("flexprice", 5, ["team"]),
    ("access", 1, ["substrate", "flexprice"]),
]

# Charts + pinned versions, exactly as fleet-local/scripts/setup/{s01,s03,s04,s06,s07}*.sh install them.
BASE_CHARTS = [
    ("ingress-nginx", "ingress-nginx/ingress-nginx", "4.10.1", "ingress-nginx", "s01-kind.sh"),
    ("metrics-server", "metrics-server/metrics-server", "3.14.0", "kube-system", "s04-metrics.sh"),
    ("litellm", "oci://ghcr.io/berriai/litellm-helm", "1.109.1", "litellm", "s03-litellm.sh"),
    ("langfuse", "oci://ghcr.io/langfuse/langfuse-k8s/charts/langfuse", "2.2.0", "langfuse", "20-langfuse.sh"),
    ("substrate-crds", "oci://ghcr.io/kagent-dev/substrate/helm/substrate-crds", "1.0.1", "ate-system", "s06-substrate.sh"),
    ("substrate", "oci://ghcr.io/kagent-dev/substrate/helm/substrate", "1.0.1", "ate-system", "s06-substrate.sh"),
    ("kagent-crds", "oci://ghcr.io/kagent-dev/kagent/helm/kagent-crds", "1.1.0", "kagent", "s07-kagent.sh"),
    ("kagent", "oci://ghcr.io/kagent-dev/kagent/helm/kagent", "1.1.0", "kagent", "s07-kagent.sh"),
]

# api.kagent.dev/v1alpha3 kinds rendered by deploy/charts/kagent-tenant + ate.dev WorkerPool.
TENANT_CRDS = [f"{plural}.api.kagent.dev" for plural in
               ("agents", "agenttemplates", "egresspolicies", "harnesses", "modelconfigs", "remotemcpservers")]
TENANT_CRDS.append("workerpools.ate.dev")

CR_PLURAL = {"Agent": "agents", "AgentTemplate": "agenttemplates", "EgressPolicy": "egresspolicies",
             "Harness": "harnesses", "ModelConfig": "modelconfigs", "RemoteMCPServer": "remotemcpservers",
             "WorkerPool": "workerpools"}

NAME_LIMIT = 63  # names.ts: k8s name cap asserted by assertNamesFit()
SHARED_NAMESPACE = "tenant-common"  # names.ts SHARED_NAMESPACE
TENANT_CHART = os.environ.get("TENANT_CHART_PATH",
                              os.path.join(os.path.dirname(__file__), "..", "deploy", "charts", "kagent-tenant"))

# config.ts defaults
LITELLM_URL = os.environ.get("LITELLM_URL", "http://litellm.litellm.svc.cluster.local:4000")
LITELLM_MASTER_KEY = os.environ.get("LITELLM_MASTER_KEY", "$LITELLM_MASTER_KEY")
FLEXPRICE_API_URL = os.environ.get("FLEXPRICE_API_URL", "http://flexprice-api.flexprice.svc.cluster.local")
FLEXPRICE_API_KEY = os.environ.get("FLEXPRICE_API_KEY", "$FLEXPRICE_API_KEY")
FLEXPRICE_ENV_ID = os.environ.get("FLEXPRICE_ENVIRONMENT_ID", "")
LANGFUSE_HOST = os.environ.get("LANGFUSE_HOST", "http://langfuse-web.langfuse.svc.cluster.local:3000")
OPENROUTER_API_BASE_URL = os.environ.get("OPENROUTER_API_BASE_URL", "https://openrouter.ai/api/v1")
QODER_AUTH_BASE_URL = os.environ.get("QODER_AUTH_BASE_URL", "https://openapi.qoder.sh")

# plan.ts bodies (mirror deploy/flexprice/{meters,prices-plan}.json)
PRICE_START = "2026-01-01T00:00:00Z"
CREDITS_METER = {"name": "ai-llm-token-credits", "event_name": "ai.usage",
                 "aggregation": {"type": "SUM", "field": "token_credits"}, "reset_usage": "BILLING_PERIOD"}
COMPUTE_METER = {"name": "actor-compute-credits", "event_name": "fleet.actor_compute",
                 "aggregation": {"type": "SUM", "field": "compute_credits"}, "reset_usage": "BILLING_PERIOD"}

# ---------------------------------------------------------------- tenant naming (names.ts)


def org_token(org_id: str) -> str:
    return re.sub("-", "", org_id)[:8]


def resolve_naming(org_id: str, org_slug: str, dedicated: bool = False,
                   project_slug: str = "default", agent_namespace: str | None = None) -> dict:
    token = ""
    if agent_namespace and agent_namespace.startswith("org-") or org_slug != org_id:
        mode = "legacy"
        d = {"namespace": f"org-{org_slug}", "release": f"{org_slug}-kagent-tenant",
             "secret": f"litellm-{org_slug}-{project_slug}", "workerPool": f"org-{org_slug}",
             "serviceAccount": f"org-{org_slug}-pool", "tenantId": org_slug,
             "namePrefix": f"{org_slug}-", "nameSuffix": ""}
    elif dedicated:
        mode = "dedicated"
        d = {"namespace": f"tenant-{org_id}", "release": "kagent", "secret": "secrets-litellm",
             "workerPool": f"pool-{org_id}", "serviceAccount": f"sa-{org_id}", "tenantId": org_id,
             "namePrefix": "", "nameSuffix": ""}
    else:
        mode = "shared"
        token = org_token(org_id)
        d = {"namespace": SHARED_NAMESPACE, "release": f"kagent-{token}",
             "secret": f"secrets-litellm-{token}", "workerPool": "pool-common",
             "serviceAccount": "sa-common", "tenantId": org_id,
             "namePrefix": "", "nameSuffix": f"-{token}"}
    d.update(mode=mode, token=token, orgId=org_id)
    obj = lambda kind, name: f"{d['namePrefix']}{kind}-{name}{d['nameSuffix']}"  # noqa: E731
    d["agent"] = lambda mid: obj("agent", f"{mid}-worker")
    d["model"] = lambda mid: obj("model", mid)
    d["template"] = lambda mid: obj("template", f"{mid}-coding")
    d["harness"] = lambda n: obj("harness", n)
    d["egress"] = lambda n: obj("egress", n)
    d["mcp"] = lambda n: obj("mcp", n)
    return d


def key_alias(org_id: str, project_id: str, runtime: str | None = None) -> str:
    return f"fleet:{org_id}:{project_id}:{runtime}" if runtime else f"fleet:{org_id}:{project_id}"


def assert_rfc1123(value: str, what: str) -> None:
    if not re.fullmatch(r"[a-z0-9](-?[a-z0-9]+)*", value):
        raise SystemExit(f"invalid {what} {value!r}: RFC1123 (lowercase alphanumerics and '-') required")


def assert_names_fit(n: dict, model_ids: list[str]) -> None:
    names = [n["namespace"], n["release"], n["secret"], n["workerPool"], n["serviceAccount"]]
    names += [n["agent"](m) for m in model_ids] + [n["model"](m) for m in model_ids] + [n["template"](m) for m in model_ids]
    bad = [x for x in names if len(x) > NAME_LIMIT]
    if bad:
        raise SystemExit(f"names too long (limit {NAME_LIMIT}): {bad}")


# ---------------------------------------------------------------- runner


def run_cmd(cmd: str, apply: bool) -> None:
    print(cmd)
    if not apply:
        return
    rc = subprocess.call(cmd, shell=True)
    if rc != 0:
        print(f"exit={rc}", file=sys.stderr)
        sys.exit(rc)


# ---------------------------------------------------------------- steps


def cmd_steps(_: argparse.Namespace) -> None:
    def table(title, steps):
        print(f"\n{title}")
        for sid, diagram, deps in steps:
            print(f"  {steps.index((sid, diagram, deps)) + 1:>2}. {sid:<10} (diagram {diagram:<2}) requires: {', '.join(deps) or '-'}")

    print("BFF onboarding DAG — fleet-local/apps/control-plane/src/onboarding/")
    print("  durable state per step in DB (db/onboarding.ts); machine retries x3 with exp backoff;")
    print("  resumable: a done step is skipped, a failed one is retried on the next run.")
    table("onboarding (POST /api/orgs -> wizard):", ONBOARDING_STEPS)
    print("  notes:")
    print("    namespace: shared mode only VERIFIES tenant-common+pool-common+sa-common+substrate gate (s07b)")
    print("    key:       LiteLLM virtual keys per (project,harness runtime) -> k8s Secret keys only, never the DB")
    print("    workflow:  helm upgrade --install kagent-tenant (ModelConfig/Harness/AgentTemplate/Agent/EgressPolicy/RemoteMCPServer)")
    print("    agent:     waits for every non-experimental Agent Ready (300s each, kubectl wait)")
    print("    limits:    team+key max_budget (credits) + Flexprice spend alert PUT")
    table("offboarding (order is load-bearing):", OFFBOARDING_STEPS)
    print("  key before namespace (raw sk-... only lives in the Secret);")
    print("  workspace before namespace (atelet sandboxes survive ns delete);")
    print("  flexprice second-to-last (cancel invoices the open period after compute stops);")
    print("  access last (never hide a half-torn-down org from its owner).")


# ---------------------------------------------------------------- crds


def cmd_crds(args: argparse.Namespace) -> None:
    ctx = f"--kube-context {shlex.quote(args.context)} " if args.context else ""
    print("# 1. base helm releases (all CRDs come from the -crds charts + litellm/langfuse deps)")
    for name, chart, version, ns, origin in BASE_CHARTS:
        create = "" if ns == "kube-system" else " --create-namespace"
        run_cmd(f'helm upgrade --install {name} {chart} --version {version} '
                f'-n {ns}{create} {ctx}--wait  # {origin}', args.apply)

    print("\n# 2. verify every CRD the tenant chart needs is Established")
    for crd in TENANT_CRDS:
        run_cmd(f"kubectl get crd {crd} "
                f"-o jsonpath='{{.status.conditions[?(@.type==\"Established\")].status}}' && echo '  {crd}'", args.apply)

    print("\n# 3. shared-mode cluster gate (namespace step fails closed without these)")
    run_cmd(f"kubectl get ns {SHARED_NAMESPACE} -o jsonpath='{{.metadata.labels.ate\\.dev/api-access}}' && echo  # must be true", args.apply)
    run_cmd(f"kubectl -n {SHARED_NAMESPACE} get serviceaccount sa-common workerpool pool-common", args.apply)
    print("# substrate credentialProvider gate (helm replaces lists -> read live, append, re-upgrade):")
    print(f"helm get values substrate -n ate-system -o json {ctx.strip()} | jq .credentialProvider.namespacePolicies")
    print("# to add an org's namespace, mirror onboarding/steps/namespace.ts ensureNamespacePolicy():")
    print(f"  helm upgrade substrate oci://ghcr.io/kagent-dev/substrate/helm/substrate --version 1.0.1 \\")
    print(f"    -n ate-system --reuse-values --set-json \"credentialProvider.namespacePolicies=[...existing..., {{\\\"atespace\\\":\\\"<ns>\\\",\\\"allowedNamespaces\\\":[\\\"<ns>\\\"]}}]\"")

    print("\n# 4. vendor + lint the tenant chart")
    run_cmd(f"ls {shlex.quote(TENANT_CHART)}/Chart.yaml", args.apply)
    run_cmd(f"helm template tenant-preview {shlex.quote(TENANT_CHART)} {ctx}--validate >/dev/null && echo 'chart lint OK'", args.apply)


# ---------------------------------------------------------------- tenant


def cmd_tenant(args: argparse.Namespace) -> None:
    model_ids = [m.strip() for m in args.models.split(",") if m.strip()]
    assert_rfc1123(args.org, "org id")
    assert_rfc1123(args.slug, "org slug")
    n = resolve_naming(args.org, args.slug, dedicated=args.dedicated, project_slug=args.project)
    assert_names_fit(n, model_ids)
    ctx = f"--kube-context {shlex.quote(args.context)} " if args.context else ""

    print(f"# mode={n['mode']} token={n['token'] or '-'} ns={n['namespace']} release={n['release']} secret={n['secret']}")
    print(f"# workerPool={n['workerPool']} serviceAccount={n['serviceAccount']}")
    for mid in model_ids:
        print(f"#   model {mid}: agent={n['agent'](mid)} modelconfig={n['model'](mid)} template={n['template'](mid)}")

    values_flag = f"-f {shlex.quote(args.values)}" if args.values else "{}"
    print(f"\n# values doc is owned by src/onboarding/tenant-values.ts buildTenantValues() — "
          f"supply the BFF-rendered JSON via --values; the command shape matches clients/k8s.ts helmUpgradeInstall():")
    run_cmd(f"helm upgrade --install {n['release']} {shlex.quote(TENANT_CHART)} "
            f"-n {n['namespace']} {values_flag} --wait=false {ctx}", args.apply)

    print("\n# expected CRs after the release (api.kagent.dev/v1alpha3 unless noted):")
    for kind in ("Agent", "AgentTemplate", "ModelConfig", "Harness", "EgressPolicy", "RemoteMCPServer", "WorkerPool"):
        group = "ate.dev" if kind == "WorkerPool" else "api.kagent.dev"
        print(f"  kubectl -n {n['namespace']} get {CR_PLURAL[kind]}.{group}")
    if not args.apply and args.render:
        run_cmd(f"helm template {n['release']} {shlex.quote(TENANT_CHART)} "
                f"-n {n['namespace']} {values_flag} {ctx}| grep -E '^kind:|^  name:'", True)


# ---------------------------------------------------------------- curls


def curl(method: str, url: str, *, headers: dict, body: dict | None = None, note: str = "") -> str:
    h = " ".join(f"-H {shlex.quote(f'{k}: {v}')}" for k, v in headers.items())
    b = f" -d {shlex.quote(json.dumps(body))}" if body is not None else ""
    x = "-X " + method if method != "GET" else ""
    line = f"curl -sSf {x} {h}{b} {shlex.quote(url)}"
    return (f"# {note}\n" if note else "") + line


def cmd_curls(args: argparse.Namespace) -> None:
    for flag, what in (("org", "org uuid"), ("project", "project uuid")):
        if getattr(args, flag):
            assert_rfc1123(getattr(args, flag), what)
    org = args.org or "<ORG_UUID>"
    project = args.project or "<PROJECT_UUID>"
    token = org_token(org) if args.org else "<8-HEX-ORG-TOKEN>"
    budget = {"max_budget": 1000, "budget_duration": os.environ.get("BUDGET_DURATION", "monthly")}

    lit = {"Authorization": f"Bearer {LITELLM_MASTER_KEY}", "Content-Type": "application/json"}
    flex = {"x-api-key": FLEXPRICE_API_KEY, "Content-Type": "application/json"}
    if FLEXPRICE_ENV_ID:
        flex["X-Environment-ID"] = FLEXPRICE_ENV_ID
    orouter = {"Authorization": "Bearer ${OPENROUTER_MANAGEMENT_KEY}", "Content-Type": "application/json"}

    commands: list[str] = []
    add = lambda *a, **k: commands.append(curl(*a, **k))  # noqa: E731

    # ---- step project + limits: LiteLLM teams (native budget enforcement)
    add("GET", f"{LITELLM_URL}/team/info?team_id={project}", headers=lit,
        note="project step: teamInfo() — 404 means mint below")
    add("POST", f"{LITELLM_URL}/team/new", headers=lit,
        body={"team_id": project, "models": [f"<catalog models + {token}/openrouter/*>"], **budget},
        note="project step: newTeam() — team_id = canonical project UUID, bare, no prefix")
    add("POST", f"{LITELLM_URL}/team/update", headers=lit, body={"team_id": project, **budget},
        note="limits step: updateTeam()")

    # ---- step key: per-(project,harness) virtual keys; the raw sk-... goes to the k8s Secret, never the DB
    add("POST", f"{LITELLM_URL}/key/generate", headers=lit,
        body={"key_alias": key_alias(org, project, "<runtime>"), "team_id": project,
              "models": ["<byokKeyGrants catalog>"], **budget,
              "metadata": {"fleet_org": org, "fleet_project": project, "fleet_harness": "<runtime>"}},
        note="key step: generateKey() per runtime — fleet_harness metadata is what fleet_identity.py attributes ai.usage by")
    add("POST", f"{LITELLM_URL}/key/generate", headers=lit,
        body={"key_alias": key_alias(org, project), "team_id": project,
              "models": ["<byokKeyGrants catalog>"], **budget,
              "metadata": {"fleet_org": org, "fleet_project": project}},
        note="key step: legacy bare `key` (no fleet_harness), minted only when the Secret lacks it")
    add("POST", f"{LITELLM_URL}/key/update", headers=lit, body={"key": "sk-<from-secret>", **budget},
        note="limits step: updateKey() — keys read back from Secret keys matching key*")
    add("POST", f"{LITELLM_URL}/key/delete", headers=lit, body={"keys": ["sk-<from-secret>"]},
        note="offboarding key step: delete BEFORE the namespace goes (raw key only lives in the Secret)")

    # ---- BYOK wiring (onboarding/byok.ts + openrouter client): credential + one deployment per catalog row
    add("POST", f"{LITELLM_URL}/credentials/new", headers=lit,
        body={"credential_name": f"byok-{token}", "credential_info": {},
              "credential_values": {"api_key": "sk-or-v1-<org openrouter key>"}},
        note="byok: credentialPut() — falls back to /credentials/update on 400-exists")
    add("POST", f"{LITELLM_URL}/model/new", headers=lit,
        body={"model_name": f"{token}/openrouter/<author>/<model>",
              "litellm_params": {"model": "openrouter/<author>/<model>", "litellm_credential_name": f"byok-{token}",
                                 "cache_control_injection_points": [
                                     {"location": "message", "role": "system", "control": {"type": "ephemeral"}},
                                     {"location": "message", "index": -1, "control": {"type": "ephemeral"}}]}},
        note="byok: newByokDeployment() — one row per model, NEVER a `*` in model_name (LiteLLM expands it wrong). "
             "cache_control_injection_points rides ONLY on an anthropic-shaped upstream (isCacheableUpstream); a "
             "nemotron/llama/mock row is sent without the key, byte-identical to before prompt caching. It is the "
             "mechanism here, not litellm_settings.enable_anthropic_prompt_caching, which the provider gate refuses "
             "for openrouter — verified by deploy/litellm/scripts/arc74-probe.py gates A1/A2/A4")
    add("GET", f"{LITELLM_URL}/model/info?page_size=500", headers=lit,
        note="byok: byokDeployments() — filter model_name startswith f'{token}/openrouter/', and read "
             "litellm_params.cache_control_injection_points back: ensureOpenRouterCredential decides what to "
             "re-mint from it, so a client that ignores the field makes the caching backfill a silent no-op")
    add("POST", f"{LITELLM_URL}/key/update", headers=lit,
        body={"key": "sk-<from-secret>", "models": ["<litellmModelList catalog>", f"{token}/openrouter/*"]},
        note="byok: updateKeyModels() — the org pattern grant is required; openrouter/* alone cannot match <token>/openrouter/...")

    # ---- step plan: one global Flexprice plan, resolved by name
    add("GET", f"{FLEXPRICE_API_URL}/v1/meters", headers=flex, note="plan step: findMeterByName('ai-llm-token-credits')")
    add("POST", f"{FLEXPRICE_API_URL}/v1/meters", headers=flex, body=CREDITS_METER, note="plan step: credits meter")
    add("POST", f"{FLEXPRICE_API_URL}/v1/meters", headers=flex, body=COMPUTE_METER, note="plan step: compute meter — distinct name, not a re-created actor-compute")
    add("POST", f"{FLEXPRICE_API_URL}/v1/plans", headers=flex,
        body={"name": "${FLEXPRICE_PLAN_NAME}", "description": "Org-level platform fee + AI usage + fleet compute, billed in credits (1 credit = ₹1)",
              "currency": "INR", "interval": "monthly", "interval_count": 1}, note="plan step: createPlan() when the name lookup misses")
    add("POST", f"{FLEXPRICE_API_URL}/v1/prices", headers=flex,
        body={"display_name": "Platform Fee (Credits)", "amount": "0", "currency": "INR", "entity_type": "PLAN",
              "entity_id": "<plan_id>", "type": "FIXED", "price_unit_type": "FIAT", "billing_period": "MONTHLY",
              "billing_period_count": 1, "billing_model": "FLAT_FEE", "invoice_cadence": "ADVANCE", "start_date": PRICE_START},
        note="plan step: platform fee row")
    add("POST", f"{FLEXPRICE_API_URL}/v1/prices", headers=flex,
        body={"display_name": "AI Usage (Credits)", "amount": "1", "currency": "INR", "entity_type": "PLAN",
              "entity_id": "<plan_id>", "type": "USAGE", "price_unit_type": "FIAT", "billing_period": "MONTHLY",
              "billing_period_count": 1, "billing_model": "PACKAGE", "meter_id": "<credits_meter_id>",
              "invoice_cadence": "ARREAR", "transform_quantity": {"divide_by": 1}, "start_date": PRICE_START},
        note="plan step: credits price row")
    add("POST", f"{FLEXPRICE_API_URL}/v1/prices", headers=flex,
        body={"display_name": "Fleet Compute (Credits)", "amount": "1", "currency": "INR", "entity_type": "PLAN",
              "entity_id": "<plan_id>", "type": "USAGE", "price_unit_type": "FIAT", "billing_period": "MONTHLY",
              "billing_period_count": 1, "billing_model": "FLAT_FEE", "meter_id": "<compute_meter_id>",
              "invoice_cadence": "ARREAR", "start_date": PRICE_START},
        note="plan step: compute price row — FLAT_FEE so fractional credits are not ceiled to whole packs")

    # ---- step flexprice: customer + INR wallet + idempotent top-up + subscription
    add("GET", f"{FLEXPRICE_API_URL}/v1/customers?external_id={org}&limit=1", headers=flex,
        note="flexprice step: findCustomer() — external_id is the BARE org UUID")
    add("POST", f"{FLEXPRICE_API_URL}/v1/customers", headers=flex, body={"external_id": org, "name": "<ORG_NAME>"},
        note="flexprice step: createCustomer()")
    add("GET", f"{FLEXPRICE_API_URL}/v1/wallets?customer_id=<customer_id>&limit=100", headers=flex,
        note="flexprice step: listWallets() — MUST filter by customer_id: the API ignores it on an unfiltered list")
    add("POST", f"{FLEXPRICE_API_URL}/v1/wallets", headers=flex,
        body={"customer_id": "<customer_id>", "currency": "INR", "wallet_type": "PRE_PAID", "conversion_rate": 1},
        note="flexprice step: createWallet() when no INR wallet exists")
    add("POST", f"{FLEXPRICE_API_URL}/v1/wallets/<wallet_id>/top-up", headers=flex,
        body={"credits_to_add": "${DEFAULT_ORG_TOPUP_CREDITS}", "currency": "INR",
              "transaction_reason": "PURCHASED_CREDIT_INVOICED", "idempotency_key": f"{org}:flexprice:topup"},
        note="flexprice step: topupWallet() — invoiced (not DIRECT) so an invoice exists; idempotency key makes resume safe")
    add("POST", f"{FLEXPRICE_API_URL}/v1/invoices/<invoice_id>/payment", headers=flex, body={},
        note="flexprice step: payInvoice() — fallback when auto_complete_purchased_credit_transaction is off")
    add("GET", f"{FLEXPRICE_API_URL}/v1/subscriptions?customer_id=<customer_id>&limit=1", headers=flex,
        note="flexprice step: findSubscription()")
    add("POST", f"{FLEXPRICE_API_URL}/v1/subscriptions", headers=flex,
        body={"customer_id": "<customer_id>", "plan_id": "<plan_id>", "currency": "INR", "billing_period": "MONTHLY"},
        note="flexprice step: createSubscription() — every plan price row must exist BEFORE this (line-item snapshot)")
    add("PUT", f"{FLEXPRICE_API_URL}/v1/settings/subscription_alert_config", headers=flex,
        body={"value": {"alert_enabled": True}}, note="limits step: setAlertConfig()")
    add("POST", f"{FLEXPRICE_API_URL}/v1/subscriptions/<subscription_id>/cancel", headers=flex,
        body={"cancellation_type": "immediate", "cancel_immediately_invoice_policy": "generate_invoice"},
        note="offboarding flexprice step: cancel (never delete customer/wallet — audit trail keys on the bare UUID)")

    # ---- OpenRouter BYOK (org-scoped management key from the platform Secret)
    add("POST", f"{OPENROUTER_API_BASE_URL}/workspaces", headers=orouter,
        body={"name": "<ORG_NAME>", "slug": f"fleet-{token}", "description": f'fleet-local organisation "<ORG_NAME>"'},
        note="byok: createWorkspace() — slug from the org TOKEN, never the display name; conflict -> findWorkspaceBySlug")
    add("GET", f"{OPENROUTER_API_BASE_URL}/workspaces", headers=orouter, note="byok: findWorkspaceBySlug()")
    add("POST", f"{OPENROUTER_API_BASE_URL}/keys", headers=orouter,
        body={"name": "<ORG_NAME> inference", "workspace_id": "<workspace_id>"},
        note="byok: createInferenceKey() — add limit/limit_reset only when OPENROUTER_KEY_LIMIT_USD is set; plaintext key returns here once")
    add("GET", f"{OPENROUTER_API_BASE_URL}/key",
        headers={"Authorization": "Bearer sk-or-v1-<inference-key>"},
        note="keyStatus(): explain a 402/403 as cap vs outage — this one takes the inference key, not the management key")
    add("DELETE", f"{OPENROUTER_API_BASE_URL}/keys/<key_hash>", headers=orouter, note="offboarding: revokeKey() — by hash, which is why it is stored with the credential")

    # ---- Qoder job tokens (PAT seeded by t32; BFF only derives 24h jt-)
    add("POST", f"{QODER_AUTH_BASE_URL}/api/v1/jobToken/exchange", headers={"Content-Type": "application/json"},
        body={"personal_token": "pt-<QODER_PAT-from-secret>"},
        note="workflow step: mintQoderToken() before the release — jt-... goes to Secret key QODER_API_KEY the EgressPolicy substitutes")
    add("POST", f"{QODER_AUTH_BASE_URL}/api/v1/jobToken/refresh", headers={"Content-Type": "application/json"},
        body={"refresh_token": "<QODER_REFRESH_TOKEN-from-secret>"}, note="rotation path: refresh() while the old jt is still good")

    # ---- Langfuse trace read (unexposed; run in-cluster or via port-forward)
    add("GET", f"{LANGFUSE_HOST}/api/public/traces?limit=50",
        headers={"Authorization": "Basic $(printf '%s:%s' \"${LANGFUSE_PUBLIC_KEY}\" \"${LANGFUSE_SECRET_KEY}\" | base64)"},
        note="analytics read path — note the org uses /api/public/v2/observations; the legacy v1 endpoints 410 on the cloud tenant")

    sep = "\n\n"
    print(f"#!/usr/bin/env bash\nset -euo pipefail\n# curl commands mirroring the BFF onboarding external calls"
          f"  (org={org}, project={project})\n# env: LITELLM_MASTER_KEY, FLEXPRICE_API_KEY, OPENROUTER_MANAGEMENT_KEY, LANGFUSE_* — export before --exec\n"
          + sep.join(commands))

    if args.exec:
        for c in commands:
            body = c.split("\n")[-1]
            run_cmd(body, True)


# ---------------------------------------------------------------- main


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--context", help="kubectl/helm --kube-context")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("steps").set_defaults(fn=cmd_steps)

    c = sub.add_parser("crds", help="helm installs for all CRDs + base releases + gate checks")
    c.add_argument("--apply", action="store_true")
    c.set_defaults(fn=cmd_crds)

    t = sub.add_parser("tenant", help="kagent-tenant release for one org (workflow step)")
    t.add_argument("--org", required=True, help="org UUID")
    t.add_argument("--slug", help="org slug; == uuid means a new-mode org, different means legacy")
    t.add_argument("--project", default="default")
    t.add_argument("--dedicated", action="store_true", help="dedicated namespace mode (orgs.dedicated_pool)")
    t.add_argument("--models", default="mock,claude", help="catalog ids to expect Agents for")
    t.add_argument("--values", help="BFF-rendered tenant values JSON (tenant-values.ts output)")
    t.add_argument("--render", action="store_true", help="also helm template and list rendered kinds/names")
    t.add_argument("--apply", action="store_true")
    t.set_defaults(fn=cmd_tenant)

    x = sub.add_parser("curls", help="curl commands for every external service touched by onboarding")
    x.add_argument("--org", help="org UUID (fills tokens/aliases instead of placeholders)")
    x.add_argument("--project", help="project UUID")
    x.add_argument("--exec", action="store_true", help="run the curls (placeholders will fail; pass --org/--project and export keys)")
    x.set_defaults(fn=cmd_curls)

    args = p.parse_args()
    if args.cmd == "tenant" and not args.slug:
        args.slug = args.org  # uuid-slug orgs are the new-mode default
    args.fn(args)


if __name__ == "__main__":
    main()
