"""LiteLLM topic guardrail: keep fleet chat on application development.

A deterministic pre-call gate. It reads the last user turn, matches it against an
allow/block policy, and — for an off-topic verdict in `enforce` mode — answers the
request from a canned reply **without any provider call**, so an off-topic question
costs nothing.

Registered by dotted path in `proxy_config.litellm_settings.callbacks`
(values-base.yaml + values-patch.yaml), same as fleet_metadata.py.

Why a canned reply is produced by rewriting the request rather than by returning a
string: `LiteLLMLoggingObj.process_pre_call_hook_response` (proxy/utils.py:2324)
maps a hook's return value to `Exception` -> raise, `dict` -> the new request body,
`str` -> `RejectedRequestError` for completion / `HTTPException(400)` otherwise. A
string is therefore always an error, never an answer. The dict path is the only
non-error intercept available.

Within the dict, `mock_response` is what makes it free: litellm synthesizes the
completion from it and never opens a connection to the upstream. Verified live on this
build (1.108.14) with a deliberately dead `api_base`, so a connection WOULD have failed
loudly, and again end-to-end through the proxy route on 2026-12-07 with the gate in
enforce. Every shape below is measured, not inferred:
  * OpenAI `/v1/chat/completions` — mocked in both shapes; `stream: true` yields real SSE
    chunks carrying the policy reply.
  * Anthropic `/v1/messages` — mocked in both shapes. The non-streamed call returns a
    correct `content: [{text}]` message. THE STREAMED CALL RETURNS THAT SAME JSON DOCUMENT,
    NOT AN EVENT STREAM: the proxy answers `stream: true` with a single
    `application/json` body. The reply is delivered and no provider call is made, but an SDK
    client that requires SSE (`anthropic` python `messages.stream()`) has to tolerate a
    non-event-stream body — that is a CLIENT question, no longer a LiteLLM one, and it is
    what still gates enforcing the `claude` harness. See
    "OPEN BEFORE ENFORCING" in fleet-local/docs/SETUP-ENVIRONMENT.md.
`data["model"]` is rewritten to the zero-cost fallback deployment as well, so if a
future build stops honoring `mock_response` the request lands on the local mock rather
than a paid provider.

The one thing the rewrite cannot do is reach the billing payload: this LiteLLM
version snapshots the standard logging payload at ingestion, before any pre-call
hook runs (see fleet_identity.py). `slp["model_group"]` therefore still names the
model the caller asked for, while the tokens in the event are the synthetic ones
`mock_response` invents — which would debit a real wallet for a call that never
happened. That is why the verdict is carried to log time by call id and
`_to_event` skips the event outright, instead of the model name being overwritten
and the audit trail losing what was actually requested.
"""

import json
import logging
import os
import re
import sys
import time
from collections import OrderedDict

from litellm.integrations.custom_logger import CustomLogger

from fleet_identity import headers_dict

logger = logging.getLogger("topic_guardrail")

# The decision record is the deliverable, so the logger has to actually emit one.
# Measured live on this build (2026-12-07): the proxy process root logger sits at WARNING
# with NO handlers, which makes every child logger NOTSET/inheriting and drops an INFO
# record against logging.lastResort's WARNING floor. With a plain getLogger(...).info(...)
# an enforcing deployment writes replies and a shadowing deployment writes NOTHING, so the
# false-positive measurement that gates shadow -> enforce reads as "no traffic was
# evaluated" — the silent-failure mode this callback exists to avoid. Own the sink instead
# of inheriting it: level, handler, and propagate=False so the line appears exactly once
# whether or not LiteLLM later attaches its own root handler.
if not logger.handlers:
    _decision_sink = logging.StreamHandler(sys.stdout)
    # %(message)s only: _record already writes the JSON, and prefixing it would break the
    # `grep -o '{...}'` readers documented in SETUP-ENVIRONMENT.md.
    _decision_sink.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(_decision_sink)
    logger.setLevel(logging.INFO)
    logger.propagate = False

