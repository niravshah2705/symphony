"""Unit tests for the LiteLLM usage guardrail.

Run with:  python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'

`litellm` is stubbed via the shared _litellm_stub module before the guardrail is
imported; pytest is not installed in this toolchain. `_fetch` is replaced per test —
nothing here opens a socket, because the property under test is what the gate DECIDES,
not whether the usage API is reachable.
"""

import asyncio
import io
import json
import logging
import os
import re
import sys
import tempfile
import threading
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import _litellm_stub  # noqa: E402

_litellm_stub.install()

import usage_guardrail as ug  # noqa: E402

ENV_KEYS = (
    "USAGE_GUARDRAIL_ENABLED", "USAGE_GUARDRAIL_MODE", "USAGE_GUARDRAIL_API_URL",
    "USAGE_GUARDRAIL_API_TOKEN_FILE", "USAGE_GUARDRAIL_TIMEOUT_MS",
    "USAGE_GUARDRAIL_CACHE_TTL_MS", "USAGE_GUARDRAIL_STALE_MS",
    "USAGE_GUARDRAIL_FAIL_MODE", "USAGE_GUARDRAIL_FALLBACK_MODEL", "USAGE_GUARDRAIL_REPLY",
)

REPLY = "This organization has no usage credit left. Add credit to continue."


def chat(**extra):
    return {"model": "claude-sonnet-4", "messages": [{"role": "user", "content": "hi"}]} | extra


class Key:
    metadata = {}
    org_id = ""
    team_id = ""


class GuardrailCase(unittest.TestCase):
    def setUp(self):
        for key in ENV_KEYS:
            os.environ.pop(key, None)
        self.dir = tempfile.TemporaryDirectory()
        self.token_path = os.path.join(self.dir.name, "token")
        with open(self.token_path, "w", encoding="utf-8") as handle:
            handle.write("s3cret-token\n")
        os.environ.update({
            "USAGE_GUARDRAIL_ENABLED": "true",
            "USAGE_GUARDRAIL_MODE": "enforce",
            "USAGE_GUARDRAIL_API_URL": "http://usage-gate.fleet-system.svc.cluster.local:8080",
            "USAGE_GUARDRAIL_API_TOKEN_FILE": self.token_path,
            "USAGE_GUARDRAIL_REPLY": REPLY,
            "USAGE_GUARDRAIL_FAIL_MODE": "open",
        })
        self.guard = ug.UsageGuardrail()
        self.fetches = []
        self.sinks = [h for h in ug.logger.handlers if isinstance(h, logging.StreamHandler)]
        self.saved = [h.stream for h in self.sinks]
        for handle in self.sinks:
            handle.stream = io.StringIO()

    def tearDown(self):
        for handle, stream in zip(self.sinks, self.saved):
            handle.stream = stream
        self.dir.cleanup()

    def answer(self, state="available", balance=100):
        """Stub the usage API with one verdict for every org."""
        def fetch(org, config):
            self.fetches.append(org)
            return {"state": state, "balance": balance, "asOf": "2026-12-09T00:00:00Z"}
        self.guard._fetch = fetch
        return fetch

    def failing(self, reason="URLError"):
        def fetch(org, config):
            self.fetches.append(org)
            raise ug.UsageApiError(reason)
        self.guard._fetch = fetch
        return fetch

    def run_hook(self, data=None, call_type="acompletion", metadata=None, org_id="", team_id=""):
        key = Key()
        key.metadata = metadata if metadata is not None else {"fleet_org": "org-1", "fleet_project": "proj-1"}
        key.org_id = org_id
        key.team_id = team_id
        return asyncio.run(self.guard.async_pre_call_hook(key, None, data if data is not None else chat(), call_type))


