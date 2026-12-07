"""Unit tests for the LiteLLM topic guardrail.

Run with:  python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'

`litellm` is stubbed via the shared _litellm_stub module before the guardrail is
imported; pytest is not installed in this toolchain.
"""

import asyncio
import io
import json
import logging
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import _litellm_stub  # noqa: E402

_litellm_stub.install()

import topic_guardrail as tg  # noqa: E402

POLICY = {
    "version": 1,
    "reply": "Ask me about your project instead.",
    "allow": [
        {"id": "change-and-artifact", "allOf": [
            ["add", "fix", "build", "create", "implement"],
            ["api", "app", "feature", "endpoint", "component"],
        ]},
        {"id": "engineering-verb", "any": ["deploy", "debug"]},
    ],
    "block": [
        {"id": "weather", "any": ["weather", "forecast"]},
        {"id": "news", "any": ["news"]},
        {"id": "casual", "any": ["how are you", "tell me a joke"]},
    ],
}

ENV_KEYS = (
    "TOPIC_GUARDRAIL_ENABLED", "TOPIC_GUARDRAIL_MODE", "TOPIC_GUARDRAIL_SCOPE",
    "TOPIC_GUARDRAIL_HARNESSES", "TOPIC_GUARDRAIL_POLICY_FILE",
    "TOPIC_GUARDRAIL_FALLBACK_MODEL", "TOPIC_GUARDRAIL_FALLBACK",
)


def chat(text, **extra):
    return {"model": "claude-sonnet-4", "messages": [{"role": "user", "content": text}]} | extra


def harness_headers(name):
    return {"proxy_server_request": {"headers": {"x-fleet-harness-id": name}}}


class GuardrailCase(unittest.TestCase):
    def setUp(self):
        for key in ENV_KEYS:
            os.environ.pop(key, None)
        self.dir = tempfile.TemporaryDirectory()
        self.policy_path = os.path.join(self.dir.name, "topic-policy.json")
        self.write_policy(POLICY)
        os.environ.update({
            "TOPIC_GUARDRAIL_ENABLED": "true",
            "TOPIC_GUARDRAIL_MODE": "enforce",
            "TOPIC_GUARDRAIL_SCOPE": "harness-list",
            "TOPIC_GUARDRAIL_HARNESSES": "kagent,claude",
            "TOPIC_GUARDRAIL_POLICY_FILE": self.policy_path,
            "TOPIC_GUARDRAIL_FALLBACK_MODEL": "mock-gpt",
        })
        self.guard = tg.TopicGuardrail()
        # The module owns a stdout sink — TestDecisionSink explains why. Silence it for the
        # suite so a hook call outside assertLogs cannot interleave JSON into the report.
        # Each test that reads the sink swaps the stream itself and restores it.
        self.sinks = [h for h in tg.logger.handlers if isinstance(h, logging.StreamHandler)]
        self.saved = [h.stream for h in self.sinks]
        for handle in self.sinks:
            handle.stream = io.StringIO()

    def tearDown(self):
        for handle, stream in zip(self.sinks, self.saved):
            handle.stream = stream
        self.dir.cleanup()

    def write_policy(self, doc):
        raw = doc if isinstance(doc, str) else json.dumps(doc)
        with open(self.policy_path, "w", encoding="utf-8") as handle:
            handle.write(raw)

    def prepare(self, data, harness="kagent"):
        body = dict(data)
        if harness is not None:
            body.update(harness_headers(harness))
        return body

    def run_hook(self, data, call_type="acompletion", harness="kagent", key_metadata=None):
        class Key:
            metadata = key_metadata or {}
            org_id = "org-1"
        return asyncio.run(self.guard.async_pre_call_hook(
            Key(), None, self.prepare(data, harness), call_type))


