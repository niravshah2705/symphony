"""Wire tests for the laya decision adapter (fleet-local/deploy/laya/adapter.py).

Run with:  python3 -m unittest discover -s fleet-local/deploy/laya -p 'test_*.py'

Why this file is the gate at all. The retired laya deployment (#405, whose server half survives
as services/clm-inference) did not fail on the model — it failed because
`packages/shared/src/agent/skill-router/laya-client.js` POSTed `/route` with
`{prompt, candidates, top_k}` to an engine that only answers `/v1/systemone`, and whose own
`/v1/route` means *which checkpoint should read this state*. Any future guess at that wire fails
the same quiet way, so the mapping is asserted here instead of being rediscovered in a cluster:
`_systemone` is stubbed and the outgoing body, the answer derivation, and the response shape are
checked in both directions.

The adapter imports fastapi / pydantic / httpx. None are installed in this repo's host toolchain
(they exist only inside the `fleet-laya` image), so `_install_stubs()` registers just enough of
each to import the module when the real ones are absent. Where they ARE present the shim stays
out of the way. Nothing here contacts a running engine and no checkpoint is loaded.
"""

import asyncio
import importlib
import importlib.util
import json
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


class StubHTTPError(Exception):
    """Stands in for httpx.HTTPError, which `_systemone` catches and turns into a 502."""


def _install_stubs():
    """Minimal fastapi / pydantic / httpx stand-ins so adapter.py imports without them."""

    def _module(name, **attrs):
        if name in sys.modules:
            return sys.modules[name]
        try:
            return importlib.import_module(name)
        except ImportError:
            module = types.ModuleType(name)
            for key, value in attrs.items():
                setattr(module, key, value)
            sys.modules[name] = module
            return module

    class BaseModel:
        # Field defaults arrive as the factory itself (see Field below), so a callable default
        # is invoked: `choices` must be a fresh list, never the `list` object.
        def __init__(self, **kwargs):
            for name in getattr(type(self), "__annotations__", {}):
                default = getattr(type(self), name, None)
                setattr(self, name, default() if callable(default) else default)
            for name, value in kwargs.items():
                setattr(self, name, value)

    def Field(default=None, default_factory=None, **_kwargs):
        return default_factory if default_factory is not None else default

    class HTTPException(Exception):
        def __init__(self, status_code, detail=None):
            super().__init__(f"{status_code}: {detail}")
            self.status_code = status_code
            self.detail = detail

    class FastAPI:
        def __init__(self, *_args, **_kwargs):
            self.routes = []

        def _register(self, path):
            def decorator(func):
                self.routes.append(path)
                return func

            return decorator

        def get(self, path, *_args, **_kwargs):
            return self._register(path)

        def post(self, path, *_args, **_kwargs):
            return self._register(path)

    class JSONResponse:
        def __init__(self, content=None, **_kwargs):
            self.body = content

    class StreamingResponse:
        def __init__(self, iterator=None, **_kwargs):
            self.iterator = iterator

    responses = _module("fastapi.responses", JSONResponse=JSONResponse, StreamingResponse=StreamingResponse)
    fastapi = _module("fastapi", FastAPI=FastAPI, HTTPException=HTTPException, responses=responses)
    if "fastapi" in sys.modules and not hasattr(sys.modules["fastapi"], "FastAPI"):
        sys.modules["fastapi"] = fastapi
    _module("pydantic", BaseModel=BaseModel, Field=Field)

    class AsyncClient:
        def __init__(self, *args, **kwargs):
            raise StubHTTPError("httpx is stubbed: use a fake client for the wire tests")

    _module("httpx", HTTPError=StubHTTPError, Timeout=lambda *a, **kw: None, AsyncClient=AsyncClient)


