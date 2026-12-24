"""Unit tests for the vendored LiteLLM -> FlexPrice callback.

Run with:  python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'

pytest is not installed in the litellm image or this repo's toolchain, so these are
`unittest` cases. `litellm` is stubbed before import: the real package is a 400MB import
that this module only needs for a base class, and the pure helpers under test must be
runnable in CI without it.
"""

import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, HERE)

os.environ.setdefault("FLEXPRICE_API_URL", "http://flexprice.invalid")
os.environ.setdefault("FLEXPRICE_API_KEY", "test-key")
os.environ["FLEET_CREDIT_RATES_FILE"] = os.path.join(ROOT, "deploy", "billing", "credit-rates.yaml")

import _litellm_stub  # noqa: E402

_litellm_stub.install()

import credit_rates  # noqa: E402
import flexprice_callback as fc  # noqa: E402
from fleet_identity import identity_from_slp  # noqa: E402

ORG = "482f3225-0000-4000-8000-000000000000"
PROJECT = "013a1d80-0000-4000-8000-000000000000"
USER = "77777777-0000-4000-8000-000000000000"


def asyncio_run(scenario):
    """Run `scenario()` on a fresh loop, so `_add`'s lock/executor paths are real."""
    import asyncio

    asyncio.run(scenario())


def make_slp(**over):
    """A standard logging payload shaped like the real one.

    Field names come from litellm.StandardLoggingPayload (types/utils.py:3763) and the
    metadata keys from StandardLoggingUserAPIKeyMetadata (:2976), which is what
    `slp["metadata"]` is restricted to.
    """
    meta = {
        "user_api_key_team_id": PROJECT,
        "user_api_key_org_id": "",
        "user_api_key_alias": "fleet-tenant",
        "user_api_key_auth_metadata": {"fleet_org": ORG, "fleet_project": PROJECT},
        "usage_object": {"total_tokens": 120000, "prompt_tokens_details": {"cached_tokens": 0}},
        "requester_custom_headers": {},
        "requester_metadata": {"headers": {}},
    }
    slp = {
        "id": "req-1",
        "status": "success",
        "model": "openrouter/anthropic/claude-sonnet-4.6",
        "model_group": "claude-sonnet-5",
        "custom_llm_provider": "openrouter",
        "prompt_tokens": 100000,
        "completion_tokens": 20000,
        "total_tokens": 120000,
        # `None` is the shape of a deployment with no `cost_margin_config` (or a provider the
        # cost map has no entry for), which is the branch that makes the rate card the price
        # author. The gateway-priced branch overrides this with the marked-up number.
        "response_cost": None,
        "end_time": "2026-12-04T04:00:14Z",
        "request_tags": ["User-Agent:python-httpx/0.28.1"],
        "error_information": None,
        "metadata": meta,
    }
    for key, value in over.pop("meta", {}).items():
        meta[key] = value
    for key, value in over.items():
        if key == "metadata":
            meta.update(value)
        else:
            slp[key] = value
    return slp