class TestKillSwitch(GuardrailCase):
    def test_disabled_returns_request_byte_identical(self):
        os.environ["USAGE_GUARDRAIL_ENABLED"] = "false"
        self.failing()
        original = chat()
        snapshot = json.dumps(original, sort_keys=True)
        result = self.run_hook(original)
        self.assertEqual(json.dumps(result, sort_keys=True), snapshot)
        self.assertEqual(self.fetches, [], "a disabled gate must not touch the network")

    def test_malformed_value_is_not_enabled(self):
        os.environ["USAGE_GUARDRAIL_ENABLED"] = "yes"
        self.failing()
        self.assertIsNone(self.run_hook().get("mock_response"))
        self.assertEqual(self.fetches, [])

    def test_enabled_without_an_api_url_records_and_passes_through(self):
        os.environ["USAGE_GUARDRAIL_API_URL"] = ""
        self.failing()
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook()
        self.assertIsNone(result.get("mock_response"))
        self.assertTrue(any('"decision": "config_error"' in line for line in captured.output))
        self.assertTrue(any('"detail": "no_api_url"' in line for line in captured.output))


class TestIdentity(GuardrailCase):
    """The org must come from the key. A header is caller-controlled, and a spoofed
    `x-fleet-org-id` would otherwise let an exhausted tenant present a funded org."""

    def test_key_metadata_outranks_a_spoofed_header(self):
        self.answer(state="exhausted")
        body = chat(proxy_server_request={"headers": {"x-fleet-org-id": "funded-org"}})
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook(body, metadata={"fleet_org": "broke-org"})
        self.assertEqual(result.get("mock_response"), REPLY)
        self.assertEqual(self.fetches, ["broke-org"])
        self.assertNotIn("funded-org", " ".join(captured.output))

    def test_a_header_alone_never_supplies_the_org(self):
        self.answer(state="exhausted")
        body = chat(proxy_server_request={"headers": {"x-fleet-org-id": "funded-org",
                                                      "baggage": "fleet_org_id=funded-org"}})
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook(body, metadata={})
        self.assertIsNone(result.get("mock_response"))
        self.assertEqual(self.fetches, [], "a caller-supplied org must not reach the usage API")
        self.assertTrue(any('"reason": "no_org"' in line for line in captured.output))

    def test_key_org_id_is_the_secondary_source(self):
        self.answer(state="exhausted")
        result = self.run_hook(metadata={}, org_id="org-from-key")
        self.assertEqual(result.get("mock_response"), REPLY)
        self.assertEqual(self.fetches, ["org-from-key"])

    def test_project_is_recorded_from_the_key(self):
        self.answer(state="available")
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            self.run_hook(metadata={"fleet_org": "org-1", "fleet_project": "proj-9"})
        self.assertTrue(any('"project_id": "proj-9"' in line for line in captured.output))


class TestStates(GuardrailCase):
    def test_available_allows(self):
        self.answer(state="available")
        self.assertIsNone(self.run_hook().get("mock_response"))

    def test_exhausted_blocks(self):
        self.answer(state="exhausted", balance=0)
        self.assertEqual(self.run_hook().get("mock_response"), REPLY)

    def test_negative_blocks(self):
        self.answer(state="negative", balance=-42)
        self.assertEqual(self.run_hook().get("mock_response"), REPLY)

    def test_unknown_fails_open_by_default(self):
        self.answer(state="unknown")
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook()
        self.assertIsNone(result.get("mock_response"))
        self.assertTrue(any('"decision": "allow"' in line for line in captured.output))

    def test_unknown_fails_closed_when_asked(self):
        os.environ["USAGE_GUARDRAIL_FAIL_MODE"] = "closed"
        self.answer(state="unknown")
        result = self.run_hook()
        self.assertEqual(result.get("mock_response"), REPLY)

    def test_closed_fail_mode_does_not_block_a_funded_org(self):
        os.environ["USAGE_GUARDRAIL_FAIL_MODE"] = "closed"
        self.answer(state="available")
        self.assertIsNone(self.run_hook().get("mock_response"))

    def test_an_untrusted_state_degrades_to_unknown_rather_than_allowing(self):
        # `_fetch` rejects a state outside the gate.js vocabulary (see TestFetch); this
        # pins what happens next — an unreadable verdict must never read as "funded".
        def fetch(org, config):
            raise ug.UsageApiError("bad_state")
        self.guard._fetch = fetch
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook()
        self.assertIsNone(result.get("mock_response"))
        self.assertTrue(any('"state": "unknown"' in line for line in captured.output))
        self.assertTrue(any('"cache": "error"' in line for line in captured.output))