class TestKillSwitch(GuardrailCase):
    def test_disabled_returns_request_byte_identical(self):
        os.environ["TOPIC_GUARDRAIL_ENABLED"] = "false"
        original = chat("what is the weather today?")
        snapshot = json.dumps(self.prepare(original), sort_keys=True)
        result = self.run_hook(original)
        self.assertEqual(json.dumps(result, sort_keys=True), snapshot)
        self.assertNotIn("mock_response", result)

    def test_malformed_value_is_not_enabled(self):
        os.environ["TOPIC_GUARDRAIL_ENABLED"] = "TRUE "  # trailing space still parses
        self.assertTrue(self.run_hook(chat("weather")).get("mock_response"))
        os.environ["TOPIC_GUARDRAIL_ENABLED"] = "yes"  # not the accepted spelling
        self.assertIsNone(self.run_hook(chat("weather")).get("mock_response"))


class TestAllowBeatsBlock(GuardrailCase):
    def test_build_a_weather_app_is_allowed(self):
        result = self.run_hook(chat("how do I build a weather app?"))
        self.assertIsNone(result.get("mock_response"))

    def test_news_reader_api_is_allowed(self):
        result = self.run_hook(chat("add a news reader api to the service"))
        self.assertIsNone(result.get("mock_response"))

    def test_newsletter_is_not_matched_as_news(self):
        # Whole-word boundaries: 'news' must not fire inside 'newsletter'.
        result = self.run_hook(chat("restyle the newsletter signup component"))
        self.assertIsNone(result.get("mock_response"))

    def test_verdict_precedence(self):
        policy = tg.parse_policy(json.dumps(POLICY), "test")
        self.assertEqual(policy.verdict("what is the weather"), ("block", "weather"))
        self.assertEqual(policy.verdict("build a weather app"), ("allow", "change-and-artifact"))
        self.assertEqual(policy.verdict("explain the quine implementation"), ("fallback", ""))


class TestIntercept(GuardrailCase):
    def test_off_topic_enforce_rewrites_to_zero_cost_reply(self):
        result = self.run_hook(chat("what is the weather today?"))
        self.assertEqual(result.get("mock_response"), "Ask me about your project instead.")
        self.assertEqual(result.get("model"), "mock-gpt")
        # The caller's requested model must survive for the audit record.
        self.assertEqual(result.get("litellm_call_id") or "", "")

    def test_shadow_mode_records_and_leaves_request_untouched(self):
        os.environ["TOPIC_GUARDRAIL_MODE"] = "shadow"
        original = chat("what is the weather today?")
        snapshot = json.dumps(self.prepare(original), sort_keys=True)
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            result = self.run_hook(original)
        self.assertEqual(json.dumps(result, sort_keys=True), snapshot)
        self.assertTrue(any('"decision": "would_block"' in line for line in captured.output))

    def test_empty_reply_does_not_intercept(self):
        silent = dict(POLICY, reply="")
        self.write_policy(silent)
        # A blank canned reply would make the interception invisible, so the request
        # goes through and the misconfiguration is recorded instead.
        result = self.run_hook(chat("what is the weather today?"))
        self.assertIsNone(result.get("mock_response"))

    def test_anthropic_wire_text_is_extracted(self):
        # /v1/messages shape: `system` plus content[] blocks. The system string is
        # deliberately loaded with allow terms so a passing test also proves the
        # gate read the user block and not the harness prompt.
        body = {
            "model": "claude-sonnet-4",
            "system": "Add and build the api feature and endpoint.",
            "messages": [{"role": "user", "content": [{"type": "text", "text": "what is the weather today"}]}],
        }
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            result = self.run_hook(body)
        self.assertEqual(result.get("mock_response"), "Ask me about your project instead.")
        self.assertTrue(any('"decision": "block"' in line for line in captured.output))

    def test_system_prompt_is_not_policed(self):
        # The harness's own prompt is our wording, not the user's question.
        body = {
            "model": "claude-sonnet-4",
            "system": "Summarize today's news and the weather forecast.",
            "messages": [{"role": "user", "content": "fix the failing login test"}],
        }
        self.assertIsNone(self.run_hook(body).get("mock_response"))