class IdentityTest(unittest.TestCase):
    def test_key_metadata_is_the_org_not_the_team_id(self):
        # The whole point of the fix: a LiteLLM team is a fleet PROJECT, and FlexPrice
        # customers are keyed by ORG. Before this, 87% of events billed to a project uuid.
        ident = identity_from_slp(make_slp())
        self.assertEqual(ident["org"], ORG)
        self.assertEqual(ident["project"], PROJECT)

    def test_event_is_attributed_to_the_org(self):
        event = fc._to_event(make_slp())
        self.assertEqual(event["external_customer_id"], ORG)
        self.assertNotEqual(event["external_customer_id"], PROJECT)
        self.assertEqual(event["properties"]["organisation_id"], ORG)
        self.assertEqual(event["properties"]["project_id"], PROJECT)
        self.assertEqual(event["event_name"], "ai.usage")

    def test_intercepted_topic_call_is_not_billed(self):
        # A topic-guardrail interception synthesizes the completion from `mock_response`,
        # yet still reports a payload carrying the token counts litellm invents for it.
        # Billing that would debit a wallet for a call that never reached a provider.
        slp = make_slp()
        slp["metadata"]["fleet_topic_guardrail"] = "intercepted"
        self.assertIsNone(fc._to_event(slp))
        self.assertIsNotNone(fc._to_event(make_slp()))

    def test_intercepted_wallet_call_is_not_billed(self):
        # The usage guardrail blocks on its own marker. A single-marker skip here would
        # bill every org the wallet gate turned away — the one call that must never cost.
        slp = make_slp()
        slp["metadata"]["fleet_usage_guardrail"] = "intercepted"
        self.assertIsNone(fc._to_event(slp))

    def test_either_marker_alone_suppresses_billing(self):
        for marker in ("fleet_topic_guardrail", "fleet_usage_guardrail"):
            with self.subTest(marker=marker):
                slp = make_slp()
                slp["metadata"][marker] = "intercepted"
                self.assertIsNone(fc._to_event(slp))

    def test_only_the_intercepted_marker_suppresses_billing(self):
        # The marker is authored by the guardrail; any other value must not silence a
        # real run, or a suppressible meter becomes a caller-controllable one.
        for marker in ("fleet_topic_guardrail", "fleet_usage_guardrail"):
            with self.subTest(marker=marker):
                slp = make_slp()
                slp["metadata"][marker] = "allowed"
                self.assertIsNotNone(fc._to_event(slp))

    def test_org_id_beats_headers_when_key_metadata_is_absent(self):
        slp = make_slp(metadata={"user_api_key_auth_metadata": {}, "user_api_key_org_id": ORG,
                                 "requester_custom_headers": {"x-fleet-org-id": "hdr"}})
        self.assertEqual(fc._to_event(slp)["external_customer_id"], ORG)

    def test_baggage_is_used_when_the_key_carries_nothing(self):
        bag = "fleet_org_id={},fleet_project_id={},gen_ai.conversation.id=sess-9".format(ORG, PROJECT)
        slp = make_slp(metadata={"user_api_key_auth_metadata": {}, "user_api_key_org_id": "",
                                 "user_api_key_team_id": "",
                                 "requester_metadata": {"headers": {"baggage": bag}}})
        event = fc._to_event(slp)
        self.assertEqual(event["external_customer_id"], ORG)
        self.assertEqual(event["properties"]["session_id"], "sess-9")

    def test_team_id_is_never_the_billing_entity(self):
        # A key with no fleet_org must NOT be billed to its team id. `unknown` is the
        # honest answer: the master key and the dashboard keys have no tenant.
        slp = make_slp(metadata={"user_api_key_auth_metadata": {}})
        event = fc._to_event(slp)
        self.assertEqual(event["external_customer_id"], "unknown")
        self.assertEqual(event["properties"]["project_id"], PROJECT)

    def test_unattributed_events_are_logged(self):
        slp = make_slp(metadata={"user_api_key_auth_metadata": {}})
        with self.assertLogs("flexprice_callback", level="WARNING") as caught:
            fc._to_event(slp)
        self.assertTrue(any("flexprice_unattributed" in line for line in caught.output))


