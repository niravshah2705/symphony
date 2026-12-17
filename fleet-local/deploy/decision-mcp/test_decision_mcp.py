"""Wire tests for decision-mcp (fleet-local/deploy/decision-mcp/server.py).

Run with:  python3 -m unittest discover -s fleet-local/deploy/decision-mcp -p 'test_*.py'

What this pins is the ONE promise the subagent's prompt is built on: `stored` is true exactly
when a row exists. A kagent subAgent binding hands the turn over, so there is no parent turn left
to persist the answer afterwards — this tool is the persistence point, and a version of it that
returned `stored: true` while DATABASE_URL was unset would make an agent report a record nobody
wrote. So every branch of that boolean is asserted, along with the columns the row lands in and the
fact that the address it dials is the same one the Deployment and the NetworkPolicy agree on.

server.py imports mcp / asyncpg / httpx. None are installed in this repo's host toolchain (they
exist only inside the `fleet-decision-mcp` image), so `_install_stubs()` registers just enough of
each to import the module, and the shim stays out of the way when the real packages are present.
Nothing here opens a socket or connects to a database.
"""

import asyncio
import importlib
import importlib.util
import json
import os
import re
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "server.py")
MODULE = "decision_mcp_server_under_test"
ENV_KEYS = ("DECISION_API_URL", "DATABASE_URL", "FLEET_ORG_ID", "DECISION_TIMEOUT_S")


def _install_stubs():
    """Just enough mcp / asyncpg / httpx for server.py to import without them."""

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

    class FastMCP:
        # The real decorator registers the function; the tests only need the callable back.
        def __init__(self, *args, **kwargs):
            self.tools = {}

        def tool(self, *args, **kwargs):
            def register(fn):
                self.tools[fn.__name__] = fn
                return fn

            return register(*args) if args and callable(args[0]) else register

        def run(self, *args, **kwargs):
            raise AssertionError("mcp.run() must not be reached from a test")

    for name in ("mcp", "mcp.server"):
        _module(name)
    fastmcp = _module("mcp.server.fastmcp", FastMCP=FastMCP)
    sys.modules["mcp"].server = sys.modules["mcp.server"]
    sys.modules["mcp.server"].fastmcp = fastmcp

    class Response:
        # `text` is lazy and default=str: a test that hands back a value json.dumps would reject
        # is asserting the INSERT survives it, not the stub.
        def __init__(self, status_code=200, body=None, text=None):
            self.status_code = status_code
            self._body = {} if body is None else body
            self._text = text

        @property
        def text(self):
            return self._text if self._text is not None else json.dumps(self._body, default=str)

        def json(self):
            return self._body

    class AsyncClient:
        # _next is set per test; the call log lets a test assert the request without a socket.
        _next = None
        calls = []

        def __init__(self, *args, **kwargs):
            self.kwargs = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url, json=None, **kwargs):
            AsyncClient.calls.append({"url": url, "json": json, "client": self.kwargs})
            if callable(AsyncClient._next):
                return AsyncClient._next(url, json)
            return AsyncClient._next

    class HTTPError(Exception):
        pass

    _module("httpx", AsyncClient=AsyncClient, HTTPError=HTTPError, Response=Response)

    class Conn:
        def __init__(self, state):
            self.state = state

        async def fetchval(self, query, *args):
            self.state["queries"].append((query, args))
            return self.state.get("record_id", 1)

        async def close(self):
            self.state["closed"] = True

    class Asyncpg:
        state = {}

        @staticmethod
        async def connect(dsn):
            if Asyncpg.state.get("raise"):
                raise Asyncpg.state["raise"]
            return Conn(Asyncpg.state)

    _module("asyncpg", connect=Asyncpg.connect)
    sys.modules["asyncpg"].state = Asyncpg.state
    return AsyncClient, Asyncpg


ASYNC_CLIENT, ASYNCPG = _install_stubs()


