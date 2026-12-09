"""LiteLLM proxy custom callback that forwards every request to FlexPrice.

Vendored for fleet-local with three contract changes vs flexprice/docs/litellm:
  * external_customer_id is the BARE org UUID (the "litellm-org:" prefix is
    dropped) so one canonical UUID identifies the org across every system.
  * the org comes from the virtual key's own metadata (`fleet_org`), not from
    `user_api_key_team_id` — a LiteLLM team is a fleet PROJECT, and FlexPrice
    customers are keyed by org, so the team id billed 87% of a tenant's spend to a
    uuid no customer row has. See fleet_identity.key_metadata.
  * every call carries an integer `token_credits`, taken from the gateway's own marked-up
    `response_cost` (cost_margin_config turns the USD cost map into credits) and from the
    platform rate card when the map has no number for the run, plus `status`/`error_type`,
    so failures are visible as calls rather than as zero-usage rows.

Deploy alongside the LiteLLM proxy (mounted file, next to config.yaml) and
register the *instance* in config.yaml:

    litellm_settings:
      callbacks: flexprice_callback.flexprice_logger

Required env vars:
    FLEXPRICE_API_URL      e.g. https://api.cloud.flexprice.io  (no /v1)
    FLEXPRICE_API_KEY      FlexPrice private key (x-api-key)
    FLEXPRICE_ENVIRONMENT_ID  optional; send as X-Environment-ID header
    FLEXPRICE_ENTITY_FROM  optional dotted metadata path overriding the billing
                           entity; the default is the resolved org, then "unknown".
    FLEXPRICE_BILLABLE_TAGS  optional comma list; default
                           "planning,skill,mcp,tool,plugin"
    FLEXPRICE_CREDIT_SCALE  optional integer wire scale for `token_credits`;
                           default 100 — 1 credit = 100 token credits, the figure the
                           managed stack's readers divide by. fleet-local sets 1: the
                           plan prices a token credit at ₹1, so the event must carry
                           WHOLE credits (ceil'd; 1 token credit = 1 credit = ₹1).
    FLEXPRICE_REQUIRE_COMPLETE  optional; when truthy an event missing one of
                           REQUIRED_FIELDS raises instead of logging. Tests/canaries
                           only — in a pod it would drop billable usage.
    FLEET_CREDIT_RATES_FILE   optional card path; default /callbacks/credit-rates.yaml

Retries are safe: each event carries event_id = LiteLLM request id and
FlexPrice dedups on it.
"""

import asyncio
import atexit
import json
import logging
import math
import os
import re
import time
import urllib.request

from litellm.integrations.custom_logger import CustomLogger

from credit_rates import TOKEN_CREDITS_PER_CREDIT, price_run, rate_card
from fleet_identity import headers_dict, identity_from_slp, key_metadata

logger = logging.getLogger("flexprice_callback")

FLEXPRICE_API_URL = os.environ.get("FLEXPRICE_API_URL", "").rstrip("/")
FLEXPRICE_API_KEY = os.environ.get("FLEXPRICE_API_KEY", "")
FLEXPRICE_ENVIRONMENT_ID = os.environ.get("FLEXPRICE_ENVIRONMENT_ID", "")
ENTITY_FROM = os.environ.get("FLEXPRICE_ENTITY_FROM", "")
BILLABLE_TAGS = [
    t.strip()
    for t in os.environ.get(
        "FLEXPRICE_BILLABLE_TAGS", "planning,skill,mcp,tool,plugin"
    ).split(",")
    if t.strip()
]

# The gateway's `cost_margin_config.global` is 99.0, i.e. a logged cost of 1.0 IS 1 credit
# (values are fractions: final = base + base*value, so 99.0 -> x100 of the base USD cost).
# At the default scale this is therefore only the credit -> token-credit step:
#   token_credits = round(response_cost * 100) = round(base_USD * 10000)
# and a $2/$5 model bills 200/500 credits per MTok. It must stay in step with the two
# gateway configs (deploy/litellm/config.yaml, fleet-local/deploy/litellm/values-base.yaml);
# a margin change there silently rescales every invoice from here.
SPEND_IS_CREDITS = True

