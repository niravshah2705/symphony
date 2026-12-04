"""LiteLLM proxy custom callback that forwards every request to FlexPrice.

Vendored for fleet-local with three contract changes vs flexprice/docs/litellm:
  * external_customer_id is the BARE org UUID (the "litellm-org:" prefix is
    dropped) so one canonical UUID identifies the org across every system.
  * the org comes from the virtual key's own metadata (`fleet_org`), not from
    `user_api_key_team_id` — a LiteLLM team is a fleet PROJECT, and FlexPrice
    customers are keyed by org, so the team id billed 87% of a tenant's spend to a
    uuid no customer row has. See fleet_identity.key_metadata.
  * every call carries an integer `token_credits` priced from the platform rate card
    (credit_rates.py), plus `status`/`error_type`, so failures are visible as calls
    rather than as zero-usage rows.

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
    FLEXPRICE_BILLABLE_TAGS  optional comma list; default "planning,skill,mcp"
    FLEET_CREDIT_RATES_FILE   optional card path; default /callbacks/credit-rates.yaml

Retries are safe: each event carries event_id = LiteLLM request id and
FlexPrice dedups on it.
"""

import asyncio
import atexit
import json
import logging
import os
import time
import urllib.request

from litellm.integrations.custom_logger import CustomLogger

from credit_rates import price_run
from fleet_identity import headers_dict, identity_from_slp, key_metadata

logger = logging.getLogger("flexprice_callback")

FLEXPRICE_API_URL = os.environ.get("FLEXPRICE_API_URL", "").rstrip("/")
FLEXPRICE_API_KEY = os.environ.get("FLEXPRICE_API_KEY", "")
FLEXPRICE_ENVIRONMENT_ID = os.environ.get("FLEXPRICE_ENVIRONMENT_ID", "")
ENTITY_FROM = os.environ.get("FLEXPRICE_ENTITY_FROM", "")
BILLABLE_TAGS = [
    t.strip()
    for t in os.environ.get("FLEXPRICE_BILLABLE_TAGS", "planning,skill,mcp").split(",")
    if t.strip()
]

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


def _to_event(slp: dict) -> dict | None:
    meta = slp.get("metadata") or {}
    ident = identity_from_slp(slp)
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
    # would never match.
    model = str(slp.get("model_group") or slp.get("model") or "")
    provider = str(slp.get("custom_llm_provider") or "")
    if status == "success":
        token_credits, rate_match = price_run(model=model, provider=provider, counts=counts)
    else:
        # A failed call consumed nothing we pay for, and it must not debit the wallet.
        token_credits, rate_match = 0, "NotBilled"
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
        "reported_cost": str(slp.get("response_cost") or 0),
        "request_id": str(slp.get("id") or ""),
        "status": status,
        # error_class/error_code only: error_message can quote the prompt, and neither a
        # request body nor a provider's raw text belongs in a billing event.
        "error_type": str(error_info.get("error_class") or error_info.get("error_code") or ""),
        "organisation_id": ident["org"],
        "project_id": ident["project"],
        "raw_team": ident["project"],
        "raw_user": ident["user"],
        "session_id": ident["session"],
        "fidelity": "per_request",
        "tagged": "true" if tags else "false",
    }
    for tag in BILLABLE_TAGS:
        props[f"tag_{tag}"] = tag if tag in tags else ""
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