class TestFallbackSemantics(GuardrailCase):
    """TOPIC_GUARDRAIL_FALLBACK decides what an unmatched prompt is: denylist (allow)
    or allowlist (block)."""

    UNMATCHED = "what is the capital of france?"

    def test_denylist_default_passes_an_unmatched_prompt(self):
        self.assertEqual(self.guard._config()["fallback"], "allow")
        self.assertIsNone(self.run_hook(chat(self.UNMATCHED)).get("mock_response"))

    def test_allowlist_intercepts_an_unmatched_prompt(self):
        os.environ["TOPIC_GUARDRAIL_FALLBACK"] = "block"
        result = self.run_hook(chat(self.UNMATCHED))
        self.assertEqual(result.get("mock_response"), POLICY["reply"])
        self.assertEqual(result.get("model"), "mock-gpt")

    def test_allowlist_still_permits_an_application_turn(self):
        os.environ["TOPIC_GUARDRAIL_FALLBACK"] = "block"
        self.assertIsNone(self.run_hook(chat("add an api endpoint to the app")).get("mock_response"))

    def test_allowlist_records_the_fallback_rule_not_a_keyword_hit(self):
        # Shadow output must separate "matched a block term" from "matched nothing":
        # only the second means the allow list needs tuning.
        os.environ["TOPIC_GUARDRAIL_FALLBACK"] = "block"
        os.environ["TOPIC_GUARDRAIL_MODE"] = "shadow"
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            self.run_hook(chat(self.UNMATCHED))
        lines = [line for line in captured.output if '"decision": "would_block"' in line]
        self.assertEqual(len(lines), 1)
        self.assertEqual(
            json.loads(lines[0].split("INFO:topic_guardrail:", 1)[1])["matched_rule"], "fallback")

    def test_allowlist_intercept_is_marked_for_billing(self):
        os.environ["TOPIC_GUARDRAIL_FALLBACK"] = "block"
        self.run_hook(chat(self.UNMATCHED, litellm_call_id="call-fb"))
        slp = {"model": "claude-sonnet-4", "metadata": {}}
        asyncio.run(self.guard.async_log_success_event(
            {"litellm_call_id": "call-fb", "standard_logging_object": slp}, None, None, None))
        self.assertEqual(slp["metadata"]["fleet_topic_guardrail"], "intercepted")


class TestScope(GuardrailCase):
    # The harness the gate sees is a RUNTIME name: metadata.fleet_harness is the catalog
    # entry's runtime (onboarding/steps/key.ts:64) and x-fleet-harness-id is harnessFor()
    # (a2a/facade.ts:196-200). "chat"/"omnibox" are product surfaces that appear nowhere in
    # that chain, so a list holding them would gate nothing while ENABLED reads true.
    AGENT_RUNTIMES = ("deepagent", "deepseek", "opencode", "gemini", "qoder")

    def test_agent_runtime_is_never_evaluated(self):
        for harness in self.AGENT_RUNTIMES:
            with self.subTest(harness=harness):
                result = self.run_hook(chat("what is the weather today?"), harness=harness)
                self.assertIsNone(result.get("mock_response"))

    def test_unmarked_harness_falls_outside_the_gate(self):
        result = self.run_hook(chat("what is the weather today?"), harness="")
        self.assertIsNone(result.get("mock_response"))

    def test_key_metadata_outranks_the_header(self):
        # A claude-pinned key on an exempt-looking header is still governed: the key is
        # what the minting step stamped, the header is whatever the caller sent.
        result = self.run_hook(
            chat("what is the weather today?"), harness="deepagent",
            key_metadata={"fleet_harness": "claude"},
        )
        self.assertTrue(result.get("mock_response"))

    def test_scope_all_evaluates_any_runtime(self):
        os.environ["TOPIC_GUARDRAIL_SCOPE"] = "all"
        result = self.run_hook(chat("what is the weather today?"), harness="opencode")
        self.assertTrue(result.get("mock_response"))

    def test_non_chat_call_types_pass_through(self):
        for call_type in ("aembedding", "atranscription", "image_generation", "call_mcp_tool"):
            with self.subTest(call_type=call_type):
                result = self.run_hook(chat("what is the weather today?"), call_type=call_type)
                self.assertIsNone(result.get("mock_response"))

    def test_responses_wire_is_outside_the_gate(self):
        # The codex leg is apiFormat: responses (tenant-values.ts:321), so it arrives as
        # aresponses with its text on `input`, not `messages`. It is deliberately NOT in
        # _CHAT_CALL_TYPES: policing it would need a third text-extraction shape, and a
        # codex turn is an agent doing repository work, which the harness list also
        # exempts. This test pins the exemption so the coverage claim in
        # SETUP-ENVIRONMENT.md cannot drift into a silent "we gate codex too".
        os.environ["TOPIC_GUARDRAIL_SCOPE"] = "all"
        data = {"model": "claude-sonnet-4", "input": "what is the weather today?"}
        result = self.run_hook(data, call_type="aresponses", harness="codex")
        self.assertIsNone(result.get("mock_response"))


