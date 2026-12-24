"""Wire tests for markitdown-mcp (fleet-local/deploy/markitdown-mcp/server.py).

Run with:  python3 -m unittest discover -s fleet-local/deploy/markitdown-mcp -p 'test_*.py'

What this pins is the ONE promise the whole server exists for: no byte is ever fetched, and
no file is ever opened, except through the validated path. Upstream `markitdown-mcp` hands
the URI straight to `MarkItDown.convert_uri()` — redirects followed, addresses unchecked,
`file:` and `data:` accepted — so every refusal code below is a hole that would otherwise
be open on an unauthenticated shared pod. The redirect chain that matters most
(`public-host 302 → 169.254.169.254`) is asserted as a *sequence*, not just a final answer,
because a guard that validates only the first URL is the bug this file exists to catch.

server.py imports httpx and the mcp SDK, and lazily imports markitdown inside the conversion
path. None of those are installed in this repo's host toolchain (they exist only inside the
`fleet-markitdown-mcp` image), so `_install_stubs()` registers just enough of each to import
the module and drive one conversion, and the shim stays out of the way when the real
packages are present. Nothing here opens a socket, resolves DNS, or reads the filesystem.
"""

import asyncio
import importlib
import importlib.util
import ipaddress
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "server.py")
MODULE = "markitdown_mcp_server_under_test"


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


class _Streamed:
    """The async-context-manager shape server.py consumes out of client.stream()."""

    def __init__(self, status_code=200, headers=None, chunks=(b"%PDF-1.7 fake",)):
        self.status_code = status_code
        self.headers = headers or {}
        self._chunks = list(chunks)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def aiter_bytes(self, size=0):
        for chunk in self._chunks:
            yield chunk


class _Client:
    """Scripted httpx.AsyncClient: one queued response per stream() call."""

    script = []
    calls = []
    clients = []

    def __init__(self, *args, **kwargs):
        self.kwargs = kwargs
        # Recorded so a test can pin how the client is built, not only what it returns.
        _Client.clients.append(kwargs)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def stream(self, method, url, **kwargs):
        # Deliberately NOT async: httpx's client.stream() returns an async context manager,
        # and a coroutine here would make `async with client.stream(...)` fail in a way the
        # real client never does. The log is what the redirect test asserts on.
        _Client.calls.append({"method": method, "url": url, "kwargs": kwargs})
        if not _Client.script:
            raise AssertionError(f"unexpected fetch of {url}: the script is empty")
        item = _Client.script.pop(0)
        return item if isinstance(item, _Streamed) else item(url)


class URL:
    """httpx.URL: enough of it to join a Location header against the current request."""

    def __init__(self, raw):
        self.raw = str(raw)

    def join(self, location):
        # Absolute, protocol-relative and path-relative Locations — the three a hostile
        # server can actually send, and the reason the redirect test needs a real join.
        raw = str(location)
        scheme, _, rest = self.raw.partition("://")
        origin = f"{scheme}://{rest.split('/', 1)[0]}"
        if "://" in raw:
            return URL(raw)
        if raw.startswith("//"):
            return URL(f"{scheme}:{raw}")
        if raw.startswith("/"):
            return URL(origin + raw)
        return URL(f"{origin}/{raw.lstrip('/')}")

    def __str__(self):
        return self.raw


class MarkItDown:
    """Records what it was built with so the tightened budgets are assertable."""

    instances = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        MarkItDown.instances.append(self)
        self.converted = []

    def convert_stream(self, stream, *, stream_info=None, **kwargs):
        body = stream.read()
        self.converted.append((len(body), stream_info))
        return types.SimpleNamespace(markdown="# Heading\n\nbody text " + ("x" * 400))


class StreamInfo:
    def __init__(self, **kwargs):
        for key, value in kwargs.items():
            setattr(self, key, value)


class ArchiveLimits:
    def __init__(self, **kwargs):
        self.kwargs = kwargs