# The wire scale of `token_credits`. 100 (the default) is the historical figure: the
# managed stack's readers (services/billing/src/usage-debit-job.js, flexprice-reads.js)
# divide the sum by TOKEN_CREDITS_PER_CREDIT, so the shipped default keeps their behavior
# byte-identical. fleet-local sets 1: its plan prices one token credit at ₹1 (1 token
# credit = 1 credit = ₹1), so the event must carry whole credits, ceil'd so a non-free run
# never bills 0. The property NAME stays `token_credits` either way — the deployed meter
# binds on that exact field.
CREDIT_SCALE = int(os.environ.get("FLEXPRICE_CREDIT_SCALE", "100"))


def _to_wire(tc100: int, credits=None) -> int:
    """Rescale a 100-unit card/gateway figure to CREDIT_SCALE (a no-op at the default)."""
    if CREDIT_SCALE == TOKEN_CREDITS_PER_CREDIT:
        return tc100
    base = credits if credits is not None else tc100 / TOKEN_CREDITS_PER_CREDIT
    return math.ceil(base * CREDIT_SCALE)

# The six fields a billing event must carry to be attributable and countable. A missing
# one is a data-quality bug in the stamping chain, never a reason to drop the row: a
# dropped event is unbilled usage the tenant did consume.
REQUIRED_FIELDS = (
    "organisation_id",
    "project_id",
    "user_id",
    "session_id",
    "harness",
    "model",
)
# Test/canary only. In a deployed pod this must stay false — see REQUIRED_FIELDS.
REQUIRE_COMPLETE = os.environ.get("FLEXPRICE_REQUIRE_COMPLETE", "").lower() in ("1", "true", "yes")

BUFFER_SIZE = int(os.environ.get("FLEXPRICE_BUFFER_SIZE", "200"))
FLUSH_SECONDS = float(os.environ.get("FLEXPRICE_FLUSH_SECONDS", "10"))
# The ceiling on unsent events. A FlexPrice outage must not turn into an OOMKill of the
# proxy, which is the one failure mode that answers chat with an error; dropping the
# oldest events past this cap is the lesser loss, and it is logged.
MAX_BUFFER = int(os.environ.get("FLEXPRICE_MAX_BUFFER", "5000"))


def _entity(meta: dict, ident: dict) -> str:
    if ENTITY_FROM:
        val = meta
        for part in ENTITY_FROM.split("."):
            val = val.get(part) if isinstance(val, dict) else None
        if val:
            return str(val)
    # `unknown` is correct for the master key and the dashboard keys: they belong to no
    # tenant, so there is no customer to bill. It is a bug for anything else, which is why
    # it is logged with the token sum instead of staying a silent id in the events table.
    org = ident["org"]
    if org:
        return org
    key_meta = key_metadata(meta)
    tokens = _num(meta.get("usage_object") or {})
    logger.warning(
        "flexprice_unattributed team_id=%s key_alias=%s key_meta_keys=%s total_tokens=%d",
        meta.get("user_api_key_team_id") or "", meta.get("user_api_key_alias") or "",
        sorted(key_meta.keys())[:8], tokens,
    )
    return "unknown"


def _num(value) -> int:
    if isinstance(value, dict):
        return _num(value.get("total_tokens"))
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _token_counts(meta: dict, slp: dict) -> dict:
    """The four priced token components, in the JS field names.

    LiteLLM folds cache reads into `prompt_tokens`; the JS path (pricing.js:41
    `tokenCountsOf`) treats them as separate components, where a cache read carries the
    card's `cache_read_inr_per_mtok` rather than the input rate. So the priced input is
    what is LEFT after the cache components, and the cache components travel with it —
    otherwise every cached token is billed at the full input rate, which is the opposite
    of what a cache row is for.
    """
    usage = meta.get("usage_object")
    usage = usage if isinstance(usage, dict) else {}
    details = usage.get("prompt_tokens_details")
    details = details if isinstance(details, dict) else {}
    cache_read = _num(details.get("cached_tokens") or usage.get("cache_read_input_tokens"))
    cache_write = _num(
        details.get("cache_creation_input_tokens") or usage.get("cache_creation_input_tokens")
    )
    prompt = _num(slp.get("prompt_tokens"))
    return {
        "inputTokens": max(0, prompt - cache_read - cache_write),
        "outputTokens": _num(slp.get("completion_tokens")),
        "cacheReadTokens": cache_read,
        "cacheWriteTokens": cache_write,
    }