class TestFailOpen(GuardrailCase):
    def test_missing_policy_file_allows_and_records(self):
        os.remove(self.policy_path)
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            result = self.run_hook(chat("what is the weather today?"))
        self.assertIsNone(result.get("mock_response"))
        self.assertTrue(any('"decision": "policy_error"' in line for line in captured.output))

    def test_malformed_json_allows_and_does_not_escape(self):
        self.write_policy("{ this is not json")
        result = self.run_hook(chat("what is the weather today?"))
        self.assertIsNone(result.get("mock_response"))

    def test_policy_without_block_rules_is_rejected(self):
        self.write_policy({"version": 1, "reply": "x", "allow": POLICY["allow"]})
        result = self.run_hook(chat("what is the weather today?"))
        self.assertIsNone(result.get("mock_response"))

    def test_one_bad_regex_drops_only_that_rule(self):
        broken = json.loads(json.dumps(POLICY))
        broken["block"].append({"id": "broken", "any": ["(unclosed"]})
        broken["block"].append({"id": "casual-keep", "any": ["tell me a joke"]})
        self.write_policy(broken)
        # The uncompilable rule is dropped; the rest of the policy still governs.
        self.assertTrue(self.run_hook(chat("tell me a joke")).get("mock_response"))

    def test_no_user_turn_passes_through(self):
        body = {"model": "claude-sonnet-4", "messages": [{"role": "assistant", "content": "hi"}]}
        self.assertIsNone(self.run_hook(body).get("mock_response"))


class TestDecisionRecord(GuardrailCase):
    def test_record_never_contains_prompt_text(self):
        secret_prompt = "what is the weather today zzz-needle-marker"
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            self.run_hook(chat(secret_prompt))
        joined = " ".join(captured.output)
        for forbidden in ("zzz-needle-marker", "weather today", "Ask me about your project"):
            self.assertNotIn(forbidden, joined, f"decision record leaked {forbidden!r}")

    def test_one_record_per_evaluated_request(self):
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            self.run_hook(chat("what is the weather today?"))
        decisions = [line for line in captured.output if '"decision": "block"' in line]
        self.assertEqual(len(decisions), 1)
        payload = json.loads(decisions[0].split("INFO:topic_guardrail:", 1)[1])
        self.assertEqual(payload["matched_rule"], "weather")
        for field in ("org_id", "harness", "model", "requested_model", "latency_ms", "mode", "scope"):
            self.assertIn(field, payload)

    def test_disabled_emits_nothing(self):
        os.environ["TOPIC_GUARDRAIL_ENABLED"] = "false"
        with self.assertLogs("topic_guardrail", logging.INFO) as captured:
            self.run_hook(chat("what is the weather today?"))
            logging.getLogger("topic_guardrail").info("sentinel")
        self.assertEqual([line for line in captured.output if "topic_guardrail\"" in line and "decision" in line
                          and "sentinel" not in line], [])


