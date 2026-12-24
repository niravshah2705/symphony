"""Unit tests for the in-cluster LLM mock (deploy/litellm/llm-mock-server.py).

Run with:  python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'

Why this file exists: the mock is the only instrument that lets ARC-74 prove a
deployment row's `cache_control_injection_points` reach the OUTBOUND request without
buying a provider call (arc74-probe.py gate A4d), and it does that through the
`fleet_echo_cache` key it adds to a non-streamed completion. A response key nothing
imports is invisible to every other test here — rewrite the mock to return a bare
OpenAI body and the probe's 2/0/0 assertion degrades to a 0/0/0 that reads like a
feature regression rather than a broken measuring stick. These tests pin the
instrument to the payload the proxy actually sends.

The module calls `HTTPServer(...).serve_forever()` at import time, so it is loaded by
exec'ing its source with that last statement removed rather than by `import`.
"""

import json
import os
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "llm-mock-server.py")


def load_mock():
    with open(PATH, encoding="utf8") as fh:
        src = fh.read()
    lines = [ln for ln in src.splitlines() if not ln.startswith("HTTPServer(")]
    mod = types.ModuleType("llm_mock_server_under_test")
    mod.__dict__["__file__"] = PATH
    exec("\n".join(lines), mod.__dict__)  # noqa: S102 - repo-owned file, serve_forever stripped
    return mod


MOCK = load_mock()


class CapturingResponse:
    """Enough of BaseHTTPRequestHandler for the two completion paths, bytes kept.

    `wfile` is what the handler actually writes to, so it is a real object here rather than
    a method on self — a mock that only satisfies one of the two paths proves nothing about
    the other.
    """

    def __init__(self):
        self.chunks = []
        self.headers = []
        self.status = None
        self.wfile = self._WFile(self.chunks)

    class _WFile:
        def __init__(self, chunks):
            self._chunks = chunks

        def write(self, b):
            self._chunks.append(b)

        def flush(self):
            pass

    def send_response(self, code):
        self.status = code

    def send_header(self, k, v):
        self.headers.append((k, v))

    def end_headers(self):
        pass


def completion(body):
    """Drive the real handler method, so a change to its body shape is seen here."""
    cap = CapturingResponse()
    MOCK.H.json_completion(cap, body, {})
    return json.loads(b"".join(cap.chunks)), cap


BLOCK = lambda text, **extra: dict({"type": "text", "text": text}, **extra)  # noqa: E731
EPHEMERAL = {"type": "ephemeral"}


class TestCacheSummary(unittest.TestCase):
    def test_a_marked_block_pair_reads_as_two_breakpoints(self):
        # The pair values-base.yaml installs: one system breakpoint, one at the tail.
        got = MOCK.cache_summary({"messages": [
            {"role": "system", "content": [BLOCK("CONTEXT", cache_control=EPHEMERAL)]},
            {"role": "user", "content": [BLOCK("question"), BLOCK("tail", cache_control=EPHEMERAL)]},
        ]})
        self.assertEqual(2, got["marked_blocks"])
        self.assertEqual(["system:blocks1+cache", "user:blocks2+cache"], got["messages"])

    def test_plain_string_content_is_unmarked(self):
        # A row with no injection points, and any row whose provider cannot cache: the hook
        # leaves content as a string, and a test that cannot tell those apart proves nothing.
        got = MOCK.cache_summary({"messages": [
            {"role": "system", "content": "CONTEXT."},
            {"role": "user", "content": "hi"},
        ]})
        self.assertEqual(0, got["marked_blocks"])
        self.assertEqual(["system:str", "user:str"], got["messages"])

    def test_blocks_without_cache_control_are_counted_as_blocks_not_marks(self):
        # Multimodal/Anthropic-native payloads arrive as blocks with no breakpoints. Reporting
        # "blocks0" here would make an unmarked list look like a marked one.
        got = MOCK.cache_summary({"messages": [{"role": "user", "content": [BLOCK("a"), BLOCK("b")]}]})
        self.assertEqual(0, got["marked_blocks"])
        self.assertEqual(["user:blocks2"], got["messages"])

    def test_a_missing_or_typed_stray_block_does_not_raise(self):
        # The payload is built by the proxy, not by us; an unexpected shape must not turn a
        # model call into a 500 from the mock.
        for body in ({}, {"messages": None}, {"messages": [{"role": "user"}]},
                     {"messages": [{"role": "user", "content": ["bare string", None]}]}):
            with self.subTest(body=str(body)[:48]):
                self.assertEqual(0, MOCK.cache_summary(body)["marked_blocks"])

    def test_the_marker_key_name_is_what_the_probe_scans_for(self):
        # arc74-probe.py's echo_of() finds this object by the literal "fleet_echo_cache" in the
        # JSON text, because the proxy re-serializes the upstream body at an unpredictable depth.
        # Renaming the key on only one side fails the gate as "no echo", so both are pinned here.
        probe = os.path.normpath(os.path.join(HERE, "scripts", "arc74-probe.py"))
        with open(probe, encoding="utf8") as fh:
            probe_src = fh.read()
        with open(PATH, encoding="utf8") as fh:
            mock_src = fh.read()
        self.assertIn('"fleet_echo_cache"', probe_src)
        self.assertIn('"fleet_echo_cache"', mock_src)


class TestCompletionResponse(unittest.TestCase):
    def test_non_streamed_completion_carries_the_echo(self):
        # This is the response gate A4d reads: 200, and the marked pair reported back.
        resp, cap = completion({"model": "arc74-probe-w-or", "messages": [
            {"role": "system", "content": [BLOCK("CONTEXT", cache_control=EPHEMERAL)]},
        ]})
        self.assertEqual(200, cap.status)
        self.assertEqual(1, resp["fleet_echo_cache"]["marked_blocks"])
        self.assertEqual(["system:blocks1+cache"], resp["fleet_echo_cache"]["messages"])

    def test_the_mock_still_answers_the_shape_the_harness_needs(self):
        # Dropping the cache echo while "fixing" the mock must not cost the fleet its only
        # zero-spend end-to-end leg: text, finish_reason and usage all stay.
        resp, _ = completion({"model": "mock-gpt", "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual("mock reply", resp["choices"][0]["message"]["content"])
        self.assertEqual("stop", resp["choices"][0]["finish_reason"])
        self.assertEqual(165, resp["usage"]["total_tokens"])
        self.assertEqual(0, resp["fleet_echo_cache"]["marked_blocks"])

    def test_streaming_is_unchanged_and_text_arrives_in_deltas(self):
        # MOCK_DELTAS exists because a single empty-delta chunk let a task settle COMPLETED with
        # no parts at all; the stream answer must still concatenate to the same text.
        cap = CapturingResponse()
        MOCK.H.stream_completion(cap, {"model": "mock-gpt", "stream": True, "messages": []}, {})
        deltas, done = [], False
        for line in b"".join(cap.chunks).decode().splitlines():
            if not line.startswith("data: "):
                continue
            payload = line[6:]
            if payload == "[DONE]":
                done = True
                continue
            obj = json.loads(payload)
            content = obj["choices"][0]["delta"].get("content")
            if content:
                deltas.append(content)
        self.assertTrue(done, "the stream must terminate with [DONE]")
        self.assertEqual("mock reply", "".join(deltas))


if __name__ == "__main__":
    unittest.main()