class TestShadow(GuardrailCase):
    def test_shadow_records_would_block_and_leaves_the_request_untouched(self):
        os.environ["USAGE_GUARDRAIL_MODE"] = "shadow"
        self.answer(state="exhausted")
        original = chat()
        snapshot = json.dumps(original, sort_keys=True)
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook(original)
        self.assertEqual(json.dumps(result, sort_keys=True), snapshot)
        self.assertTrue(any('"decision": "would_block"' in line for line in captured.output))


class TestIntercept(GuardrailCase):
    def test_chat_enforce_rewrites_to_a_zero_cost_reply(self):
        self.answer(state="exhausted")
        result = self.run_hook()
        self.assertEqual(result.get("mock_response"), REPLY)
        self.assertEqual(result.get("model"), "mock-gpt")

    def test_fallback_model_is_configurable(self):
        os.environ["USAGE_GUARDRAIL_FALLBACK_MODEL"] = "mock-other"
        self.answer(state="exhausted")
        self.assertEqual(self.run_hook().get("model"), "mock-other")

    def test_empty_reply_does_not_intercept(self):
        os.environ["USAGE_GUARDRAIL_REPLY"] = ""
        self.answer(state="exhausted")
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook()
        self.assertIsNone(result.get("mock_response"))
        self.assertTrue(any('"detail": "empty_reply"' in line for line in captured.output))

    def test_non_chat_call_type_is_refused_rather_than_mocked(self):
        # No measured mocked-completion shape exists for these, so the gate takes the
        # other pre-call exit: a str return raises before routing, and no provider
        # connection opens. Returning a dict here would risk a paid call.
        self.answer(state="exhausted")
        for call_type in ("aembedding", "atranscription", "image_generation", "aresponses"):
            with self.subTest(call_type=call_type):
                self.guard._cache.clear()
                result = self.run_hook(call_type=call_type)
                self.assertIsInstance(result, str)
                self.assertEqual(result, ug._REFUSAL)

    def test_non_chat_refusal_carries_no_request_data(self):
        self.answer(state="exhausted")
        result = self.run_hook(chat(messages=[{"role": "user", "content": "zzz-needle-marker"}]),
                               call_type="aembedding")
        self.assertNotIn("zzz-needle-marker", result)

    def test_an_already_intercepted_call_skips_the_round_trip(self):
        self.failing()
        result = self.run_hook(chat(mock_response="already answered by the topic gate"))
        self.assertEqual(result.get("mock_response"), "already answered by the topic gate")
        self.assertEqual(self.fetches, [], "a free call must not pay for a wallet read")