class CreditsTest(unittest.TestCase):
    def test_token_credits_match_the_rate_card_figure(self):
        # The no-margin shape: the gateway reported no cost, so the card is the price author.
        props = fc._to_event(make_slp())["properties"]
        self.assertEqual(props["token_credits"], "5220")
        self.assertEqual(props["rate_match"], "Card")

    def test_gateway_markup_is_the_price_when_the_cost_map_priced_the_run(self):
        # cost_margin_config turns the $0.522 base into 52.2 CREDITS on slp["response_cost"],
        # so the gateway number is what gets debited: round(52.2 * 100) == 5220, which is the
        # figure the card row also gives for these counts. The two agreeing is the point.
        props = fc._to_event(make_slp(response_cost=52.2))["properties"]
        self.assertEqual(props["token_credits"], "5220")
        self.assertEqual(props["rate_match"], "Gateway")
        self.assertEqual(props["gateway_spend_credits"], "52.2")

    def test_a_gateway_zero_the_card_disagrees_with_is_billed_from_the_card(self):
        # A model that drops out of LiteLLM's cost map answers 0.0 while the card still prices
        # it. Debiting the zero would silently hand out free inference, so the card number is
        # billed and the disagreement is marked and logged.
        with self.assertLogs("flexprice_callback", level="WARNING") as caught:
            props = fc._to_event(make_slp(response_cost=0.0))["properties"]
        self.assertEqual(props["rate_match"], "ZeroSpend")
        self.assertEqual(props["token_credits"], "5220")
        self.assertTrue(any("flexprice_zero_spend" in line for line in caught.output),
                        caught.output)

    def test_a_model_the_card_lists_as_free_bills_zero_quietly(self):
        # mock-gpt and `*/:free` carry EXPLICIT zeros on the card, which is the difference
        # between "free on purpose" and "nothing priced it": a gateway zero agrees with the
        # card here, so there is no divergence to report.
        props = fc._to_event(make_slp(model_group="mock-gpt", custom_llm_provider="openai",
                                      response_cost=0.0))["properties"]
        self.assertEqual(props["token_credits"], "0")
        self.assertEqual(props["rate_match"], "Card")
        self.assertEqual(props["gateway_spend_credits"], "0.0")

    def test_unpriced_model_reports_the_fallback_instead_of_hiding_it(self):
        props = fc._to_event(make_slp(model_group="openrouter/nvidia/whatever:free",
                                      custom_llm_provider="openrouter"))["properties"]
        self.assertEqual(props["rate_match"], "Default")
        self.assertEqual(props["token_credits"], "5220")  # defaults mirror the claude row

    def test_a_byok_prefixed_name_prices_and_meters_as_the_catalog_row(self):
        # A tenant with its own OpenRouter key asks LiteLLM for "<token>/openrouter/<author>/
        # <model>"; the router strips the token before the vendor call but logs the requested
        # name as model_group. Without catalog_model the card has no such key, so the run falls
        # to the provider default and the same model appears in FlexPrice under two labels.
        props = fc._to_event(make_slp(
            model_group="482f3225/openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
            response_cost=0.0,
        ))["properties"]
        self.assertEqual(props["model"], "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free")
        self.assertEqual(props["rate_match"], "Card")
        # The card prices this route at an explicit zero, and _card_is_free saw the stripped
        # name — so a gateway zero is an AGREEMENT here, not the divergence ZeroSpend reports.
        self.assertEqual(props["token_credits"], "0")
        self.assertEqual(props["upstream_model"], "openrouter/anthropic/claude-sonnet-4.6")

    def test_a_byok_prefix_on_a_priced_row_moves_no_money(self):
        plain = fc._to_event(make_slp())["properties"]
        prefixed = fc._to_event(make_slp(model_group="482f3225/claude-sonnet-5"))["properties"]
        self.assertEqual(prefixed["token_credits"], plain["token_credits"])
        self.assertEqual(prefixed["rate_match"], plain["rate_match"])
        self.assertEqual(prefixed["model"], plain["model"])

    def test_catalog_model_only_moves_a_tenant_token(self):
        self.assertEqual(fc.catalog_model("482f3225/openrouter/a/b"), "openrouter/a/b")
        # Every name that is not a BYOK request passes through, including a model that merely
        # looks short: the card and the meter are keyed by these strings as written.
        for name in ("openrouter/a/b", "gpt-4o", "mock-gpt", "12345/openrouter/a",
                     "ABCDEFGH/openrouter/a", "482f3225", "", None):
            self.assertEqual(fc.catalog_model(name), (name or "").strip())

    def test_scale_1_emits_whole_credits(self):
        saved = fc.CREDIT_SCALE
        fc.CREDIT_SCALE = 1
        self.addCleanup(setattr, fc, "CREDIT_SCALE", saved)
        # Card path: price_run's 5220 (= 52.2 credits) crosses the boundary as ceil(52.2).
        props = fc._to_event(make_slp())["properties"]
        self.assertEqual(props["token_credits"], "53")
        self.assertEqual(props["rate_match"], "Card")
        # Gateway path: the same number, derived directly from the marked-up spend;
        # the decimal audit field keeps the raw credit figure.
        props = fc._to_event(make_slp(response_cost=52.2))["properties"]
        self.assertEqual(props["token_credits"], "53")
        self.assertEqual(props["rate_match"], "Gateway")
        self.assertEqual(props["gateway_spend_credits"], "52.2")
        # Ceil, not round: a sub-credit paid run must never bill 0.
        props = fc._to_event(make_slp(response_cost=0.4))["properties"]
        self.assertEqual(props["token_credits"], "1")
        # Free stays free: ceil(0) is 0, not 1.
        props = fc._to_event(make_slp(model_group="mock-gpt", custom_llm_provider="openai",
                                      response_cost=0.0))["properties"]
        self.assertEqual(props["token_credits"], "0")

    def test_cache_reads_are_not_billed_at_the_input_rate(self):
        counts = fc._token_counts(
            {"usage_object": {"prompt_tokens_details": {"cached_tokens": 20000}}},
            {"prompt_tokens": 100000, "completion_tokens": 20000},
        )
        self.assertEqual(counts, {"inputTokens": 80000, "outputTokens": 20000,
                                  "cacheReadTokens": 20000, "cacheWriteTokens": 0})

        # The money half, which is the reason the card has cache rows. `_token_counts` moves 20k
        # tokens OUT of the priced input, so a card with no `cache_read_inr_per_mtok` would bill them
        # at NOTHING: the tenant's bill would fall whenever caching worked, and the platform would
        # absorb the provider's real cache-read cost. 80000x261 + 20000x1305 + 20000x26.1
        # = 47.502 INR at 100 token credits per credit.
        prices = credit_rates.price_for(credit_rates.rate_card(), model="claude-sonnet-5", provider="claude")
        cached = credit_rates.token_credits_from_tokens(counts, prices)
        self.assertEqual(cached, 4750)
        # Cheaper than re-sending the prefix (5220, the figure money-flow.test.js pins) — which is the
        # point of workstream A — and dearer than a free read (4698), which is the point of this row.
        fresh = credit_rates.token_credits_from_tokens(
            {"inputTokens": 100000, "outputTokens": 20000, "cacheReadTokens": 0, "cacheWriteTokens": 0},
            prices,
        )
        self.assertEqual(fresh, 5220)
        self.assertLess(cached, fresh)
        self.assertGreater(cached, 4698)

    def test_cache_writes_are_priced_above_the_input_rate(self):
        # An Anthropic cache WRITE costs 1.25x the input, and a row that omitted it would sell a
        # breakpoint for less than the token it wraps. This is the component that only exists once the
        # served rows carry `cache_control_injection_points`, so it needs its own number.
        prices = credit_rates.price_for(credit_rates.rate_card(), model="openrouter/anthropic/claude-sonnet-4",
                                        provider="openrouter")
        counts = {"inputTokens": 78000, "outputTokens": 20000,
                  "cacheReadTokens": 20000, "cacheWriteTokens": 2000}
        # 78000x261 + 20000x1305 + 20000x26.1 + 2000x326.25 = 47.6325 INR -> 4763 credits.
        self.assertEqual(credit_rates.token_credits_from_tokens(counts, prices), 4763)
        self.assertGreater(float(prices["cacheWrite"]), float(prices["input"]))
        self.assertLess(float(prices["cacheRead"]), float(prices["input"]))

    def test_event_carries_every_token_component(self):
        props = fc._to_event(make_slp(metadata={
            "usage_object": {"prompt_tokens_details": {"cached_tokens": 20000,
                                                       "cache_creation_input_tokens": 1000}},
        }))["properties"]
        self.assertEqual(props["input_tokens"], "79000")
        self.assertEqual(props["cache_read_tokens"], "20000")
        self.assertEqual(props["cache_write_tokens"], "1000")
        self.assertEqual(props["total_tokens"], "120000")

    def test_no_card_means_a_loud_zero(self):
        credit_rates.reset_card()
        credit_rates.DEFAULT_CARD_PATHS = ("/nonexistent/credit-rates.yaml",)
        os.environ["FLEET_CREDIT_RATES_FILE"] = "/nonexistent/credit-rates.yaml"
        try:
            props = fc._to_event(make_slp())["properties"]
            self.assertEqual(props["token_credits"], "0")
            self.assertEqual(props["rate_match"], "Missing")
        finally:
            os.environ["FLEET_CREDIT_RATES_FILE"] = os.path.join(
                ROOT, "deploy", "billing", "credit-rates.yaml")
            credit_rates.DEFAULT_CARD_PATHS = ("/callbacks/credit-rates.yaml",
                                               os.path.join(HERE, "credit-rates.yaml"))
            credit_rates.reset_card()