class PdfLimits:
    def __init__(self, **kwargs):
        self.kwargs = kwargs


def _install_stubs():
    """Just enough mcp / httpx / markitdown for server.py to import and run offline."""

    class FastMCP:
        def __init__(self, *args, **kwargs):
            self.name = args[0] if args else None
            self.kwargs = kwargs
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

    _module(
        "httpx",
        AsyncClient=_Client,
        URL=URL,
        Timeout=lambda *a, **k: None,
        HTTPError=type("HTTPError", (Exception,), {}),
    )

    _module(
        "markitdown",
        MarkItDown=MarkItDown,
        StreamInfo=StreamInfo,
        ArchiveLimits=ArchiveLimits,
        PdfLimits=PdfLimits,
    )


def _load_server():
    _install_stubs()
    if MODULE in sys.modules:
        return sys.modules[MODULE]
    spec = importlib.util.spec_from_file_location(MODULE, SERVER)
    module = importlib.util.module_from_spec(spec)
    sys.modules[MODULE] = module
    spec.loader.exec_module(module)
    return module


server = _load_server()
PUBLIC = "93.184.216.34"


def resolver(*answers):
    """A fake socket.getaddrinfo returning the given addresses."""

    def _resolve(host, port):
        return [(2, 1, 6, "", (answer, port)) for answer in answers]

    return _resolve


def fake_resolver(host, port):
    """Answers like DNS does, without asking it.

    An IP literal resolves to itself (getaddrinfo really does), every other name gets one
    public address. That keeps the real ip_is_public gate inside resolve_public under test
    instead of stubbing it away, which is the point of the redirect assertions below.
    """
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return [(2, 1, 6, "", (PUBLIC, port))]
    return [(2, 1, 6, "", (host, port))]


class NoNetwork(unittest.TestCase):
    """Shared isolation: no DNS, no sockets, no cached converter between tests."""

    def setUp(self):
        _Client.script = []
        _Client.calls = []
        _Client.clients = []
        MarkItDown.instances = []
        self._real_resolver = server._RESOLVER
        server._RESOLVER = fake_resolver
        # get_converter() memoises on the module, so an unreset cache would make the budget
        # assertions depend on test order.
        server._converter = None

    def tearDown(self):
        server._RESOLVER = self._real_resolver

    def fetch(self, url, script):
        _Client.script = list(script)
        return asyncio.run(server.fetch_document(url))

    def refusal(self, fn, *args, **kwargs):
        """Run fn, require a Refusal, return its code."""
        with self.assertRaises(server.Refusal) as ctx:
            fn(*args, **kwargs)
        return ctx.exception


class ClassifyUrl(unittest.TestCase):
    def codes(self, url):
        try:
            server.classify_url(url)
            return None
        except server.Refusal as exc:
            return exc.code

    def test_public_https_shape(self):
        self.assertEqual(
            server.classify_url("https://docs.example.com/a/report.pdf"),
            ("https", "docs.example.com", 443, "/a/report.pdf"),
        )

    def test_default_ports(self):
        self.assertEqual(server.classify_url("http://example.com/x")[2], 80)
        self.assertEqual(server.classify_url("https://example.com/x")[2], 443)
        # An explicit port equal to the scheme default is the same request, not a refusal.
        self.assertEqual(server.classify_url("https://example.com:443/x")[2], 443)

    def test_non_http_schemes_are_refused_by_code(self):
        # These three are exactly what upstream's convert_uri() accepts and we must not.
        self.assertEqual(self.codes("file:///etc/passwd"), "unsupported_scheme")
        self.assertEqual(self.codes("data:text/plain,secret"), "unsupported_scheme")
        self.assertEqual(self.codes("ftp://example.com/y"), "unsupported_scheme")
        self.assertEqual(self.codes("/etc/passwd"), "unsupported_scheme")
        self.assertEqual(self.codes(""), "invalid_url")

    def test_off_port_is_refused(self):
        self.assertEqual(self.codes("https://example.com:8443/x"), "unsupported_port")
        self.assertEqual(self.codes("http://example.com:8087/mcp"), "unsupported_port")

    def test_userinfo_is_refused(self):
        self.assertEqual(self.codes("https://user:pass@example.com/x"), "credentials_in_url")

    def test_no_hostname(self):
        self.assertEqual(self.codes("https://"), "invalid_url")

    def test_internal_names_refused_before_dns(self):
        # cluster DNS would answer these with a pod IP; the name check is the cheap layer.
        self.assertEqual(self.codes("http://localhost:80/mcp"), "blocked_host")
        self.assertEqual(
            self.codes("http://litellm.litellm.svc.cluster.local:80/x"), "blocked_host"
        )
        self.assertEqual(
            self.codes("http://markitdown-mcp.kagent.svc.cluster.local/x"), "blocked_host"
        )
        self.assertEqual(self.codes("http://metadata.google.internal/x"), "blocked_host")

    def test_case_and_trailing_dot_normalised(self):
        self.assertEqual(server.classify_url("HTTPS://Example.COM./x")[1], "example.com")