class TestCache(GuardrailCase):
    def test_second_call_within_the_ttl_is_served_from_cache(self):
        self.answer(state="exhausted")
        self.run_hook()
        self.run_hook()
        self.assertEqual(self.fetches, ["org-1"])

    def test_an_expired_entry_is_refetched(self):
        self.answer(state="exhausted")
        self.run_hook()
        self.guard._cache["org-1"]["expires"] = 0.0
        self.run_hook()
        self.assertEqual(len(self.fetches), 2)

    def test_a_failed_read_reuses_the_last_good_value_inside_the_stale_window(self):
        self.answer(state="available")
        self.run_hook()
        self.guard._cache["org-1"]["expires"] = 0.0
        self.guard._cache["org-1"]["at"] = ug.time.monotonic()
        self.failing()
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook()
        self.assertIsNone(result.get("mock_response"))
        self.assertTrue(any('"cache": "stale"' in line for line in captured.output))
        self.assertTrue(any('"state": "available"' in line for line in captured.output))

    def test_a_failed_read_past_the_stale_window_degrades_to_unknown(self):
        self.answer(state="exhausted")
        self.run_hook()
        self.guard._cache["org-1"]["expires"] = 0.0
        self.guard._cache["org-1"]["at"] = ug.time.monotonic() - 3_600
        self.failing()
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            result = self.run_hook()
        self.assertIsNone(result.get("mock_response"), "fail-open is the default posture")
        self.assertTrue(any('"state": "unknown"' in line for line in captured.output))
        self.assertTrue(any('"cache": "error"' in line for line in captured.output))

    def test_a_stale_exhausted_verdict_still_blocks(self):
        self.answer(state="exhausted")
        self.run_hook()
        self.guard._cache["org-1"]["expires"] = 0.0
        self.guard._cache["org-1"]["at"] = ug.time.monotonic()
        self.failing()
        self.assertEqual(self.run_hook().get("mock_response"), REPLY)

    def test_a_cold_outage_backs_off_instead_of_reading_per_call(self):
        # A usage-API outage must not cost one read per model call: that is the
        # amplification gate.js's ERROR_RETRY_MS exists to prevent, and the API is a
        # single process the orchestrator's own gate reads through at the same time.
        self.failing()
        for _ in range(5):
            self.run_hook()
        self.assertEqual(len(self.fetches), 1)

    def test_the_backoff_expires_and_reads_again(self):
        self.failing()
        self.run_hook()
        self.guard._cache["org-1"]["expires"] = 0.0
        self.run_hook()
        self.assertEqual(len(self.fetches), 2)

    def test_concurrent_calls_for_one_org_fetch_once(self):
        started, release = threading.Event(), threading.Event()

        def slow_fetch(org, config):
            self.fetches.append(org)
            started.set()
            release.wait(5)
            return {"state": "available", "balance": 1, "asOf": None}

        self.guard._fetch = slow_fetch
        key = Key()
        key.metadata = {"fleet_org": "org-1"}

        async def scenario():
            first = asyncio.ensure_future(
                self.guard.async_pre_call_hook(key, None, chat(), "acompletion"))
            await asyncio.get_running_loop().run_in_executor(None, started.wait, 5)
            second = asyncio.ensure_future(
                self.guard.async_pre_call_hook(key, None, chat(), "acompletion"))
            await asyncio.sleep(0.05)
            release.set()
            return await asyncio.gather(first, second)

        asyncio.run(scenario())
        self.assertEqual(self.fetches, ["org-1"],
                         "single-flight: the second caller must reuse the first read")


class TestFetch(GuardrailCase):
    """`_fetch` itself, against a patched urlopen — the properties that decide whether
    the gate can be turned into a port scanner or a credential leak."""

    class FakeResponse:
        def __init__(self, body):
            self.body = body

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self, size):
            return self.body

    def fetch_with(self, body, org="org-1"):
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["url"] = request.full_url
            captured["headers"] = dict(request.headers)
            captured["timeout"] = timeout
            return self.FakeResponse(body)

        with mock.patch.object(ug, "urlopen", fake_urlopen):
            result = self.guard._fetch(org, self.guard._config())
        return result, captured

    def test_bearer_is_sent_from_the_token_file(self):
        _, captured = self.fetch_with(b'{"state":"available"}')
        self.assertEqual(captured["headers"]["Authorization"], "Bearer s3cret-token")

    def test_the_path_is_composed_from_the_configured_base(self):
        _, captured = self.fetch_with(b'{"state":"available"}')
        self.assertEqual(
            captured["url"],
            "http://usage-gate.fleet-system.svc.cluster.local:8080/internal/usage-gate/org-1")

    def test_org_id_is_percent_encoded(self):
        # An org id is key-derived today, but this is the boundary where a future
        # source would become a path traversal into another tenant's balance.
        _, captured = self.fetch_with(b'{"state":"available"}', org="../../other-org")
        tail = captured["url"].split("/internal/usage-gate/", 1)[1]
        self.assertNotIn("/", tail)
        self.assertIn("%2F", tail)

    def test_timeout_comes_from_the_flag(self):
        os.environ["USAGE_GUARDRAIL_TIMEOUT_MS"] = "250"
        _, captured = self.fetch_with(b'{"state":"available"}')
        self.assertAlmostEqual(captured["timeout"], 0.25)

    def test_a_missing_token_file_sends_no_authorization(self):
        os.environ["USAGE_GUARDRAIL_API_TOKEN_FILE"] = os.path.join(self.dir.name, "absent")
        _, captured = self.fetch_with(b'{"state":"available"}')
        self.assertNotIn("Authorization", captured["headers"])

    def test_bad_json_is_an_api_error(self):
        with self.assertRaises(ug.UsageApiError):
            self.fetch_with(b"{ not json")

    def test_a_non_object_body_is_an_api_error(self):
        with self.assertRaises(ug.UsageApiError):
            self.fetch_with(b'["available"]')

    def test_a_state_outside_the_vocabulary_is_an_api_error(self):
        # The one check that keeps a future gate.js state from reading as "funded".
        for body in (b'{"state":"plenty"}', b'{"state":""}', b'{}', b'{"state":null}'):
            with self.subTest(body=body):
                with self.assertRaises(ug.UsageApiError):
                    self.fetch_with(body)

    def test_a_boolean_balance_is_dropped_rather_than_billed_on(self):
        result, _ = self.fetch_with(b'{"state":"available","balance":true}')
        self.assertIsNone(result["balance"])

    def test_a_transport_failure_carries_no_url(self):
        def fake_urlopen(request, timeout=None):
            raise OSError("connection refused to http://usage-gate.internal:8080/internal")
        with mock.patch.object(ug, "urlopen", fake_urlopen):
            with self.assertRaises(ug.UsageApiError) as caught:
                self.guard._fetch("org-1", self.guard._config())
        self.assertNotIn("usage-gate.internal", str(caught.exception))