def _load(**env):
    """Import server.py with a chosen environment, because DATABASE_URL and FLEET_ORG_ID are read
    at import time — one module-level constant each, so a reload is the only way to test both
    halves of `stored` without editing the process env of the test runner by hand."""
    for key in ENV_KEYS:
        os.environ.pop(key, None)
    os.environ.update({k: v for k, v in env.items() if v is not None})
    # A fresh import rather than importlib.reload: reload reuses the module object, and the
    # constants below are read once at import — a stale one would make a test pass on the
    # previous environment.
    sys.modules.pop(MODULE, None)
    spec = importlib.util.spec_from_file_location(MODULE, SERVER)
    module = importlib.util.module_from_spec(spec)
    sys.modules[MODULE] = module
    spec.loader.exec_module(module)
    ASYNC_CLIENT.calls = []
    ASYNC_CLIENT._next = None
    ASYNCPG.state = sys.modules["asyncpg"].state = {"queries": [], "record_id": 1}
    return module


def _fn(module):
    """The registered callable, whether the decorator returned the function (stub, and the
    FastMCP releases that hand it back) or a tool object wrapping it."""
    target = module.decide_and_store
    return getattr(target, "fn", None) or getattr(target, "func", None) or target


def _call(fn, **kwargs):
    return asyncio.run(fn(**kwargs))


class TestStoredFlag(unittest.TestCase):
    def test_a_written_row_is_the_only_way_to_report_stored(self):
        module = _load(DATABASE_URL="postgresql://u@h/db", FLEET_ORG_ID="org-1")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            body={"answer": "ship", "decision": {"route": "auto", "answer_confidence": 0.83}}
        )
        out = _call(_fn(module), question="Ship now?", session_id="s-1")
        self.assertEqual(out["stored"], True)
        self.assertEqual(out["record_id"], 1)
        self.assertEqual(out["answer"], "ship")

    def test_no_database_url_means_stored_is_false(self):
        # The failure this file exists for: a misconfigured Deployment (secret missing, key
        # misspelled) would otherwise answer with a plausible label and a claim of persistence.
        module = _load()  # DATABASE_URL unset
        self.assertEqual(module.DATABASE_URL, "")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            body={"answer": "hold", "decision": {"route": "review"}}
        )
        out = _call(_fn(module), question="Hold?", session_id="s-2")
        self.assertEqual(out["stored"], False)
        self.assertIsNone(out["record_id"])
        self.assertEqual(out["answer"], "hold")

    def test_a_failed_insert_is_not_reported_as_stored(self):
        module = _load(DATABASE_URL="postgresql://u@h/db")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(body={"answer": "ship"})
        ASYNCPG.state["raise"] = RuntimeError("relation agent_answers does not exist")
        with self.assertRaises(RuntimeError):
            _call(_fn(module), question="Ship?")


class TestRow(unittest.TestCase):
    def test_the_insert_names_the_columns_and_the_jsonb_cast(self):
        module = _load(DATABASE_URL="postgresql://u@h/db", FLEET_ORG_ID="1e4d68f4-4434-43f0-a970-4634fcde0723")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            body={"answer": "fix-test", "decision": {"probabilities": {"retry": 0.31, "fix-test": 0.69}}}
        )
        _call(_fn(module), question="Retry or fix?", session_id="sess-9", context="CI failed on the schema step.")
        query, args = list(ASYNCPG.state["queries"])[0]
        self.assertIn("INSERT INTO agent_answers", query)
        self.assertIn("$5::jsonb", query, "decision must arrive as jsonb, not text")
        org_id, session_id, question, answer, decision = args
        self.assertEqual(org_id, "1e4d68f4-4434-43f0-a970-4634fcde0723")
        self.assertEqual(session_id, "sess-9")
        self.assertEqual(question, "Retry or fix?")
        self.assertEqual(answer, "fix-test")
        self.assertEqual(json.loads(decision)["probabilities"]["fix-test"], 0.69)

    def test_an_unstamped_org_stores_null_rather_than_an_empty_tenant(self):
        module = _load(DATABASE_URL="postgresql://u@h/db")  # FLEET_ORG_ID unset: a shared stack
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(body={"answer": "ship"})
        _call(_fn(module), question="Ship?", session_id="s-3")
        self.assertIsNone(list(ASYNCPG.state["queries"])[0][1][0])

    def test_an_abstaining_answer_is_empty_not_the_string_None(self):
        # Laya abstains with no label. str(None) would write "None" into the column that the
        # verification query and every downstream reader treat as the decision.
        module = _load(DATABASE_URL="postgresql://u@h/db")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            body={"answer": None, "decision": {"abstain": True}}
        )
        out = _call(_fn(module), question="An unbound question?", session_id="s-4")
        self.assertEqual(out["answer"], "")
        self.assertEqual(list(ASYNCPG.state["queries"])[0][1][3], "")

    def test_a_numeric_answer_is_stored_as_text(self):
        module = _load(DATABASE_URL="postgresql://u@h/db")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            body={"answer": 0.62, "decision": {"kind": "score"}}
        )
        out = _call(_fn(module), question="How risky is this?", session_id="s-5")
        self.assertEqual(out["answer"], "0.62")

    def test_a_decision_with_a_non_json_value_still_writes(self):
        # The engine returns numpy scalars in the probability table; json.dumps(..., default=str)
        # is what keeps a score of 0.69-float32 from failing the insert after the answer already
        # came back.
        class Scalar:
            def __str__(self):
                return "0.69"

        module = _load(DATABASE_URL="postgresql://u@h/db")
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            body={"answer": "ship", "decision": {"p": Scalar()}}
        )
        _call(_fn(module), question="Ship?", session_id="s-6")
        decision = json.loads(list(ASYNCPG.state["queries"])[0][1][4])
        self.assertEqual(decision["p"], "0.69")


