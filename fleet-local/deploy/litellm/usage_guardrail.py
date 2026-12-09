"""LiteLLM usage guardrail: refuse a call whose organization has no wallet left.

The pre-call half of the enforcement pair. `topic_guardrail.py` decides whether a
question is on-topic; this one decides whether the org asking it can still pay. It
reads an org's FlexPrice wallet state from the fleet usage API *before* the request
is routed and, for an exhausted org in `enforce` mode, answers or refuses without any
provider call — so an org that has run out of credit stops spending at the gateway
rather than at invoice-finalize.

Why the block is a rewrite rather than a raise: the mechanics are the ones
`topic_guardrail.py` measured on this build, and the reasoning is in its module
docstring — a hook's `str` return is always an error, never an answer, so the only
intercept that leaves a chat caller with something readable is `dict` +
`mock_response` + a zero-cost model. That is what this module does for the chat
wires. For every other call type there is no measured mocked-completion shape, so it
takes the other exit instead: a `str` return raises `RejectedRequestError` /
`HTTPException(400)` inside `process_pre_call_hook_response`, before routing, and no
provider connection is opened. An error is the right answer there — an exhausted org
calling an embedding endpoint has no reply to read, only a call to not make.

**The org is read from the virtual key, never from a request header.** That is the
one place this differs from `topic_guardrail._identity`, and it is not a style
choice: for the topic gate a spoofed header only mis-policed a question, while here
a spoofed `x-fleet-org-id` would let an exhausted tenant present a funded org's uuid
and walk straight through the gate. Key metadata (`fleet_org`, stamped by
control-plane key generate) and the key's own `org_id` are per-tenant by
construction; a header is whatever the caller sent. It also bounds the per-org lock
and cache maps below to the real tenant count rather than to attacker-chosen values.
A key carrying no org is recorded as `no_org` and passed through — that is the safe
direction for availability, and it is visible in the decision stream rather than
silent.

Fail mode defaults to OPEN, which is the opposite of what a billing gate wants and
the same call `topic_guardrail.py` makes: this proxy carries every model call in the
fleet, and a FlexPrice read outage that halted every agent run would cost more than
the spend it prevents — usage debits cannot overdraw a wallet. `exhausted` and
`negative` always block; only `unknown` consults `USAGE_GUARDRAIL_FAIL_MODE`, so
`closed` is available for an operator who wants the strict posture.
"""

import asyncio
import json
import logging
import os
import sys
import time
from collections import OrderedDict
from http.client import HTTPException
from urllib.parse import quote
from urllib.request import Request, urlopen

from litellm.integrations.custom_logger import CustomLogger

logger = logging.getLogger("usage_guardrail")

# Same reason as topic_guardrail: the proxy process root logger sits at WARNING with
# no handlers, so an inherited logger drops every INFO record and a shadow
# deployment reads as "no traffic was evaluated". Own the sink.
if not logger.handlers:
    _decision_sink = logging.StreamHandler(sys.stdout)
    _decision_sink.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(_decision_sink)
    logger.setLevel(logging.INFO)
    logger.propagate = False

# The vocabulary is packages/shared-core/src/billing/gate.js's, deliberately. A state
# invented here would be a state the orchestrator-side projection cannot express, and
# the two gates would disagree about the same wallet.
_STATES = frozenset({"available", "exhausted", "negative", "unknown"})
# `negative` blocks because the wallet is already overdrawn; `unknown` does not,
# because it means "we could not read", not "there is nothing left".
_BLOCKING_STATES = frozenset({"exhausted", "negative"})

# The call types whose mocked-completion shape is measured on this build — the same
# set topic_guardrail gates, and for the same reason: `mock_response` has been
# verified to short-circuit these and hand back a readable completion. Anything
# outside it is refused through the raise path instead (see the module docstring).
_REPLY_CALL_TYPES = frozenset({
    "completion", "acompletion",
    "anthropic_messages", "aanthropic_messages",
    "text_completion", "atext_completion",
})