def load_adapter():
    _install_stubs()
    spec = importlib.util.spec_from_file_location("laya_adapter", os.path.join(HERE, "adapter.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


adapter = load_adapter()


def run(coroutine):
    return asyncio.run(coroutine)


class StubEngine:
    """Replaces `_systemone`: records the arguments, replays a canned engine answer."""

    def __init__(self, answers, envelope=None, status=None):
        self.answers = answers
        self.envelope = envelope or {"model": "typed-decisions", "usage": {"input_tokens": 11, "output_tokens": 3}}
        self.status = status
        self.calls = []

    async def __call__(self, state, questions, min_confidence):
        self.calls.append({"state": state, "questions": questions, "min_confidence": min_confidence})
        if self.status:
            raise adapter.HTTPException(status_code=self.status, detail="upstream said no")
        return {"answers": self.answers, **self.envelope}


class TestDecisionMapping(unittest.TestCase):
    def decide(self, *args, engine=None):
        engine = engine or StubEngine({"decision": {"choice": "ship"}})
        original, adapter._systemone = adapter._systemone, engine
        try:
            result = run(adapter.decide(*args))
        finally:
            adapter._systemone = original
        return result, engine

    def test_choices_become_a_typed_choice_question_keyed_by_label(self):
        result, engine = self.decide("Ship this?", "The build is green.", ["ship", "hold"],
                                     engine=StubEngine({"decision": {"choice": "ship", "score": 0.9, "route": "auto"}}))
        spec = engine.calls[0]["questions"]["decision"]
        self.assertEqual(spec["type"], "choice")
        # criteria maps each label to itself, so the engine's answer is directly usable.
        self.assertEqual(spec["criteria"], {"ship": "ship", "hold": "hold"})
        self.assertEqual(result["answer"], "ship")

    def test_context_rides_in_state_before_the_question(self):
        _, engine = self.decide("Is it safe?", "Tests pass on 3 platforms.", [],
                               engine=StubEngine({"decision": {"noul": 0.8}}))
        self.assertEqual(engine.calls[0]["state"], "Tests pass on 3 platforms.\n\nIs it safe?")

    def test_no_context_leaves_state_as_the_question_alone(self):
        _, engine = self.decide("Is it safe?", "", [], engine=StubEngine({"decision": {"noul": 0.8}}))
        self.assertEqual(engine.calls[0]["state"], "Is it safe?")

    def test_no_choices_ask_a_noul_question_and_answer_yes_or_no(self):
        for noul, expected in ((0.9, "yes"), (0.5, "yes"), (0.49, "no"), (0.0, "no")):
            with self.subTest(noul=noul):
                result, engine = self.decide("Retry the flaky test?", "", [],
                                            engine=StubEngine({"decision": {"noul": noul}}))
                self.assertEqual(engine.calls[0]["questions"]["decision"]["type"], "noul")
                self.assertEqual(result["answer"], expected)
                self.assertEqual(result["decision"]["noul"], noul)

    def test_an_abstention_returns_an_empty_answer_not_a_fabricated_label(self):
        result, _ = self.decide("Ship this?", "", ["ship", "hold"], engine=StubEngine(
            {"decision": {"abstain": True, "prediction_set": ["ship", "hold"], "route": "review"}}))
        self.assertEqual(result["answer"], "")
        self.assertTrue(result["decision"]["abstain"])
        self.assertEqual(result["decision"]["route"], "review")

    def test_min_confidence_is_forwarded_verbatim(self):
        for value in (None, 0.7):
            with self.subTest(min_confidence=value):
                _, engine = self.decide("Ship?", "", ["ship", "hold"], value,
                                       engine=StubEngine({"decision": {"choice": "ship"}}))
                self.assertEqual(engine.calls[0]["min_confidence"], value)

    def test_decision_carries_the_gate_fields_and_nothing_invented(self):
        result, _ = self.decide("Ship?", "", ["ship", "hold"], engine=StubEngine({
            "decision": {"choice": "ship", "score": 0.91, "probabilities": {"ship": 0.91, "hold": 0.09},
                         "prediction_set": ["ship"], "abstain": False, "route": "auto",
                         "answer_confidence": 0.9, "internal_debugging_field": "must not leak"}}))
        self.assertEqual(
            sorted(result["decision"]),
            sorted(["choice", "score", "probabilities", "prediction_set", "abstain", "route",
                    "answer_confidence", "model", "usage"]))
        self.assertNotIn("internal_debugging_field", result["decision"])
        self.assertEqual(result["decision"]["model"], "typed-decisions")

    def test_an_empty_question_is_rejected_before_the_engine_is_dialed(self):
        engine = StubEngine({})
        with self.assertRaises(adapter.HTTPException) as caught:
            self.decide("   ", "", [], engine=engine)
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(engine.calls, [])

    def test_over_cap_choices_fail_loud_instead_of_truncating(self):
        engine = StubEngine({})
        with self.assertRaises(adapter.HTTPException) as caught:
            self.decide("Pick one", "", [f"c{i}" for i in range(adapter.MAX_CANDIDATES + 1)], engine=engine)
        self.assertEqual(caught.exception.status_code, 422)
        self.assertEqual(engine.calls, [])


class TestSystemOneWire(unittest.TestCase):
    """The body `_systemone` actually POSTs — the half a stubbed `_systemone` cannot check."""

    def call(self, response=None, error=None, min_confidence=None):
        posted = []

        class FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_exc):
                return False

            async def post(self, url, json=None):
                posted.append({"url": url, "json": json})
                if error:
                    raise error
                return response

        original = adapter.httpx.AsyncClient
        adapter.httpx.AsyncClient = FakeClient
        try:
            outcome = run(adapter._systemone("state", {"decision": {"type": "noul"}}, min_confidence))
        except Exception as error:  # HTTPException / StubHTTPError: the callers assert on both
            outcome = error
        finally:
            adapter.httpx.AsyncClient = original
        return outcome, (posted[0] if posted else {})

    def test_the_engine_dials_the_pod_loopback_and_nothing_else(self):
        _, posted = self.call(response=types.SimpleNamespace(status_code=200, json=lambda: {"answers": {}}))
        self.assertEqual(posted["url"], "http://127.0.0.1:8000/v1/systemone")

    def test_the_body_names_the_checkpoint_and_omits_an_unset_confidence(self):
        _, posted = self.call(response=types.SimpleNamespace(status_code=200, json=lambda: {"answers": {}}))
        self.assertEqual(sorted(posted["json"]), ["model", "questions", "state"])
        self.assertEqual(posted["json"]["model"], adapter.MODEL)
        _, posted = self.call(response=types.SimpleNamespace(status_code=200, json=lambda: {"answers": {}}),
                              min_confidence=0.7)
        self.assertEqual(posted["json"]["min_confidence"], 0.7)

    def test_an_unreachable_engine_is_a_502_that_names_the_address(self):
        outcome, _ = self.call(error=StubHTTPError("connection refused"))
        self.assertIsInstance(outcome, adapter.HTTPException)
        self.assertEqual(outcome.status_code, 502)
        self.assertIn("127.0.0.1:8000", outcome.detail)

    def test_an_upstream_status_is_passed_through_not_flattened(self):
        # The engine's own 4xx names the field the caller got wrong; hiding it behind a 502 is
        # what makes a bad question schema undebuggable from the agent side.
        outcome, _ = self.call(response=types.SimpleNamespace(status_code=422, text="bad criteria"))
        self.assertEqual(outcome.status_code, 422)
        self.assertEqual(outcome.detail, "bad criteria")


class TestRouteContract(unittest.TestCase):
    """`POST /route` is the shape laya-client.js already reads back — selected_ids first."""

    def request(self, prompt="fix the slow query", candidates=None, top_k=2):
        if candidates is None:
            candidates = [
                {"id": "sk-1", "name": "sql-review", "description": "Reviews SQL for index misuse."},
                {"id": "sk-2", "name": "migrations", "description": "Writes and applies DB migrations."},
                {"id": "sk-3", "name": "flaky-triage", "description": "Re-runs and classifies flakes."},
            ]
        return adapter.RouteRequest(
            prompt=prompt,
            candidates=[adapter.RouteCandidate(**item) for item in candidates],
            top_k=top_k,
        )

    def route(self, req, engine):
        original, adapter._systemone = adapter._systemone, engine
        try:
            result = run(adapter.route(req))
        finally:
            adapter._systemone = original
        return result, engine

    def test_candidates_are_ranked_by_probability_not_input_order(self):
        engine = StubEngine({"route": {"probabilities": {"sk-2": 0.2, "sk-1": 0.75, "sk-3": 0.05},
                                      "route": "auto", "abstain": False}})
        result, _ = self.route(self.request(), engine)
        self.assertEqual(result["selected_ids"], ["sk-1", "sk-2"])
        self.assertEqual([r["id"] for r in result["results"]], ["sk-1", "sk-2"])
        self.assertEqual(result["total_candidates"], 3)

    def test_criteria_use_the_id_and_the_text_the_engine_reads(self):
        engine = StubEngine({"route": {"probabilities": {"sk-1": 1.0}}})
        _, engine = self.route(self.request(top_k=1), engine)
        spec = engine.calls[0]["questions"]["route"]
        self.assertEqual(spec["type"], "choice")
        self.assertEqual(spec["criteria"]["sk-1"], "sql-review: Reviews SQL for index misuse.")

    def test_an_empty_candidate_list_is_passthrough_not_an_error(self):
        engine = StubEngine({})
        result, _ = self.route(self.request(candidates=[]), engine)
        self.assertEqual(result["selected_ids"], [])
        self.assertEqual(engine.calls, [])

    def test_candidates_beyond_the_cap_are_refused_not_silently_ranked(self):
        engine = StubEngine({})
        with self.assertRaises(adapter.HTTPException) as caught:
            self.route(self.request(candidates=[{"id": f"sk-{i}"} for i in range(adapter.MAX_CANDIDATES + 1)]), engine)
        self.assertEqual(caught.exception.status_code, 422)
        self.assertEqual(engine.calls, [])

    def test_top_k_below_one_still_returns_one_pick(self):
        engine = StubEngine({"route": {"probabilities": {"sk-1": 0.6, "sk-2": 0.4}}})
        result, _ = self.route(self.request(top_k=0), engine)
        self.assertEqual(result["selected_ids"], ["sk-1"])

    def test_a_missing_answer_is_a_502(self):
        engine = StubEngine({"route": "not-a-dict"})
        with self.assertRaises(adapter.HTTPException) as caught:
            self.route(self.request(), engine)
        self.assertEqual(caught.exception.status_code, 502)


class TestChatCompletionWire(unittest.TestCase):
    def test_usage_maps_to_the_openai_token_names(self):
        completion = adapter._chat_completion("hi", "laya-decision", {"input_tokens": 4, "output_tokens": 2})
        self.assertEqual(completion["usage"], {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6})
        self.assertEqual(completion["choices"][0]["message"], {"role": "assistant", "content": "hi"})
        self.assertEqual(completion["object"], "chat.completion")

    def test_missing_usage_is_omitted_rather_than_reporting_zero(self):
        # A zero-token completion reads as "the engine counted", which teaches a LiteLLM budget
        # to treat a decision call as free; absence is the honest signal.
        self.assertNotIn("usage", adapter._chat_completion("hi", "laya-decision", {}))

    def test_the_message_content_is_the_whole_result_as_json(self):
        engine = StubEngine({"decision": {"choice": "ship", "route": "auto"}})
        original, adapter._systemone = adapter._systemone, engine
        try:
            payload = run(adapter.chat_completions(adapter.ChatRequest(
                model="laya-decision",
                messages=[adapter.ChatMessage(role="user", content="Ship this?")],
                choices=["ship", "hold"])))
        finally:
            adapter._systemone = original
        body = payload.body
        content = json.loads(body["choices"][0]["message"]["content"])
        self.assertEqual(content["answer"], "ship")
        self.assertEqual(content["decision"]["route"], "auto")
        self.assertEqual(body["model"], "laya-decision")

    def test_streaming_emits_one_chunk_and_the_done_sentinel(self):
        engine = StubEngine({"decision": {"noul": 0.9}})
        original, adapter._systemone = adapter._systemone, engine
        try:
            response = run(adapter.chat_completions(adapter.ChatRequest(
                messages=[adapter.ChatMessage(role="user", content="Retry?")], stream=True)))
            frames = run(self.collect(response.iterator))
        finally:
            adapter._systemone = original
        self.assertEqual(frames[-1].strip(), "data: [DONE]")
        payload = json.loads(frames[0].removeprefix("data: ").strip())
        self.assertEqual(payload["object"], "chat.completion.chunk")
        self.assertEqual(json.loads(payload["choices"][0]["delta"]["content"])["answer"], "yes")

    @staticmethod
    async def collect(iterator):
        return [frame async for frame in iterator]

    def test_the_last_user_message_is_the_question(self):
        engine = StubEngine({"decision": {"noul": 0.7}})
        original, adapter._systemone = adapter._systemone, engine
        try:
            run(adapter.chat_completions(adapter.ChatRequest(messages=[
                adapter.ChatMessage(role="user", content="first question"),
                adapter.ChatMessage(role="assistant", content="answer"),
                adapter.ChatMessage(role="user", content="second question"),
            ])))
        finally:
            adapter._systemone = original
        self.assertEqual(engine.calls[0]["state"], "second question")


class TestDeploymentWiring(unittest.TestCase):
    """Static gates: the addresses the cluster dials must agree across files, since each is
    referenced by exactly one other file and a disagreement is a runtime 502."""

    def read(self, path):
        with open(path if os.path.isabs(path) else os.path.join(HERE, path), "r", encoding="utf-8") as handle:
            return handle.read()

    def test_service_port_matches_every_url_that_names_it(self):
        manifest = self.read("laya.yaml")
        self.assertIn("port: 8088", manifest)
        self.assertIn('value: "8088"', manifest)
        self.assertIn("http://laya.kagent.svc.cluster.local:8088/v1/decisions",
                      self.read(os.path.join(HERE, "..", "decision-mcp", "server.py")))

    def test_the_engine_binds_loopback_and_only_the_adapter_is_exposed(self):
        manifest = self.read("laya.yaml")
        self.assertRegex(manifest, r"LAYA_HOST\n\s+value: \"127\.0\.0\.1\"")
        self.assertIn("targetPort: decision", manifest)
        self.assertNotIn("targetPort: 8000", manifest)

    def test_adapter_default_upstream_is_the_loopback_engine(self):
        self.assertEqual(adapter.UPSTREAM, "http://127.0.0.1:8000")

    def test_startup_probe_outlives_a_cpu_checkpoint_build(self):
        # LAYA_PRELOAD builds the checkpoint before uvicorn binds; the retired Cloud Run
        # service died precisely because its probe window was shorter than that.
        self.assertRegex(self.read("laya.yaml"), r"startupProbe:[\s\S]*?failureThreshold: 60")


if __name__ == "__main__":
    unittest.main()