class TestUpstream(unittest.TestCase):
    def test_the_question_and_choices_are_forwarded_and_none_choices_become_empty(self):
        module = _load()
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(body={"answer": "ship"})
        _call(_fn(module), question="Ship?", choices=["ship", "hold"], context="ctx")
        sent = ASYNC_CLIENT.calls[0]["json"]
        self.assertEqual(sent, {"question": "Ship?", "context": "ctx", "choices": ["ship", "hold"]})
        ASYNC_CLIENT.calls = []
        _call(_fn(module), question="Ship?", choices=None)
        self.assertEqual(ASYNC_CLIENT.calls[0]["json"]["choices"], [])

    def test_a_blank_question_raises_before_the_engine_is_dialed(self):
        module = _load()
        with self.assertRaises(ValueError):
            _call(_fn(module), question="   ")
        self.assertEqual(ASYNC_CLIENT.calls, [])

    def test_an_engine_error_surfaces_as_an_error_not_an_answer(self):
        # The specialist's prompt says "if the tool fails, say it failed". That only holds if the
        # tool actually fails here rather than returning an empty answer the model could fill in.
        module = _load()
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(
            status_code=502, body={}, text="upstream unavailable"
        )
        with self.assertRaises(RuntimeError) as caught:
            _call(_fn(module), question="Ship?")
        self.assertIn("502", str(caught.exception))
        self.assertEqual(ASYNCPG.state.get("queries", []), [])

    def test_the_timeout_reaches_the_client(self):
        module = _load(DECISION_TIMEOUT_S="5")
        self.assertEqual(module.DECISION_TIMEOUT_S, 5.0)
        ASYNC_CLIENT._next = lambda url, body: sys.modules["httpx"].Response(body={"answer": "ship"})
        _call(_fn(module), question="Ship?")
        self.assertEqual(ASYNC_CLIENT.calls[0]["client"]["timeout"], 5.0)
        defaulted = _load()  # the default: a CPU forward pass is seconds, not milliseconds
        self.assertEqual(defaulted.DECISION_TIMEOUT_S, 60.0)


class TestDeploymentWiring(unittest.TestCase):
    def test_the_default_address_is_the_manifest_address(self):
        # Three files spell this URL: server.py's default, the Deployment env, and the NetworkPolicy
        # that lets the pod reach it. Two of them drifting is a tool that errors in production with
        # nothing wrong in the code, so the manifest is read rather than trusted.
        module = _load()
        with open(os.path.join(HERE, "decision-mcp.yaml"), encoding="utf-8") as fh:
            manifest = fh.read()
        self.assertRegex(manifest, r'value:\s*"?' + re.escape(module.DECISION_API_URL))
        self.assertIn("http://laya.kagent.svc.cluster.local:8088/v1/decisions", module.DECISION_API_URL)

    def test_the_port_matches_the_service_that_serves_it(self):
        module = _load()
        with open(os.path.join(HERE, "..", "laya", "laya.yaml"), encoding="utf-8") as fh:
            laya = fh.read()
        self.assertIn("//laya.kagent.svc.cluster.local:8088/v1/decisions", module.DECISION_API_URL)
        self.assertIn("port: 8088", laya, "the adapter must still be the thing on :8088")


if __name__ == "__main__":
    unittest.main()