# Chat surfaces only. Embeddings, transcription, images, rerank, passthrough and MCP
# calls carry no user turn to police and would all be wrongly intercepted.
#
# Every name here is a real member of litellm.proxy._types.CallTypes, checked against the
# installed proxy (1.108.14) rather than from memory: a typo in this set does not raise,
# it silently gates nothing. `aresponses`/`responses` are deliberately ABSENT — the codex
# leg runs apiFormat: responses (apps/control-plane/src/onboarding/tenant-values.ts:321),
# so its text rides on `input` rather than `messages` and would need a third extraction
# shape. A codex turn is also agent work, which TOPIC_GUARDRAIL_HARNESSES exempts anyway.
# Consequence for anyone reading coverage: this gate polices the OpenAI chat-completions
# and Anthropic /v1/messages wires only.
_CHAT_CALL_TYPES = frozenset({
    "completion", "acompletion",
    "anthropic_messages", "aanthropic_messages",
    "text_completion", "atext_completion",
})

# Longest text considered, mirroring normalizeMessage's cap in
# packages/shared/src/agent/workspace-router.js — a pathological body must not turn
# rule matching into a regex DoS on the pod that every model call in the fleet crosses.
MAX_TEXT_CHARS = 8_000

# Decisions kept between the pre-call hook and the logging event, for the billing
# skip. The pod runs a single `litellm --config` process (values-base.yaml:38-39), so
# an in-process map is sound; the bound is only so a request rejected before logging
# can't grow it without limit.
_PENDING_LIMIT = 2_000

# Characters that are ordinary literals inside a domain term. A term built only from
# these is matched as a literal; anything else (grouping, alternation, classes,
# quantifiers, anchors, backslashes) is treated as a regex, which is how a rule author
# opts into a group like `(flight|hotel) booking`. The split matters because the
# obvious alternative — regex by default — silently turns an authored `c++` into `c+`.
_WORD_SAFE = re.compile(r"^[\w \-'’/.+#%&@]+$")
_WORD_EDGE = re.compile(r"\w")


def _truthy(value: str) -> bool:
    return str(value or "").strip().lower() == "true"


def compile_alternative(raw: str) -> re.Pattern:
    """Compile one policy term.

    A literal term is escaped and given whole-word boundaries, so "news" cannot match
    "newsletter". A boundary is only applied at an end that actually touches a word
    character: `\\b` after a punctuation-final term such as "c++" would demand a
    following word character and silently never match "c++ today".
    """
    text = str(raw or "").strip()
    if not text:
        raise ValueError("empty pattern")
    if _WORD_SAFE.match(text):
        head = r"\b" if _WORD_EDGE.match(text[0]) else ""
        tail = r"\b" if _WORD_EDGE.match(text[-1]) else ""
        text = head + re.escape(text) + tail
    return re.compile(text, re.IGNORECASE)


def _rule_matches(rule: dict, text: str) -> str:
    """A rule matches when EVERY `allOf` group matches and at least one `any`
    pattern matches. Requiring the conjunction is the load-bearing part: it is what
    keeps "how do I build a weather app" allowed even though `weather` is a block
    term, and it is copied from workspace-router.js:88-108, which demands both a
    change-verb and an implementation-noun before it will call something a task."""
    for group in rule.get("allOf") or []:
        alternatives = group if isinstance(group, list) else [group]
        if not any(compile_alternative(a).search(text) for a in alternatives if str(a).strip()):
            return ""
    for pattern in rule.get("any") or []:
        if compile_alternative(pattern).search(text):
            return str(rule.get("id") or "")
    if not (rule.get("any") or []) and (rule.get("allOf") or []):
        return str(rule.get("id") or "")
    return ""