class TestBillingHandoff(GuardrailCase):
    def test_an_intercept_stamps_the_logging_payload(self):
        self.answer(state="exhausted")
        self.run_hook(chat(litellm_call_id="call-77"))
        slp = {"model": "claude-sonnet-4", "model_group": "claude-sonnet-4", "metadata": {}}
        asyncio.run(self.guard.async_log_success_event(
            {"litellm_call_id": "call-77", "standard_logging_object": slp}, None, None, None))
        self.assertEqual(slp["metadata"]["fleet_usage_guardrail"], "intercepted")
        # The requested model survives: the skip is a marker, not a rename.
        self.assertEqual(slp["model_group"], "claude-sonnet-4")

    def test_a_refusal_is_marked_on_the_failure_event_too(self):
        self.answer(state="exhausted")
        self.run_hook(chat(litellm_call_id="call-78"), call_type="aembedding")
        slp = {"metadata": {}}
        asyncio.run(self.guard.async_log_failure_event(
            {"litellm_call_id": "call-78", "standard_logging_object": slp}, None, None, None))
        self.assertEqual(slp["metadata"]["fleet_usage_guardrail"], "intercepted")

    def test_an_unintercepted_call_is_not_marked(self):
        slp = {"metadata": {}}
        asyncio.run(self.guard.async_log_success_event(
            {"litellm_call_id": "never-seen", "standard_logging_object": slp}, None, None, None))
        self.assertNotIn("fleet_usage_guardrail", slp["metadata"])

    def test_a_payload_with_no_metadata_slot_gets_one(self):
        self.answer(state="exhausted")
        self.run_hook(chat(litellm_call_id="call-79"))
        slp = {}
        asyncio.run(self.guard.async_log_success_event(
            {"litellm_call_id": "call-79", "standard_logging_object": slp}, None, None, None))
        self.assertEqual(slp["metadata"]["fleet_usage_guardrail"], "intercepted")

    def test_pending_map_is_bounded(self):
        self.answer(state="exhausted")
        for index in range(ug._PENDING_LIMIT + 50):
            self.run_hook(chat(litellm_call_id=f"c{index}"))
        self.assertLessEqual(len(self.guard._pending), ug._PENDING_LIMIT)