class CompletenessTest(unittest.TestCase):
    """Phase 3: every event names who spent, on what, and under which session.

    A gap is reported, never used to drop the row — an unbilled run the tenant did consume
    is worse than an unattributable one, which is why REQUIRE_COMPLETE stays off in a pod.
    """

    def _complete(self, **over):
        meta = {"requester_metadata": {"headers": {
            "x-fleet-user-id": USER,
            "x-fleet-harness-id": "claude",
            "x-fleet-session-id": "sess-1",
            "x-fleet-user-email": "nirav@example.com",
        }}}
        return make_slp(metadata=meta, **over)

    def test_a_fully_stamped_request_has_no_missing_fields(self):
        props = fc._to_event(self._complete())["properties"]
        self.assertEqual(props["missing_fields"], "")
        for field in fc.REQUIRED_FIELDS:
            self.assertNotEqual(props[field], "", f"{field} arrived empty")

    def test_the_unattributable_fields_are_named_when_nothing_stamps(self):
        # The bare request has an org/project from the virtual key and a model from the
        # deployment, but no user, harness or session: exactly the three fields that have no
        # key-side fallback, which is what the property is for.
        props = fc._to_event(make_slp())["properties"]
        self.assertEqual(props["missing_fields"], "user_id,session_id,harness")

    def test_the_per_harness_key_metadata_alone_closes_the_harness_gap(self):
        # What the control plane mints now: one virtual key per (project, runtime) whose
        # auth metadata carries fleet_harness. Legs that cannot stamp headers — upstream
        # claude/codex images, BYO egress substitution — still bill attributed.
        meta = {"user_api_key_auth_metadata": {"fleet_org": ORG, "fleet_project": PROJECT, "fleet_harness": "codex"}}
        props = fc._to_event(make_slp(metadata=meta))["properties"]
        self.assertEqual(props["harness"], "codex")
        self.assertEqual(props["missing_fields"], "user_id,session_id")

    def test_key_metadata_outranks_the_harness_header(self):
        # The resolver's precedence is deliberate (fleet_identity.py): a harness-pinned key
        # bills with its harness even when the caller stamps a different one.
        meta = {
            "user_api_key_auth_metadata": {"fleet_org": ORG, "fleet_project": PROJECT, "fleet_harness": "codex"},
            "requester_metadata": {"headers": {"x-fleet-harness-id": "opencode"}},
        }
        props = fc._to_event(make_slp(metadata=meta))["properties"]
        self.assertEqual(props["harness"], "codex")

    def test_an_incomplete_event_is_still_posted(self):
        event = fc._to_event(make_slp())
        self.assertIsNotNone(event)
        self.assertEqual(event["event_name"], "ai.usage")
        self.assertEqual(event["properties"]["token_credits"], "5220")

    def test_require_complete_is_opt_in(self):
        saved = fc.REQUIRE_COMPLETE
        fc.REQUIRE_COMPLETE = True
        self.addCleanup(setattr, fc, "REQUIRE_COMPLETE", saved)
        with self.assertRaises(ValueError):
            fc._to_event(make_slp())
        self.assertEqual(fc._to_event(self._complete())["properties"]["missing_fields"], "")

    def test_the_email_is_no_longer_the_user_id(self):
        # x-fleet-user-id used to carry the login; it is the member UUID now, and the login
        # travels beside it in user_email.
        props = fc._to_event(self._complete())["properties"]
        self.assertEqual(props["user_id"], USER)
        self.assertEqual(props["user_email"], "nirav@example.com")
        self.assertEqual(props["harness"], "claude")
        self.assertEqual(props["session_id"], "sess-1")