def user_text(data: dict) -> str:
    """The last user turn, from either wire shape.

    kagent points `anthropicBaseUrl` at this proxy (kagent-tenant/values.yaml:67), so
    the claude harness arrives as `/v1/messages` — `system` plus `content[]` blocks —
    not only as an OpenAI `messages[]` of strings. Anthropic's `system` is excluded on
    purpose: it is the harness's own prompt, and policing it would grade our wording
    instead of the user's question.
    """
    messages = data.get("messages")
    if not isinstance(messages, list):
        return ""
    for message in reversed(messages):
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str):
            return _normalize(content)
        if isinstance(content, list):
            parts = []
            for block in content:
                if isinstance(block, dict) and block.get("type") in ("text", "input_text"):
                    parts.append(str(block.get("text") or ""))
                elif isinstance(block, str):
                    parts.append(block)
            return _normalize(" ".join(parts))
    return ""


def _normalize(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()[:MAX_TEXT_CHARS]


class PolicyError(Exception):
    """The policy file is unreadable, malformed, or empty — see `load_policy`, which
    treats this as fail-open deliberately."""


class Policy:
    __slots__ = ("version", "allow", "block", "reply", "source")

    def __init__(self, version, allow, block, reply, source):
        self.version = version
        self.allow = allow
        self.block = block
        self.reply = reply
        self.source = source

    def verdict(self, text: str) -> tuple:
        """Returns (decision, rule_id). Allow is evaluated first and wins: the
        question this feature exists to answer is "is this app work", so an
        app-development signal outranks an off-topic keyword rather than the reverse."""
        for rule in self.allow:
            rule_id = _rule_matches(rule, text)
            if rule_id:
                return "allow", rule_id
        for rule in self.block:
            rule_id = _rule_matches(rule, text)
            if rule_id:
                return "block", rule_id
        return "fallback", ""


def parse_policy(raw: str, source: str) -> Policy:
    doc = json.loads(raw)
    if not isinstance(doc, dict):
        raise PolicyError("policy root is not an object")
    allow = [r for r in (doc.get("allow") or []) if isinstance(r, dict)]
    block = [r for r in (doc.get("block") or []) if isinstance(r, dict)]
    if not block:
        # A policy with nothing to block is not a restricted policy; accepting it
        # would let an edit that mangles `block` read as "governance is on".
        raise PolicyError("policy has no block rules")
    # Fail fast on a typo'd pattern here rather than per request, but only drop the
    # offending rule: one bad regex must not switch governance off for the fleet.
    for bucket in (allow, block):
        for rule in list(bucket):
            terms = list(rule.get("allOf") or []) + list(rule.get("any") or [])
            flat = [t for group in terms for t in (group if isinstance(group, list) else [group])]
            try:
                for term in flat:
                    compile_alternative(term)
            except (re.error, ValueError):
                bucket.remove(rule)
                logger.warning(
                    json.dumps({"logger": "topic_guardrail", "decision": "policy_error",
                                "detail": "uncompilable_rule", "rule": str(rule.get("id") or "")})
                )
    return Policy(
        version=doc.get("version"),
        allow=allow,
        block=block,
        reply=str(doc.get("reply") or "").strip(),
        source=source,
    )


class TopicGuardrail(CustomLogger):
    """Env-gated, deterministic topic gate.

    `TOPIC_GUARDRAIL_ENABLED=false` (the default) makes the hook return the request
    unchanged — the same kill-switch discipline as `LLM_GATEWAY_ENABLED`, so an
    unconfigured deployment behaves byte-for-byte as it did before this callback
    existed.
    """

    # ProxyLogging skips the entire per-request callback walk unless something in
    # litellm.callbacks advertises it (proxy/utils.py:3039-3046). Two independent
    # signals exist; this class sets both, so the gate survives a deployment that
    # turns on guardrails-only mode:
    #   * overriding async_pre_call_hook at all -> has_pre_call_override (utils.py:3448)
    #   * enforces_request_content -> has_content_enforcer (utils.py:3449-3451), the
    #     signal that keeps the walk alive when guardrails_only would otherwise skip it.
    # litellm.integrations.custom_logger.CustomLogger.enforces_request_content:70
    enforces_request_content = True

    def __init__(self):
        self._policy = None
        self._policy_mtime = None
        self._policy_failed_at = 0.0
        self._pending = OrderedDict()

    # ---- configuration -----------------------------------------------------

    def _config(self) -> dict:
        env = os.environ
        return {
            "enabled": _truthy(env.get("TOPIC_GUARDRAIL_ENABLED")),
            "mode": (env.get("TOPIC_GUARDRAIL_MODE") or "shadow").strip().lower(),
            "scope": (env.get("TOPIC_GUARDRAIL_SCOPE") or "harness-list").strip().lower(),
            "harnesses": {
                h.strip().lower()
                for h in (env.get("TOPIC_GUARDRAIL_HARNESSES") or "").split(",")
                if h.strip()
            },
            "policy_file": env.get("TOPIC_GUARDRAIL_POLICY_FILE") or "/callbacks/topic-policy.json",
            "fallback_model": (env.get("TOPIC_GUARDRAIL_FALLBACK_MODEL") or "mock-gpt").strip(),
            # What an unmatched prompt is. "allow" makes the gate a denylist (only the
            # block list is restricted) — the safe shape to roll out, and it cannot
            # intercept a legitimate dev question the list has not learned yet.
            # "block" makes it an allowlist: application development is permitted and
            # everything else is steered, which is the strict reading of "chat should
            # focus on application development" — but it needs the allow rules tuned
            # first or it will reject real work.
            "fallback": (env.get("TOPIC_GUARDRAIL_FALLBACK") or "allow").strip().lower(),
        }

    # ---- policy load ------------------------------------------------------

    def _load_policy(self, path: str):
        """Returns a Policy or None. Fail-open by design: this proxy carries every
        model call in the fleet, so a JSON typo would take down all agent runs to
        police chat topic. Closing on error is the right call for credentials and
        authorization, where closing protects one tenant; it is the wrong call here.
        The failure is logged as `policy_error` so it is alertable rather than quiet.
        """
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            mtime = None
        if self._policy is not None and mtime is not None and mtime == self._policy_mtime:
            return self._policy
        # A missing/unreadable file is retried at most once a minute, so a broken mount
        # does not pay a filesystem error per request.
        if mtime is None and (time.time() - self._policy_failed_at) < 60 and self._policy is None:
            return None
        try:
            with open(path, "r", encoding="utf-8") as handle:
                policy = parse_policy(handle.read(), path)
        except (OSError, ValueError, PolicyError) as error:
            self._policy = None
            self._policy_failed_at = time.time()
            self._record({"decision": "policy_error", "detail": type(error).__name__})
            return None
        self._policy = policy
        self._policy_mtime = mtime
        return policy

    # ---- identity ---------------------------------------------------------

    def _headers(self, data: dict) -> dict:
        headers = {}
        for source in (
            (data.get("proxy_server_request") or {}).get("headers"),
            data.get("headers"),
            (data.get("litellm_metadata") or {}).get("headers"),
            (data.get("metadata") or {}).get("headers"),
        ):
            if source:
                headers.update(headers_dict(source))
        return headers

    def _identity(self, data: dict, user_api_key_dict) -> dict:
        """Key metadata outranks headers, exactly as identity_from_slp reasons: a
        harness-pinned key is per-tenant by construction, a header is whatever the
        caller sent.

        Both values are RUNTIME names here (kagent, claude, codex, deepagent, ...) —
        steps/key.ts:64 stamps metadata.fleet_harness with the catalog entry's runtime,
        and x-fleet-harness-id is harnessFor(). TOPIC_GUARDRAIL_HARNESSES must therefore
        list runtimes; a product-surface word matches nothing, and test_litellm_values.py
        keeps that from drifting.
        """
        from fleet_identity import identity_from_headers

        key_meta = getattr(user_api_key_dict, "metadata", None)
        key_meta = key_meta if isinstance(key_meta, dict) else {}
        ident = identity_from_headers(self._headers(data))
        harness = key_meta.get("fleet_harness") or ident["harness"] or ""
        return {
            "harness": str(harness).lower(),
            "org": str(key_meta.get("fleet_org") or getattr(user_api_key_dict, "org_id", "") or ident["org"]),
        }

    def _in_scope(self, config: dict, identity: dict) -> bool:
        if config["scope"] == "all":
            return True
        # An unmarked harness falls OUT of the gate. That is the safe direction for
        # availability (no agent run is silently throttled by a chat policy) and the
        # unsafe one for coverage — so shadow mode must count harness="" separately to
        # show how much traffic the harness-list shape does not govern.
        return bool(identity["harness"]) and identity["harness"] in config["harnesses"]

    # ---- observability ----------------------------------------------------

    def _record(self, fields: dict) -> None:
        """One structured decision per evaluated request.

        Never the prompt, the matched substring, the reply, a header value or a key:
        the input is user-controlled and this line is written for every model call in
        the fleet. `matchedRule` is safe because rule ids are authored, not derived.
        """
        record = {"logger": "topic_guardrail"}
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
        if str(call_type or "") not in _CHAT_CALL_TYPES:
            return data

        started = time.time()
        identity = self._identity(data, user_api_key_dict)
        if not self._in_scope(config, identity):
            # Out of scope is not a verdict on the content; record it only when the
            # gate is otherwise live, so the ungoverned population stays visible.
            return data

        policy = self._load_policy(config["policy_file"])
        if policy is None:
            # fail-open, already recorded as policy_error
            return data

        text = user_text(data)
        if not text:
            self._record({"decision": "passthrough", "reason": "no_user_text",
                          "call_type": str(call_type), "harness": identity["harness"],
                          "org_id": identity["org"], "model": str(data.get("model") or "")})
            return data

        decision, rule_id = policy.verdict(text)
        if decision == "fallback" and config["fallback"] == "block":
            # Allowlist mode: no application-development signal means steer the turn.
            # Recorded as a block with rule "fallback" so shadow output can separate
            # keyword hits from unmatched-prompt rejections — they need different tuning.
            decision, rule_id = "block", "fallback"
        requested_model = str(data.get("model") or "")
        fields = {
            "decision": decision,
            "matched_rule": rule_id,
            "scope": config["scope"],
            "mode": config["mode"],
            "harness": identity["harness"],
            "org_id": identity["org"],
            "model": requested_model,
            "requested_model": requested_model,
            "call_type": str(call_type),
            "latency_ms": int((time.time() - started) * 1000),
        }

        if decision != "block":
            self._record(fields)
            return data

        if config["mode"] != "enforce":
            # Shadow: the verdict is recorded and nothing changes. Ship this way,
            # measure would_block / evaluated per harness and org, only then enforce.
            fields["decision"] = "would_block"
            self._record(fields)
            return data

        self._record(fields)
        # `data` at this point is the request body that `route_request` will read
        # (proxy_server reassigns data from pre_call_hook before routing), so the
        # rewrite below is what actually gets served.
        intercepted = dict(data)
        intercepted["model"] = config["fallback_model"] or intercepted["model"]
        # An empty reply would make the interception invisible: the caller gets a
        # blank completion and no signal that policy is misconfigured. Refuse to
        # intercept on a broken policy and let the request through instead.
        if not policy.reply:
            self._record({"decision": "policy_error", "detail": "empty_reply",
                          "harness": identity["harness"], "org_id": identity["org"]})
            return data
        intercepted["mock_response"] = policy.reply
        self._track(str(intercepted.get("litellm_call_id") or ""),
                    {"model": requested_model, "rule": rule_id, "org": identity["org"]})
        return intercepted

    # ---- logging hooks ----------------------------------------------------

    def _mark_intercepted(self, kwargs, response_obj) -> bool:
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
            # Authored marker, not derived from the request — the billing callback
            # trusts it to suppress an event for a call that never reached a provider.
            meta["fleet_topic_guardrail"] = "intercepted"
        self._record({"decision": "intercepted", "matched_rule": entry.get("rule", ""),
                      "org_id": entry.get("org", ""), "requested_model": entry.get("model", "")})
        return True

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._mark_intercepted(kwargs, response_obj)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._mark_intercepted(kwargs, response_obj)


topic_guard = TopicGuardrail()