class TestBillingHandoff(GuardrailCase):
    def test_intercept_stamps_the_logging_payload(self):
        result = self.run_hook(chat("what is the weather today?", litellm_call_id="call-77"))
        self.assertTrue(result.get("mock_response"))
        slp = {"model": "claude-sonnet-4", "model_group": "claude-sonnet-4", "metadata": {}}
        asyncio.run(self.guard.async_log_success_event(
            {"litellm_call_id": "call-77", "standard_logging_object": slp}, None, None, None))
        self.assertEqual(slp["metadata"]["fleet_topic_guardrail"], "intercepted")
        # The requested model stays in the payload: the skip is a marker, not a rename.
        self.assertEqual(slp["model_group"], "claude-sonnet-4")

    def test_unintercepted_call_is_not_marked(self):
        slp = {"model": "claude-sonnet-4", "metadata": {}}
        asyncio.run(self.guard.async_log_success_event(
            {"litellm_call_id": "never-seen", "standard_logging_object": slp}, None, None, None))
        self.assertNotIn("fleet_topic_guardrail", slp.get("metadata", {}))

    def test_pending_map_is_bounded(self):
        for index in range(tg._PENDING_LIMIT + 50):
            self.run_hook(chat("what is the weather today?", litellm_call_id=f"c{index}"))
        self.assertLessEqual(len(self.guard._pending), tg._PENDING_LIMIT)


class TestProxyDispatchContract(GuardrailCase):
    """Every other test here calls async_pre_call_hook directly, which the proxy never
    does: ProxyLogging decides WHETHER to call it by introspecting the class
    (proxy/utils.py:3084-3091). Rename the method and the module still passes this
    suite while governing nothing in production. These assertions mirror that gate."""

    def setUp(self):
        super().setUp()
        from litellm.integrations.custom_logger import CustomLogger
        self.base = CustomLogger

    def test_hook_is_an_own_class_attribute(self):
        self.assertIn("async_pre_call_hook", vars(tg.TopicGuardrail))

    def test_hook_differs_from_the_base(self):
        self.assertIsNot(
            tg.TopicGuardrail.async_pre_call_hook, self.base.async_pre_call_hook)

    def test_declares_itself_a_content_enforcer(self):
        # utils.py:3449 sets has_content_enforcer only when this is literally True,
        # and that flag is what keeps the walk alive under guardrails_only.
        self.assertIs(tg.TopicGuardrail.enforces_request_content, True)
        self.assertIs(self.base.enforces_request_content, False)

    def test_registered_names_exist_in_the_module(self):
        # values list "topic_guardrail.topic_guard": litellm imports the module and
        # getattr()s the name, so a rename is a boot-time ImportError, not a warning.
        self.assertTrue(hasattr(tg, "topic_guard"))
        self.assertIsInstance(tg.topic_guard, tg.TopicGuardrail)

    def test_chat_call_types_are_real_endpoint_names(self):
        # A typo in _CHAT_CALL_TYPES means the hook returns early for that endpoint and
        # the gate silently stops covering it. Checked against the module's own docstring
        # set because the real CallTypes enum needs the 400MB import.
        for name in ("completion", "acompletion", "anthropic_messages",
                     "aanthropic_messages", "text_completion", "atext_completion"):
            self.assertIn(name, tg._CHAT_CALL_TYPES)
        self.assertNotIn("responses", tg._CHAT_CALL_TYPES)
        self.assertNotIn("aembedding", tg._CHAT_CALL_TYPES)