class IpIsPublic(unittest.TestCase):
    def test_public(self):
        for addr in ("93.184.216.34", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"):
            self.assertTrue(server.ip_is_public(addr), addr)

    def test_every_internal_form_we_could_be_pointed_at(self):
        for addr in (
            "127.0.0.1",
            "10.96.0.1",  # kind Service network
            "10.244.0.5",  # kind pod network
            "172.17.0.2",  # docker bridge
            "192.168.1.1",
            "169.254.169.254",  # cloud metadata
            "100.64.0.1",  # CGNAT, and the kind node network
            "0.0.0.0",
            "::1",
            "fc00::1",
            "fe80::1",
            "224.0.0.1",
            "not-an-ip",
        ):
            self.assertFalse(server.ip_is_public(addr), addr)

    def test_ipv4_mapped_v6_judged_as_v4(self):
        # ::ffff:127.0.0.1 is loopback wearing an IPv6 face.
        self.assertFalse(server.ip_is_public("::ffff:127.0.0.1"))
        self.assertTrue(server.ip_is_public("::ffff:93.184.216.34"))


class ResolvePublic(unittest.TestCase):
    def test_public_answer_passes(self):
        self.assertEqual(list(server.resolve_public("example.com", 443, resolver(PUBLIC))), [PUBLIC])

    def test_private_answer_blocked(self):
        for addr in ("127.0.0.1", "10.0.0.5", "169.254.169.254"):
            with self.assertRaises(server.Refusal) as ctx:
                server.resolve_public("evil.example", 80, resolver(addr))
            self.assertEqual(ctx.exception.code, "blocked_host", addr)

    def test_multi_answer_blocked_if_any_is_private(self):
        # A public face and an internal face in one answer set is the classic setup.
        with self.assertRaises(server.Refusal) as ctx:
            server.resolve_public("evil.example", 80, resolver(PUBLIC, "10.96.0.1"))
        self.assertEqual(ctx.exception.code, "blocked_host")

    def test_dns_failure_is_its_own_code(self):
        def boom(host, port):
            raise OSError("Name or service not known")

        with self.assertRaises(server.Refusal) as ctx:
            server.resolve_public("nope.invalid", 443, boom)
        self.assertEqual(ctx.exception.code, "dns_failure")

    def test_empty_answer_set(self):
        with self.assertRaises(server.Refusal) as ctx:
            server.resolve_public("example.com", 443, resolver())
        self.assertEqual(ctx.exception.code, "dns_failure")

    def test_ip_literal_cannot_slip_through(self):
        # getaddrinfo returns a literal to itself, so without the is_public gate on the
        # ANSWER this would be a pass for 169.254.169.254 written as a URL host.
        with self.assertRaises(server.Refusal) as ctx:
            server.resolve_public("169.254.169.254", 80, resolver("169.254.169.254"))
        self.assertEqual(ctx.exception.code, "blocked_host")

    def test_blocked_message_does_not_encourage_a_retry(self):
        with self.assertRaises(server.Refusal) as ctx:
            server.resolve_public("evil.example", 80, resolver("10.0.0.5"))
        self.assertIn("literal IP", str(ctx.exception))


class BasenamesAndExtensions(unittest.TestCase):
    def test_safe_basename_never_returns_a_path(self):
        self.assertEqual(server.safe_basename("report.pdf"), "report.pdf")
        self.assertEqual(server.safe_basename("/etc/passwd"), "passwd")
        self.assertEqual(server.safe_basename("../../etc/passwd"), "passwd")
        self.assertEqual(server.safe_basename("a\\b\\c.docx"), "c.docx")
        self.assertIsNone(server.safe_basename(""))
        self.assertIsNone(server.safe_basename(None))

    def test_safe_basename_refuses_traversal_as_the_whole_name(self):
        for bad in ("..", ".", "x/../", "a" * 256, "line\nbreak.pdf"):
            with self.assertRaises(server.Refusal, msg=bad):
                server.safe_basename(bad)

    def test_extension_of(self):
        self.assertEqual(server.extension_of("Report.PDF"), "pdf")
        self.assertEqual(server.extension_of("/files/x.docx?sig=1"), "docx")
        self.assertIsNone(server.extension_of("report"))
        self.assertIsNone(server.extension_of("/v1/files/"))
        self.assertIsNone(server.extension_of("x.averylongtail"))
        self.assertIsNone(server.extension_of("x.no_digits_1!"))
        self.assertIsNone(server.extension_of(None))

    def test_disposition_filename(self):
        self.assertEqual(
            server.disposition_filename('attachment; filename="annual report.pdf"'),
            "annual report.pdf",
        )
        # RFC 2231 encoded traversal: percent-decoded, then reduced to a bare basename.
        self.assertEqual(
            server.disposition_filename("attachment; filename*=UTF-8''%2F..%2Fsecret.xlsx"),
            "secret.xlsx",
        )
        # Junk from a hostile server is a hint we drop, not an error we raise.
        self.assertIsNone(server.disposition_filename(None))
        self.assertIsNone(server.disposition_filename("inline"))
        self.assertIsNone(server.disposition_filename("attachment; filename=\"..\""))

    def test_truncate(self):
        self.assertEqual(server.truncate("short", 100), "short")
        out = server.truncate("y" * 300, 100)
        self.assertTrue(out.startswith("y" * 100))
        self.assertIn("[truncated: 100 of 300 characters returned]", out)


class ConversionBudgets(NoNetwork):
    def test_limits_are_tightened_and_plugins_off(self):
        server.get_converter()
        kwargs = MarkItDown.instances[-1].kwargs
        self.assertFalse(kwargs["enable_plugins"])
        self.assertTrue(kwargs["enable_builtins"])
        archive = kwargs["archive_limits"].kwargs
        self.assertLessEqual(archive["max_total_bytes"], 50 * 1024 * 1024)
        self.assertLess(archive["max_entries"], 10_000)
        pdf = kwargs["pdf_limits"].kwargs
        self.assertLessEqual(pdf["max_input_bytes"], 20 * 1024 * 1024)
        self.assertLess(pdf["max_output_chars"], 10_000_000)

    def test_convert_bytes_does_not_pass_a_url_or_local_path(self):
        # The bypass that matters: StreamInfo.url makes the youtube/wikipedia converters
        # fetch for themselves, around every check in this file.
        server.convert_bytes(b"data", "pdf", "application/pdf", "doc.pdf")
        info = MarkItDown.instances[-1].converted[0][1]
        self.assertIsNone(getattr(info, "url", None))
        self.assertIsNone(getattr(info, "local_path", None))
        self.assertEqual(info.extension, "pdf")

    def test_error_code_mapping(self):
        for name, code in (
            ("UnsupportedFormatException", "unsupported_format"),
            ("MissingDependencyException", "unsupported_format"),
            ("ResourceLimitExceeded", "resource_limit"),
            ("ArchiveLimitExceeded", "resource_limit"),
            ("FileConversionException", "conversion_failed"),
            ("WhateverElse", "conversion_failed"),
        ):
            exc = type(name, (Exception,), {})("boom")
            self.assertEqual(server._classify_conversion_error(exc), code, name)


class FetchPath(NoNetwork):
    def test_public_fetch_returns_bytes_and_mimetype(self):
        body, mimetype, name = self.fetch(
            "https://example.com/report.pdf",
            [_Streamed(headers={"content-type": "application/pdf", "content-length": "14"})],
        )
        self.assertEqual(mimetype, "application/pdf")
        self.assertIsNone(name)
        self.assertTrue(body.startswith(b"%PDF"))
        self.assertEqual(len(_Client.calls), 1)

    def test_redirect_is_revalidated_at_every_hop(self):
        # THE regression test. A guard that only checks the first URL lets this through:
        # public host, 302, metadata endpoint. hop 2 must never be fetched at all.
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch(
                "https://ok.example/doc.pdf",
                [
                    _Streamed(status_code=302, headers={"location": "http://169.254.169.254/latest/meta-data/"}),
                    _Streamed(chunks=[b"SHOULD NEVER BE READ"]),
                ],
            )
        # blocked_host, not unsupported_port: 169.254.169.254:80 is a *legal shape* pointed
        # at the cluster's metadata endpoint, so the address gate is what has to stop it.
        self.assertEqual(ctx.exception.code, "blocked_host")
        self.assertEqual(len(_Client.calls), 1, "the redirected target was fetched anyway")

    def test_relative_redirect_stays_public(self):
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch(
                "https://ok.example/a/doc.pdf",
                [_Streamed(status_code=302, headers={"location": "//127.0.0.1/b"})],
            )
        self.assertEqual(ctx.exception.code, "blocked_host")

    def test_too_many_redirects(self):
        loop = _Streamed(status_code=302, headers={"location": "https://ok.example/again"})
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch("https://ok.example/x", [loop] * (server.MAX_REDIRECTS + 1))
        self.assertEqual(ctx.exception.code, "too_many_redirects")

    def test_content_length_claim_is_a_cheap_reject(self):
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch(
                "https://ok.example/big.zip",
                [_Streamed(headers={"content-length": str(server.MAX_DOWNLOAD_BYTES + 1)})],
            )
        self.assertEqual(ctx.exception.code, "response_too_large")

    def test_a_lied_content_length_still_hits_the_byte_cap(self):
        # Content-Length says nothing; the read loop is the cap that holds.
        big = b"z" * (64 * 1024)
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch(
                "https://ok.example/big.zip",
                [_Streamed(headers={"content-length": "10"}, chunks=[big] * (server.MAX_DOWNLOAD_BYTES // len(big) + 2))],
            )
        self.assertEqual(ctx.exception.code, "response_too_large")

    def test_error_status(self):
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch("https://ok.example/x.pdf?sig=SECRET", [_Streamed(status_code=403)])
        self.assertEqual(ctx.exception.code, "http_status")
        # The message goes to the agent transcript and from there into logs, so the
        # signature has to be gone from the text, not just from the log line.
        self.assertNotIn("SECRET", str(ctx.exception))
        self.assertIn("https://ok.example/x.pdf", str(ctx.exception))

    def test_blocked_host_never_reaches_the_client(self):
        with self.assertRaises(server.Refusal) as ctx:
            self.fetch("http://169.254.169.254/latest/meta-data/", [])
        self.assertEqual(ctx.exception.code, "blocked_host")
        self.assertEqual(_Client.calls, [])

    def test_the_client_is_built_with_redirect_following_off(self):
        # Not pedantry: follow_redirects=True is a one-character change that silently
        # re-enables the exact attack the hop loop exists to stop, because httpx would then
        # resolve and connect to the redirect target without ever re-entering classify_url.
        with self.assertRaises(server.Refusal):  # the 404 below, not a validation failure
            self.fetch("https://ok.example/x.pdf", [_Streamed(status_code=404)])
        self.assertIs(_Client.clients[-1]["follow_redirects"], False)
        self.assertEqual(len(_Client.clients), 1, "a second client per call would leak sockets")


class ToolEndToEnd(NoNetwork):
    def serve(self, *responses):
        """Queue the HTTP answers the tool's fetch will consume."""
        _Client.script = list(responses) or [_Streamed(headers={"content-type": "application/pdf"})]

    def test_happy_path_is_truncated_not_erroring(self):
        self.serve()
        out = asyncio.run(
            server.convert_to_markdown(url="https://example.com/report.pdf", max_chars=50)
        )
        self.assertIn("# Heading", out)
        self.assertIn("[truncated: 50 of", out)

    def test_file_scheme_refuses_before_any_socket(self):
        with self.assertRaises(server.Refusal) as ctx:
            asyncio.run(server.convert_to_markdown(url="file:///etc/passwd"))
        self.assertEqual(ctx.exception.code, "unsupported_scheme")
        self.assertEqual(_Client.calls, [])

    def test_max_chars_validated_before_the_fetch(self):
        for bad in (0, -5, True, "200"):
            with self.assertRaises(server.Refusal) as ctx:
                asyncio.run(server.convert_to_markdown(url="https://example.com/a.pdf", max_chars=bad))
            self.assertEqual(ctx.exception.code, "invalid_max_chars", bad)
            # A call that cannot succeed must not have cost a fetch on the way to failing.
            self.assertEqual(_Client.calls, [], bad)

    def test_max_chars_above_the_ceiling_is_clamped_not_refused(self):
        self.serve()
        out = asyncio.run(
            server.convert_to_markdown(url="https://example.com/a.pdf", max_chars=10_000_000)
        )
        self.assertLessEqual(len(out), server.HARD_MAX_OUTPUT_CHARS + 60)
        self.assertNotIn("truncated", out)

    def test_empty_conversion_output_is_reported_not_returned_silently(self):
        self.serve()
        real = server.convert_bytes

        def empty(*args, **kwargs):
            return "   "

        server.convert_bytes = empty
        try:
            with self.assertRaises(server.Refusal) as ctx:
                asyncio.run(server.convert_to_markdown(url="https://example.com/scan.pdf"))
            self.assertEqual(ctx.exception.code, "conversion_failed")
        finally:
            server.convert_bytes = real

    def test_no_convert_uri_tool_exists(self):
        # The pack-free contract: the ONLY way into this server is the validated tool.
        self.assertEqual(list(server.mcp.tools), ["convert_to_markdown"])


class Surface(unittest.TestCase):
    def test_instructions_state_the_public_url_rule(self):
        self.assertIn("public", server.INSTRUCTIONS.lower())
        self.assertIn("file:", server.INSTRUCTIONS)

    def test_loggable_drops_the_query(self):
        # A signed SAS/presigned URL must not reach stdout, or the log becomes a cred store.
        self.assertEqual(
            server.loggable("https://x.blob.core/a.pdf?sig=SECRET&sv=2024"),
            "https://x.blob.core/a.pdf",
        )
        self.assertEqual(server.loggable("https://x/a.pdf#page=3"), "https://x/a.pdf")
        self.assertEqual(server.loggable(""), "")
        self.assertEqual(server.loggable(None), "")

    def test_refusal_constructor_prefixes_the_code(self):
        # FastMCP surfaces str(exc) as the tool's error text, so the code has to be in it.
        self.assertEqual(str(server.Refusal("blocked_host", "x")), "markitdown-mcp: blocked_host: x")

    def test_listen_port_matches_the_manifest_and_the_cr(self):
        self.assertEqual(server.PORT, 8089)


if __name__ == "__main__":
    unittest.main()