class TestDecisionRecord(GuardrailCase):
    def test_record_carries_the_documented_fields(self):
        self.answer(state="exhausted", balance=0)
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            self.run_hook()
        payload = json.loads(captured.output[0].split("INFO:usage_guardrail:", 1)[1])
        for field in ("decision", "state", "balance", "mode", "cache", "org_id",
                      "project_id", "call_type", "latency_ms"):
            self.assertIn(field, payload)

    def test_record_never_contains_the_token(self):
        self.answer(state="exhausted")
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            self.run_hook()
        self.assertNotIn("s3cret-token", " ".join(captured.output))

    def test_record_never_contains_the_prompt(self):
        self.answer(state="exhausted")
        body = chat(messages=[{"role": "user", "content": "zzz-needle-marker"}])
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            self.run_hook(body)
        joined = " ".join(captured.output)
        for forbidden in ("zzz-needle-marker", REPLY):
            self.assertNotIn(forbidden, joined, f"decision record leaked {forbidden!r}")

    def test_one_record_per_evaluated_request(self):
        self.answer(state="exhausted")
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            self.run_hook()
        blocks = [line for line in captured.output if '"decision": "block"' in line]
        self.assertEqual(len(blocks), 1)

    def test_disabled_emits_nothing(self):
        os.environ["USAGE_GUARDRAIL_ENABLED"] = "false"
        self.failing()
        with self.assertLogs("usage_guardrail", logging.INFO) as captured:
            self.run_hook()
            logging.getLogger("usage_guardrail").info("sentinel")
        self.assertEqual([line for line in captured.output if "usage_guardrail\"" in line
                          and "decision" in line and "sentinel" not in line], [])


class TestProxyDispatchContract(GuardrailCase):
    """Every other test calls async_pre_call_hook directly, which the proxy never does:
    ProxyLogging decides WHETHER to call it by introspecting the class
    (proxy/utils.py:3084-3091). Rename the method and this suite still passes while the
    gate governs nothing in production."""

    def setUp(self):
        super().setUp()
        from litellm.integrations.custom_logger import CustomLogger
        self.base = CustomLogger

    def test_hook_is_an_own_class_attribute(self):
        self.assertIn("async_pre_call_hook", vars(ug.UsageGuardrail))

    def test_hook_differs_from_the_base(self):
        self.assertIsNot(ug.UsageGuardrail.async_pre_call_hook, self.base.async_pre_call_hook)

    def test_declares_itself_a_content_enforcer(self):
        self.assertIs(ug.UsageGuardrail.enforces_request_content, True)
        self.assertIs(self.base.enforces_request_content, False)

    def test_registered_name_exists_in_the_module(self):
        # values list "usage_guardrail.usage_guard": litellm imports the module and
        # getattr()s the name, so a rename is a boot-time ImportError, not a warning.
        self.assertTrue(hasattr(ug, "usage_guard"))
        self.assertIsInstance(ug.usage_guard, ug.UsageGuardrail)

    def test_reply_call_types_are_real_endpoint_names(self):
        for name in ("completion", "acompletion", "anthropic_messages",
                     "aanthropic_messages", "text_completion", "atext_completion"):
            self.assertIn(name, ug._REPLY_CALL_TYPES)
        self.assertNotIn("aresponses", ug._REPLY_CALL_TYPES)
        self.assertNotIn("aembedding", ug._REPLY_CALL_TYPES)

    def test_blocking_states_match_the_gate_vocabulary(self):
        # packages/shared-core/src/billing/gate.js owns this set; a state invented here
        # would be one the orchestrator-side projection cannot express.
        self.assertEqual(ug._STATES, {"available", "exhausted", "negative", "unknown"})
        self.assertEqual(ug._BLOCKING_STATES, {"exhausted", "negative"})