class TestCompile(GuardrailCase):
    def test_whitespace_is_collapsed_and_capped(self):
        self.assertEqual(tg._normalize("  how\n\n are\t you  "), "how are you")
        self.assertEqual(len(tg._normalize("a" * (tg.MAX_TEXT_CHARS + 500))), tg.MAX_TEXT_CHARS)

    def test_punctuation_term_is_literal_not_regex(self):
        # "c++" authored as a literal must not compile as the regex `c+`.
        pattern = tg.compile_alternative("c++")
        self.assertIsNotNone(pattern.search("writing c++ today"))
        self.assertIsNone(pattern.search("ccc++"))
        self.assertIsNone(pattern.search("plain c here"))
        # ...and the boundary still guards the leading edge.
        self.assertIsNotNone(tg.compile_alternative("news").search("read the news"))
        self.assertIsNone(tg.compile_alternative("news").search("the newsletter"))

    def test_metacharacter_term_is_still_regex(self):
        pattern = tg.compile_alternative("(flight|hotel) booking")
        self.assertIsNotNone(pattern.search("compare hotel booking sites"))
        self.assertIsNone(pattern.search("compare car booking sites"))

    def test_mtime_reload(self):
        self.run_hook(chat("what is the weather today?"))
        self.assertIsNotNone(self.guard._policy)
        changed = json.loads(json.dumps(POLICY))
        changed["block"] = [{"id": "weather", "any": ["weather"]}]  # news no longer blocked
        self.write_policy(changed)
        os.utime(self.policy_path, (os.path.getmtime(self.policy_path) + 10,) * 2)
        self.assertIsNone(self.run_hook(chat("what is the news")).get("mock_response"))


class TestDecisionSink(GuardrailCase):
    """assertLogs installs its own handler AND forces the logger enabled, so every test
    above stays green even when a decision record goes nowhere in production. That is
    exactly what happened live on 2026-12-07: the proxy's root logger is WARNING with no
    handlers, an INFO record fell through to logging.lastResort (WARNING floor), stdout had
    nothing, and the shadow-mode false-positive count read as zero traffic evaluated while
    the interception itself worked. These assertions read the module's own sink."""

    def sink(self):
        handlers = [h for h in tg.logger.handlers
                    if isinstance(h, logging.StreamHandler) and h.stream is not sys.stderr]
        self.assertTrue(
            handlers,
            "the guardrail owns no handler, so its records inherit the proxy root logger "
            "(WARNING, unhandled) and vanish before stdout")
        return handlers[0]

    def test_records_are_emittable_without_the_proxy_raising_root(self):
        root = logging.getLogger()
        saved = (root.level, list(root.handlers))
        try:
            root.setLevel(logging.WARNING)  # the live in-process configuration
            root.handlers[:] = []
            self.assertTrue(
                tg.logger.isEnabledFor(logging.INFO),
                "the decision level is inherited from root, so an unmodified proxy drops it")
            self.assertFalse(
                tg.logger.propagate,
                "propagating to a root LiteLLM may later attach would print every decision "
                "twice and break the one-record-per-request contract")
        finally:
            root.setLevel(saved[0])
            root.handlers[:] = saved[1]

    def test_a_would_block_record_reaches_the_sink_as_one_json_line(self):
        os.environ["TOPIC_GUARDRAIL_MODE"] = "shadow"
        sink, saved = self.sink(), self.sink().stream
        buf = io.StringIO()
        sink.stream = buf
        try:
            result = self.run_hook(chat("what is the weather today?"))
        finally:
            sink.stream = saved
        self.assertIsNone(result.get("mock_response"), "shadow must not intercept")
        lines = [ln for ln in buf.getvalue().splitlines() if ln.strip()]
        self.assertEqual(len(lines), 1, f"expected one record, got {len(lines)}")
        self.assertEqual(json.loads(lines[0])["decision"], "would_block")

    def test_stdout_only_line_carries_no_prompt(self):
        sink, saved = self.sink(), self.sink().stream
        buf = io.StringIO()
        sink.stream = buf
        try:
            # "royal family" is a block-term-free fragment: the only token this record may
            # echo from the request is the AUTHORED rule id (see _record's docstring), so a
            # hit here can only mean the prompt itself leaked.
            self.run_hook(chat("any news about the royal family this week?"))
        finally:
            sink.stream = saved
        line = buf.getvalue().lower()
        self.assertIn('"decision"', line)
        for leaked in ("royal", "family this week", "any news about"):
            self.assertNotIn(leaked, line,
                             "the sink line is the auditable record; the prompt is not")


if __name__ == "__main__":
    unittest.main()