class StatusTest(unittest.TestCase):
    def test_failure_is_visible_and_unbilled(self):
        props = fc._to_event(make_slp(
            status="failure", prompt_tokens=0, completion_tokens=0, total_tokens=0,
            error_information={"error_class": "RateLimitError", "error_code": "429"},
        ))["properties"]
        self.assertEqual(props["status"], "failure")
        self.assertEqual(props["error_type"], "RateLimitError")
        self.assertEqual(props["token_credits"], "0")
        self.assertEqual(props["rate_match"], "NotBilled")
        self.assertEqual(props["ai_call_count"], "1")

    def test_error_message_is_not_carried(self):
        props = fc._to_event(make_slp(
            status="failure",
            error_information={"error_class": "BadRequestError", "error_message": "prompt leaked here"},
        ))["properties"]
        self.assertNotIn("prompt leaked here", json.dumps(props))
        self.assertEqual(props["error_type"], "BadRequestError")


class TagTest(unittest.TestCase):
    def test_only_billable_tags_route(self):
        props = fc._to_event(make_slp(request_tags=["planning", "User-Agent:curl"]))["properties"]
        self.assertEqual(props["tag_planning"], "planning")
        self.assertEqual(props["tag_skill"], "")
        self.assertEqual(props["tagged"], "true")

    def test_untagged_traffic_is_still_billable(self):
        props = fc._to_event(make_slp())["properties"]
        self.assertEqual(props["tagged"], "false")
        self.assertEqual(props["token_credits"], "5220")

    def test_header_tags_route_when_the_body_cannot_carry_any(self):
        # Key-level `tags` are Enterprise-only (T-04) and the claude/codex harnesses
        # reserve their env and reject ModelConfig defaultHeaders (T-28), so `x-fleet-tags`
        # is the one transport every harness can use.
        slp = make_slp(metadata={"requester_metadata": {"headers": {"x-fleet-tags": "skill, not-a-tag"}}})
        props = fc._to_event(slp)["properties"]
        self.assertEqual(props["tag_skill"], "skill")
        self.assertEqual(props["tag_planning"], "")
        self.assertEqual(props["tagged"], "true")

    def test_a_header_tag_does_not_change_the_price(self):
        # A caller picks its own meter, never its own rate: the tag moves spend between
        # meters, the card still sets the number.
        plain = fc._to_event(make_slp())["properties"]
        tagged = fc._to_event(make_slp(metadata={
            "requester_metadata": {"headers": {"x-fleet-tags": "planning"}},
        }))["properties"]
        self.assertEqual(tagged["token_credits"], plain["token_credits"])
        self.assertEqual(tagged["rate_match"], plain["rate_match"])