_warned_missing: set = set()


def _missing_fields(props: dict) -> tuple:
    """The REQUIRED_FIELDS that arrived empty, in declaration order.

    Reported, never enforced by dropping: an incomplete event is still usage the tenant
    consumed, and a lost row is unbilled money rather than a fixed bug.
    """
    return tuple(f for f in REQUIRED_FIELDS if not str(props.get(f) or "").strip())


# A tenant with its own OpenRouter key asks LiteLLM for "<token>/openrouter/<author>/<model>",
# where <token> is the first eight hex characters of the org uuid; the router strips that segment
# before the upstream call, and logs the requested name as `model_group`. Stripping it here is what
# keeps the price and the meter on the catalog row: the card has no key with a tenant segment, so a
# prefixed name would fall through to the provider default — a `:free` route billed as if it were
# paid — and the same model would appear in FlexPrice under two different labels.
#
# The shape is deliberately narrow. A catalog model id never begins with eight hex characters and a
# slash, so anything else — `openrouter/...`, `gpt-4o`, `mock-gpt` — passes through untouched.
_ORG_TOKEN = re.compile(r"^[0-9a-f]{8}/(.+)$")


def catalog_model(name) -> str:
    """The card key a requested model name prices at, without the tenant's BYOK prefix."""
    stripped = str(name or "").strip()
    match = _ORG_TOKEN.match(stripped)
    return match.group(1) if match else stripped


def _card_is_free(model: str) -> bool:
    """True only when the card prices this model at an EXPLICIT zero — the free list.

    This is the difference between "this route is free on purpose" (mock-gpt, `*/:free`,
    a local ollama) and "nothing priced it". The first is a real zero and stays silent;
    the second is an unbilled run that must be countable, which is what `ZeroSpend` is for.
    """
    card = rate_card()
    if not card:
        return False
    row = card["models"].get(str(model or "").strip())
    if not row:
        return False
    return all(str(row.get(k) or "0") == "0" for k in ("input", "output", "cacheRead", "cacheWrite"))


def _gateway_spend(slp: dict):
    """The gateway's own marked-up cost for this call, in credits, or None if unpriced.

    `response_cost` already carries `cost_margin_config` (applied inside
    _response_cost_calculator before the breakdown is stored on the logging object), so no
    margin arithmetic happens here. `None` means the cost map does not price the model,
    which is not the same as `0.0`.
    """
    raw = slp.get("response_cost")
    if raw is None or raw == "":
        return None
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


def _price_success(model: str, provider: str, counts: dict, spend) -> tuple:
    """(token_credits, rate_match) for a successful call, gateway cost map first.

    The number is emitted at CREDIT_SCALE: the 100-unit historical figure by default,
    whole credits when the deployment sets the scale to 1 (fleet-local).

    `rate_match` names the AUTHORITY that produced the number: `Gateway` when the marked-up
    cost map priced the run, otherwise the card tier that did (Card / Provider / Default /
    Missing), since a deployment with no margin configured — or a provider the map has no
    entry for — still has to bill. `ZeroSpend` is the disagreement between the two: the map
    answered 0 for a model the card does NOT list as free. That is logged and billed from the
    card, not debited as a zero, because a cost map that lost a model must not silently
    become a free inference tier.
    """
    if spend:
        tc100 = round(spend * TOKEN_CREDITS_PER_CREDIT) if SPEND_IS_CREDITS else 0
        return _to_wire(tc100, spend if SPEND_IS_CREDITS else None), "Gateway"
    credits, match = price_run(model=model, provider=provider, counts=counts)
    if spend is not None and credits and not _card_is_free(model):
        return _to_wire(credits), "ZeroSpend"
    return _to_wire(credits), match