# Decisions kept between the pre-call hook and the logging event, so a blocked call
# is not debited. The pod runs a single `litellm --config` process, so an in-process
# map is sound; the bound is only so a request rejected before logging cannot grow
# it without limit.
_PENDING_LIMIT = 2_000

# The refusal raised on the wires with no measured reply shape. Fixed text on
# purpose: it is the error body a caller sees, and it must not echo anything from the
# request.
_REFUSAL = "usage exhausted"

# A response body larger than this is not a usage envelope; reading it would only
# turn a misconfigured endpoint into a memory spike on the busiest pod in the fleet.
_MAX_BODY_BYTES = 65_536


def _truthy(value: str) -> bool:
    return str(value or "").strip().lower() == "true"


def _int(value: str, default: int) -> int:
    try:
        parsed = int(str(value or "").strip())
    except (TypeError, ValueError):
        return default
    return parsed if parsed > 0 else default


class UsageApiError(Exception):
    """The usage API could not be read, or answered with a shape we do not trust.

    Carries a reason, never a message from urllib: the endpoint URL is in-cluster
    addressing and this pod's stdout is read by whoever can read proxy logs.
    """


class UsageGuardrail(CustomLogger):
    """Env-gated wallet gate.

    `USAGE_GUARDRAIL_ENABLED=false` (the default) returns the request unchanged and
    performs no I/O, so an unconfigured deployment behaves byte-for-byte as it did
    before this callback existed.
    """

    # ProxyLogging skips the whole per-request callback walk unless a registered
    # callback advertises it (proxy/utils.py:3039-3046). Setting both signals keeps
    # the gate alive under guardrails_only. See topic_guardrail for the full note.
    enforces_request_content = True

    def __init__(self):
        self._cache = OrderedDict()
        self._locks = {}
        self._pending = OrderedDict()
        self._token_value = None
        self._token_mtime = None

    # ---- configuration -----------------------------------------------------

    def _config(self) -> dict:
        env = os.environ
        return {
            "enabled": _truthy(env.get("USAGE_GUARDRAIL_ENABLED")),
            "mode": (env.get("USAGE_GUARDRAIL_MODE") or "shadow").strip().lower(),
            "api_url": (env.get("USAGE_GUARDRAIL_API_URL") or "").strip(),
            "token_file": (env.get("USAGE_GUARDRAIL_API_TOKEN_FILE") or "").strip(),
            "timeout_ms": _int(env.get("USAGE_GUARDRAIL_TIMEOUT_MS"), 400),
            "cache_ttl_ms": _int(env.get("USAGE_GUARDRAIL_CACHE_TTL_MS"), 5_000),
            "stale_ms": _int(env.get("USAGE_GUARDRAIL_STALE_MS"), 30_000),
            "fail_mode": (env.get("USAGE_GUARDRAIL_FAIL_MODE") or "open").strip().lower(),
            "fallback_model": (env.get("USAGE_GUARDRAIL_FALLBACK_MODEL") or "mock-gpt").strip(),
            "reply": (env.get("USAGE_GUARDRAIL_REPLY") or "").strip(),
        }

    # ---- the usage API -----------------------------------------------------

    def _token(self, path: str) -> str:
        """The bearer for the usage API, re-read when the mounted file changes.

        A rotation lands as a new file on the same path, so caching by mtime is what
        makes the rollout of a new `FLEET_USAGE_GATE_TOKEN` take effect without a
        proxy restart. It is never logged and never placed in a decision record.
        """
        if not path:
            return ""
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            return ""
        if self._token_value is None or mtime != self._token_mtime:
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    self._token_value = handle.read().strip()
            except OSError:
                self._token_value = ""
            self._token_mtime = mtime
        return self._token_value or ""

    def _fetch(self, org: str, config: dict) -> dict:
        """Blocking read, run on the executor by `_state_for` — never on the loop."""
        url = f"{config['api_url'].rstrip('/')}/internal/usage-gate/{quote(org, safe='')}"
        headers = {"accept": "application/json"}
        token = self._token(config["token_file"])
        if token:
            headers["authorization"] = f"Bearer {token}"
        request = Request(url, headers=headers, method="GET")
        try:
            with urlopen(request, timeout=config["timeout_ms"] / 1000.0) as response:
                raw = response.read(_MAX_BODY_BYTES)
        except (OSError, HTTPException, ValueError) as error:
            raise UsageApiError(type(error).__name__) from None
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise UsageApiError("bad_json") from None
        if not isinstance(payload, dict):
            raise UsageApiError("bad_shape")
        state = str(payload.get("state") or "").strip().lower()
        if state not in _STATES:
            raise UsageApiError("bad_state")
        balance = payload.get("balance")
        if isinstance(balance, bool) or not isinstance(balance, (int, float)):
            balance = None
        return {"state": state, "balance": balance, "asOf": payload.get("asOf")}

    async def _state_for(self, org: str, config: dict) -> tuple:
        """(state entry, cache verdict) for one org.

        Single-flight per org: concurrent calls for the same tenant queue behind one
        read instead of opening one connection each against the API that also serves
        the orchestrator's own gate. The second caller then finds the entry fresh and
        never leaves the lock to fetch again.
        """
        now = time.monotonic()
        entry = self._cache.get(org)
        if entry and now < entry["expires"]:
            return entry, "hit"

        lock = self._locks.get(org)
        if lock is None:
            # Keyed by a KEY-derived org id (see the module docstring), so this map is
            # bounded by the tenant count rather than by anything a caller can choose.
            lock = self._locks[org] = asyncio.Lock()
        async with lock:
            now = time.monotonic()
            entry = self._cache.get(org)
            if entry and now < entry["expires"]:
                return entry, "hit"
            try:
                loop = asyncio.get_running_loop()
                fresh = await loop.run_in_executor(None, self._fetch, org, config)
            except UsageApiError:
                if entry and (now - entry["at"]) * 1000 < config["stale_ms"]:
                    # A brief FlexPrice blip must not flip a paying org to `unknown`
                    # and, under a closed fail mode, halt their runs.
                    return entry, "stale"
                # Cache the failure for the TTL as well. Without it an outage costs one
                # read per model call — the amplification gate.js's ERROR_RETRY_MS exists
                # to prevent — and the usage API is a single process the orchestrator's
                # own gate is reading through at the same time. A cold `unknown` is
                # already the fail-mode branch, so backing off changes nothing about the
                # verdict and everything about how hard the outage is felt.
                unknown = {"state": "unknown", "balance": None, "asOf": None,
                           "at": now, "expires": now + config["cache_ttl_ms"] / 1000.0}
                self._remember(org, unknown)
                return unknown, "error"
            fresh["at"] = now
            fresh["expires"] = now + config["cache_ttl_ms"] / 1000.0
            self._remember(org, fresh)
            return fresh, "miss"

    def _remember(self, org: str, entry: dict) -> None:
        self._cache[org] = entry
        while len(self._cache) > _PENDING_LIMIT:
            self._cache.popitem(last=False)

    # ---- observability -----------------------------------------------------

    def _record(self, fields: dict) -> None:
        """One structured decision per evaluated request.

        Never the prompt, a header value, a key or the bearer: this line is written
        for every model call in the fleet. `org_id` and `project_id` are safe because
        they are the key's own stamped ids.
        """
        record = {"logger": "usage_guardrail"}
        record.update(fields)
        logger.info(json.dumps(record, sort_keys=True))

    def _track(self, call_id: str, entry: dict) -> None:
        if not call_id:
            return
        self._pending[call_id] = entry
        while len(self._pending) > _PENDING_LIMIT:
            self._pending.popitem(last=False)

    def _take(self, call_id: str) -> dict:
        return self._pending.pop(str(call_id or ""), None) or {}

    # ---- hook -------------------------------------------------------------

    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
        config = self._config()
        if not config["enabled"] or not isinstance(data, dict):
            return data
        # An earlier callback already answered this call from `mock_response` at zero
        # cost. There is nothing left to spend, so the wallet round trip buys nothing.
        if data.get("mock_response"):
            return data

        started = time.monotonic()
        call_type = str(call_type or "")
        key_meta = getattr(user_api_key_dict, "metadata", None)
        key_meta = key_meta if isinstance(key_meta, dict) else {}
        org = str(key_meta.get("fleet_org") or getattr(user_api_key_dict, "org_id", "") or "").strip()
        # Recorded, never consulted: the verdict is org-scoped because the wallet is. FlexPrice
        # bills the organisation as the only customer — projects and users are usage breakdown
        # dimensions with no customer of their own — so there is no per-team balance to read.
        # Per-team limits stay LiteLLM's own `max_budget`, which onboarding already sets.
        project = str(
            key_meta.get("fleet_project") or getattr(user_api_key_dict, "team_id", "") or ""
        ).strip()
        if not org:
            self._record({"decision": "passthrough", "reason": "no_org", "call_type": call_type})
            return data
        if not config["api_url"]:
            # Enabled with nothing to read is a deployment mistake, not a verdict on
            # the tenant. Record it and pass through rather than blocking the fleet on
            # a value nobody set.
            self._record({"decision": "config_error", "detail": "no_api_url",
                          "org_id": org, "project_id": project, "call_type": call_type})
            return data

        entry, cache_verdict = await self._state_for(org, config)
        state = entry["state"]
        blocked = state in _BLOCKING_STATES or (
            state == "unknown" and config["fail_mode"] == "closed"
        )
        fields = {
            "decision": "block" if blocked else "allow",
            "state": state,
            "balance": entry.get("balance"),
            "mode": config["mode"],
            "cache": cache_verdict,
            "fail_mode": config["fail_mode"],
            "org_id": org,
            "project_id": project,
            "call_type": call_type,
            "latency_ms": int((time.monotonic() - started) * 1000),
        }
        if not blocked:
            self._record(fields)
            return data
        if config["mode"] != "enforce":
            fields["decision"] = "would_block"
            self._record(fields)
            return data

        self._record(fields)
        requested_model = str(data.get("model") or "")
        call_id = str(data.get("litellm_call_id") or "")
        tracked = {"model": requested_model, "org": org, "state": state}

        if call_type in _REPLY_CALL_TYPES:
            if not config["reply"]:
                # A blank canned reply would make the block invisible: the caller gets
                # an empty completion and no signal that anything is wrong. Refuse to
                # intercept on a broken config and let the request through instead.
                self._record({"decision": "config_error", "detail": "empty_reply",
                              "org_id": org, "project_id": project, "call_type": call_type})
                return data
            intercepted = dict(data)
            intercepted["model"] = config["fallback_model"] or intercepted["model"]
            intercepted["mock_response"] = config["reply"]
            self._track(call_id, tracked)
            return intercepted

        self._track(call_id, tracked)
        return _REFUSAL

    # ---- logging hooks ----------------------------------------------------

    def _mark_intercepted(self, kwargs) -> bool:
        call_id = str((kwargs or {}).get("litellm_call_id") or "")
        entry = self._take(call_id)
        if not entry:
            return False
        slp = (kwargs or {}).get("standard_logging_object")
        if isinstance(slp, dict):
            meta = slp.get("metadata")
            if not isinstance(meta, dict):
                meta = {}
                slp["metadata"] = meta
            # Authored marker, not derived from the request — flexprice_callback
            # trusts it to suppress an event for a call that never reached a provider.
            meta["fleet_usage_guardrail"] = "intercepted"
        self._record({"decision": "intercepted", "state": entry.get("state", ""),
                      "org_id": entry.get("org", ""), "requested_model": entry.get("model", "")})
        return True

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._mark_intercepted(kwargs)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._mark_intercepted(kwargs)


usage_guard = UsageGuardrail()