class BufferTest(unittest.TestCase):
    """The flush contract: batch, retry without losing, and never grow unbounded.

    Each case clears its buffer on cleanup — a logger with events pending would otherwise
    run its atexit flush against a real hostname after the suite finishes.
    """

    def _logger(self, post_batch, flush_now=True):
        import time

        original = fc._post_batch
        fc._post_batch = post_batch
        self.addCleanup(setattr, fc, "_post_batch", original)
        logger = fc.FlexpriceLogger()
        # `clear`, not `addCleanup(logger._buffer.clear)`: a failed send REBINDS
        # `self._buffer` to a new list, so a method bound to the current one is stale.
        self.addCleanup(lambda: logger._buffer.clear())
        if flush_now:
            # Force every _add down the send path instead of waiting out FLUSH_SECONDS.
            logger._last_flush = time.monotonic() - fc.FLUSH_SECONDS - 1
        return logger

    def test_ticker_flushes_an_org_with_no_further_traffic(self):
        # The reason a low-traffic org looks like it is "not populating": a sub-threshold
        # batch used to wait for the NEXT request, and a quiet org never sends it.
        import asyncio
        import time

        posted = []
        logger = self._logger(lambda events: posted.extend(events), flush_now=False)
        saved = fc.FLUSH_SECONDS
        fc.FLUSH_SECONDS = 0.01
        self.addCleanup(setattr, fc, "FLUSH_SECONDS", saved)

        async def scenario():
            logger._last_flush = time.monotonic()
            await logger._add({"event_id": "a"})
            self.assertEqual(posted, [])  # below BUFFER_SIZE and inside the window: still queued
            logger._ticker = None
            logger._start_ticker()
            await asyncio.sleep(0.08)
            self.assertEqual([e["event_id"] for e in posted], ["a"])
            logger._ticker.cancel()

        asyncio_run(scenario)

    def test_requeue_keeps_the_batch_after_a_failed_post(self):
        logger = self._logger(lambda events: (_ for _ in ()).throw(RuntimeError("flexprice is down")))

        async def scenario():
            with self.assertRaises(RuntimeError):
                await logger._add({"event_id": "a"})
            self.assertEqual([e["event_id"] for e in logger._buffer], ["a"])
            logger._last_flush = logger._last_flush + fc.FLUSH_SECONDS * 2
            await logger._add({"event_id": "b"})

        asyncio_run(scenario)
        self.assertEqual([e["event_id"] for e in logger._buffer], ["a", "b"])

    def test_a_successful_post_empties_the_buffer(self):
        posted = []
        logger = self._logger(lambda events: posted.extend(events))

        async def scenario():
            await logger._add({"event_id": "a"})

        asyncio_run(scenario)
        self.assertEqual([e["event_id"] for e in posted], ["a"])
        self.assertEqual(logger._buffer, [])

    def test_buffer_is_bounded(self):
        logger = self._logger(lambda events: (_ for _ in ()).throw(RuntimeError("down")))
        saved = fc.MAX_BUFFER
        fc.MAX_BUFFER = 3
        self.addCleanup(setattr, fc, "MAX_BUFFER", saved)

        async def scenario():
            for i in range(10):
                try:
                    await logger._add({"event_id": str(i)})
                except RuntimeError:
                    pass  # requeued, then re-dropped by the cap — that is the behaviour under test

        asyncio_run(scenario)
        self.assertLessEqual(len(logger._buffer), 3)
        self.assertGreater(len(logger._buffer), 0)


class EventContractTest(unittest.TestCase):
    def test_event_id_is_the_request_id_so_bulk_dedup_holds(self):
        self.assertEqual(fc._to_event(make_slp())["event_id"], "req-1")
        made = fc._to_event(make_slp(id=""))
        self.assertTrue(made["event_id"].startswith("litellm-"))
        self.assertNotEqual(made["event_id"], fc._to_event(make_slp(id=""))["event_id"])

    def test_properties_are_all_strings(self):
        # FlexPrice's ingest DTO takes string property values; an int in that map is a
        # 400 on the whole batch, which is how a batch of 200 becomes zero events.
        props = fc._to_event(make_slp())["properties"]
        for key, value in props.items():
            self.assertIsInstance(value, str, f"{key} is {type(value).__name__}")


if __name__ == "__main__":
    unittest.main()