def _to_event(slp: dict) -> dict | None:
    meta = slp.get("metadata") or {}
    ident = identity_from_slp(slp)
    # A topic-guardrail or usage-guardrail interception answers the caller from
    # `mock_response` without ever contacting a provider (or refuses it outright), but it
    # still produces a logging payload carrying the synthetic token counts litellm invents
    # for a mocked completion. Billing that would debit a wallet for a call that never
    # happened, at the rate of a model that was never reached. The metadata marker is the
    # only channel that survives the trip: the payload is snapshotted before any pre-call
    # hook runs (see fleet_identity.py), so the guardrails stamp it at log time instead of
    # rewriting the model name — the audit record keeps what the caller actually asked for.
    # Both markers are checked because either gate can be the one that intercepted, and a
    # single-marker skip would bill every usage-blocked call.
    if isinstance(meta, dict) and (
        meta.get("fleet_topic_guardrail") == "intercepted"
        or meta.get("fleet_usage_guardrail") == "intercepted"
    ):
        logger.info(
            "flexprice_skip_intercepted model=%s org=%s request_id=%s",
            slp.get("model_group") or slp.get("model") or "",
            ident["org"] or "", slp.get("id") or "",
        )
        return None
    # request-level tags arrive via slp["request_tags"] (from litellm_metadata.tags
    # or key/team tag config); it also carries auto User-Agent pseudo-tags, so only
    # the configured billable tags count for meter routing.
    # The two extra sources exist because key-level `tags` are Enterprise-only on this
    # build (T-04: /key/generate with `tags` answers 403), and the claude/codex harnesses
    # reserve their own env and reject ModelConfig defaultHeaders (T-28), so a caller that
    # cannot touch the body can still send `x-fleet-tags`. A header tag can only move the
    # caller's OWN spend between billable meters — it never changes the price, which comes
    # from the card.
    rm = meta.get("requester_metadata") or {}
    headers = headers_dict(rm.get("headers")) if isinstance(rm, dict) else {}
    header_tags = [t.strip() for t in headers.get("x-fleet-tags", "").split(",")]
    raw_tags = (
        set(meta.get("tags") or []) | set(slp.get("tags") or [])
        | set(slp.get("request_tags") or []) | set(rm.get("tags") or []) | set(header_tags)
    )
    tags = raw_tags & set(BILLABLE_TAGS)
    # `status` is LiteLLM's own verdict (StandardLoggingPayload.status, a
    # "success"|"failure" literal) — not an inference from token counts, which is how a
    # zero-token failure used to be indistinguishable from a zero-token success.
    status = str(slp.get("status") or "success").lower()
    counts = _token_counts(meta, slp)
    # model_group is the name the caller asked for, which is the name the card is keyed
    # by; `model` is the upstream deployment (openrouter/anthropic/...) that a card row
    # would never match. A BYOK request carries the org's routing prefix in that name, and
    # `catalog_model` removes it so the run prices and meters as the catalog row it is.
    model = catalog_model(slp.get("model_group") or slp.get("model") or "")
    provider = str(slp.get("custom_llm_provider") or "")
    # The gateway's marked-up cost, in credits. Kept in the event even when the card
    # priced the run, because the two numbers disagreeing is the reconciliation signal.
    spend = _gateway_spend(slp)
    if status == "success":
        token_credits, rate_match = _price_success(model, provider, counts, spend)
    else:
        # A failed call consumed nothing we pay for, and it must not debit the wallet.
        token_credits, rate_match = 0, "NotBilled"
    if rate_match == "ZeroSpend":
        # The one guard for "the gateway said this run was free and the card disagrees".
        # The card number is what gets debited; the warning is so a model that drops out of
        # LiteLLM's cost map shows up here instead of as a month of unbilled inference.
        logger.warning(
            "flexprice_zero_spend model=%s provider=%s input=%d output=%d cache_read=%d "
            "cache_write=%d card_credits=%d org=%s request_id=%s",
            model, provider, counts["inputTokens"], counts["outputTokens"],
            counts["cacheReadTokens"], counts["cacheWriteTokens"],
            token_credits, ident["org"] or "", slp.get("id") or "",
        )
    error_info = slp.get("error_information")
    error_info = error_info if isinstance(error_info, dict) else {}
    props = {
        "provider": provider,
        "model": model,
        "upstream_model": str(slp.get("model") or ""),
        "operation": "chat",
        "input_tokens": str(counts["inputTokens"]),
        "output_tokens": str(counts["outputTokens"]),
        "cache_read_tokens": str(counts["cacheReadTokens"]),
        "cache_write_tokens": str(counts["cacheWriteTokens"]),
        "total_tokens": str(slp.get("total_tokens") or 0),
        "token_credits": str(token_credits),
        "rate_match": rate_match,
        # A COUNT meter can see calls without re-deriving them from a token sum that is
        # legitimately zero for failures and free models.
        "ai_call_count": "1",
        # Credits, not dollars. The old name was `reported_cost` and it held USD; under
        # markup pricing the same field holds credits, and a field called "cost" holding
        # credits is how the retired ₹83-per-USD passthrough gets re-derived as
        # ₹83-per-credit. Nothing prices this field — `token_credits` is the money carrier.
        "gateway_spend_credits": "" if spend is None else str(spend),
        "request_id": str(slp.get("id") or ""),
        "status": status,
        # error_class/error_code only: error_message can quote the prompt, and neither a
        # request body nor a provider's raw text belongs in a billing event.
        "error_type": str(error_info.get("error_class") or error_info.get("error_code") or ""),
        "organisation_id": ident["org"],
        # `project_id` replaces `raw_team`, which was the LiteLLM team id under its vendor
        # name. A team IS a fleet project here, so the duplicate only gave a second spelling
        # for one value — and two spellings is how a filter ends up matching one of them.
        "project_id": ident["project"],
        # `user_id` is the member UUID. It used to be `raw_user` holding an EMAIL, because
        # the only identity the stamping side had was a login (a2a.ts set
        # FLEET_HEADERS.userId = id.userEmail). An email is not a stable key for spend
        # attribution, so the UUID took the name and the email moved to `user_email`.
        "user_id": ident["user"],
        "user_email": ident["user_email"],
        "harness": ident["harness"],
        "session_id": ident["session"],
        # Which of REQUIRED_FIELDS arrived empty. Empty string means the event is complete.
        # This replaces `fidelity: "per_request"`, the cloud example's coarse stamp: nothing
        # in this repo read it, and a named gap is worth more than a confidence label.
        "missing_fields": "",
        "tagged": "true" if tags else "false",
    }
    for tag in BILLABLE_TAGS:
        props[f"tag_{tag}"] = tag if tag in tags else ""
    missing = _missing_fields(props)
    props["missing_fields"] = ",".join(missing)
    if missing:
        # Rate-limited to one line per distinct gap shape: a kagent upgrade that stops
        # stamping must show up in the logs without drowning them at request rate.
        key = ",".join(missing)
        if key not in _warned_missing:
            _warned_missing.add(key)
            logger.warning(
                "flexprice_event_incomplete missing=%s model=%s org=%s request_id=%s",
                key, model, ident["org"] or "", slp.get("id") or "",
            )
        if REQUIRE_COMPLETE:
            raise ValueError(f"flexprice event missing required fields: {key}")
    request_id = props["request_id"] or f"litellm-{time.time_ns()}"
    return {
        "event_name": "ai.usage",
        "event_id": request_id,
        "timestamp": slp.get("end_time") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": "litellm",
        "external_customer_id": _entity(meta, ident),
        "properties": props,
    }