class TestDecisionSink(GuardrailCase):
    """assertLogs installs its own handler, so every test above stays green even when a
    decision record goes nowhere in production. The live proxy's root logger is WARNING
    with no handlers, so an inherited logger writes nothing and shadow mode reads as
    "no traffic was evaluated". These assertions read the module's own sink."""

    def sink(self):
        handlers = [h for h in ug.logger.handlers
                    if isinstance(h, logging.StreamHandler) and h.stream is not sys.stderr]
        self.assertTrue(handlers, "the guardrail owns no handler, so its records vanish")
        return handlers[0]

    def test_records_are_emittable_without_the_proxy_raising_root(self):
        root = logging.getLogger()
        saved = (root.level, list(root.handlers))
        try:
            root.setLevel(logging.WARNING)
            root.handlers[:] = []
            self.assertTrue(ug.logger.isEnabledFor(logging.INFO))
            self.assertFalse(ug.logger.propagate)
        finally:
            root.setLevel(saved[0])
            root.handlers[:] = saved[1]

    def test_a_would_block_record_reaches_the_sink_as_one_json_line(self):
        os.environ["USAGE_GUARDRAIL_MODE"] = "shadow"
        self.answer(state="exhausted")
        sink, saved = self.sink(), self.sink().stream
        buf = io.StringIO()
        sink.stream = buf
        try:
            result = self.run_hook()
        finally:
            sink.stream = saved
        self.assertIsNone(result.get("mock_response"), "shadow must not intercept")
        lines = [ln for ln in buf.getvalue().splitlines() if ln.strip()]
        self.assertEqual(len(lines), 1, f"expected one record, got {len(lines)}")
        self.assertEqual(json.loads(lines[0])["decision"], "would_block")


class VerifyScript(unittest.TestCase):
    """Guards scripts/verify-usage-gate.sh, the read-back for the whole chain.

    The script is the thing an operator trusts when the gate is dark, so the two ways it can
    mislead are cheap to check statically: a remediation hint naming a step that no longer exists,
    and a line that prints the bearer it is supposed to only hash.
    """

    PATH = os.path.join(HERE, "..", "..", "scripts", "verify-usage-gate.sh")

    def text(self):
        with open(self.PATH, encoding="utf-8") as fh:
            return fh.read()

    def test_every_remediation_hint_names_a_script_that_exists(self):
        root = os.path.abspath(os.path.join(HERE, "..", ".."))
        refs = set(re.findall(r"scripts/[0-9A-Za-z._/-]+\.sh", self.text()))
        self.assertTrue(refs, "the verifier offers no remediation command at all")
        for ref in sorted(refs):
            self.assertTrue(os.path.isfile(os.path.join(root, ref)),
                            f"hint tells the operator to run {ref}, which is not in the repo")

    def test_the_bearer_value_is_never_printed(self):
        # A presence test, a hash, and a byte count are the only three places the fetched secret may
        # be expanded; all three yield something other than the value. Everything else (echo,
        # ok/bad/man, a command line) would put the token in the terminal or in whatever captures
        # the verifier's stdout.
        for i, line in enumerate(self.text().splitlines(), 1):
            if "GATE_TOKEN_B64" not in line.replace("GATE_TOKEN_B64=", ""):
                continue
            guarded = bool(re.search(r'-[nz]\s+"?\$\{?GATE_TOKEN_B64', line))
            digested = "base64 -d" in line and ("sha256sum" in line or "wc -c" in line)
            self.assertTrue(guarded or digested,
                            f"line {i} expands the raw bearer outside a presence test, a hash or a length: {line.strip()}")

    def test_no_expansion_runs_into_a_non_ascii_character(self):
        # macOS ships bash 3.2, where `$POD_SHA…` is one name — the trailing UTF-8 ellipsis joins
        # it and `set -u` aborts the script on "unbound variable" mid-report. Braces fix it.
        for i, line in enumerate(self.text().splitlines(), 1):
            for m in re.finditer(r"\$\w+", line):
                nxt = line[m.end():m.end() + 1]
                self.assertTrue(
                    not nxt or ord(nxt) < 128,
                    f"line {i}: {m.group(0)} is followed by {nxt!r}; write ${{{m.group(0)[1:]}}}")

    def test_a_non_kind_context_is_refused(self):
        # This box's current-context is a live GKE cluster; the verifier must not read it by typo.
        self.assertIn('!= kind-*', self.text())
        self.assertIn("FORCE_CONTEXT", self.text())

    def test_a_terminating_proxy_pod_is_not_probed(self):
        # phase=Running is true of a pod being deleted, and its containerStatuses stay ready=true
        # until the container stops, so the only reliable exclusions are a deletionTimestamp test
        # plus a readiness test on the newest candidate.
        self.assertIn("not .metadata.deletionTimestamp", self.text())
        self.assertIn(".status.containerStatuses 0).ready", self.text())


if __name__ == "__main__":
    unittest.main()