def _post_batch(events: list) -> None:
    body = json.dumps({"events": events}).encode()
    req = urllib.request.Request(
        f"{FLEXPRICE_API_URL}/v1/events/bulk",
        data=body,
        headers={
            "Content-Type": "application/json",
            "x-api-key": FLEXPRICE_API_KEY,
            **({"X-Environment-ID": FLEXPRICE_ENVIRONMENT_ID} if FLEXPRICE_ENVIRONMENT_ID else {}),
        },
        method="POST",
    )
    delay = 1.0
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                if 200 <= resp.status < 300:
                    return
                raise RuntimeError(f"flexprice responded {resp.status}")
        except Exception as exc:  # noqa: BLE001
            logger.warning("flexprice bulk post attempt %d failed: %s", attempt + 1, exc)
            time.sleep(delay)
            delay *= 2
    raise RuntimeError("flexprice bulk post failed after 5 attempts")


class FlexpriceLogger(CustomLogger):
    def __init__(self) -> None:
        if not FLEXPRICE_API_URL or not FLEXPRICE_API_KEY:
            raise ValueError("FLEXPRICE_API_URL and FLEXPRICE_API_KEY are required")
        self._buffer: list = []
        self._lock = asyncio.Lock()
        self._last_flush = time.monotonic()
        self._ticker = None
        # A rate card that will not load is a billing outage, not a request outage:
        # events keep flowing with token_credits=0 and rate_match=Missing.
        price_run(model="", provider="")
        # The buffer is per-process, so anything unsent when the pod exits is gone. This
        # is the reason a low-traffic org looks like it is "not populating".
        atexit.register(self._flush_at_exit)

    def _start_ticker(self) -> None:
        if self._ticker is not None:
            return
        try:
            self._ticker = asyncio.get_running_loop().create_task(self._tick())
        except RuntimeError:  # no running loop yet; retried on the next enqueue
            self._ticker = None

    async def _tick(self) -> None:
        while True:
            await asyncio.sleep(FLUSH_SECONDS)
            try:
                await self._flush()
            except Exception as exc:  # noqa: BLE001 - the ticker must outlive a FlexPrice outage
                logger.warning("flexprice ticker flush failed: %s", exc)

    async def _enqueue(self, kwargs: dict) -> None:
        slp = kwargs.get("standard_logging_object")
        if not slp:
            return
        event = _to_event(slp)
        if not event:
            return
        self._start_ticker()
        await self._add(event)

    async def _add(self, event: dict) -> None:
        send = None
        async with self._lock:
            self._buffer.append(event)
            dropped = len(self._buffer) - MAX_BUFFER
            if dropped > 0:
                # Oldest first: a replay of recent spend matters more than the tail of an
                # outage, and the drop is the only way this stays bounded.
                del self._buffer[:dropped]
                logger.error("flexprice_buffer_dropped count=%d max=%d", dropped, MAX_BUFFER)
            if (
                len(self._buffer) >= BUFFER_SIZE
                or time.monotonic() - self._last_flush >= FLUSH_SECONDS
            ):
                send, self._buffer = self._buffer, []
                self._last_flush = time.monotonic()
        if send:
            await self._send(send)

    async def _send(self, send: list) -> None:
        loop = asyncio.get_running_loop()
        try:
            await loop.run_in_executor(None, _post_batch, send)
        except Exception:  # noqa: BLE001
            # Put the batch back rather than losing it. FlexPrice dedups on event_id, so a
            # replay of a batch that actually landed costs nothing; a dropped batch is
            # unbilled usage the customer did consume.
            async with self._lock:
                room = MAX_BUFFER - len(self._buffer)
                if room <= 0:
                    logger.error("flexprice_requeue_dropped count=%d", len(send))
                else:
                    if room < len(send):
                        logger.error(
                            "flexprice_requeue_truncated kept=%d dropped=%d", room, len(send) - room
                        )
                        send = send[-room:]
                    self._buffer = send + self._buffer
            raise

    async def _flush(self) -> None:
        send = None
        async with self._lock:
            if self._buffer:
                send, self._buffer = self._buffer, []
                self._last_flush = time.monotonic()
        if send:
            await self._send(send)

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        await self._enqueue(kwargs)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        await self._enqueue(kwargs)

    def _flush_at_exit(self) -> None:
        send = self._buffer[:]
        if not send:
            return
        self._buffer.clear()
        try:
            _post_batch(send)
        except Exception as exc:  # noqa: BLE001 - the process is leaving; nothing can await
            logger.error("flexprice_exit_flush_dropped count=%d error=%s", len(send), exc)

    async def flush(self):
        await self._flush()


flexprice_logger = FlexpriceLogger()
