"""markitdown-mcp: document → Markdown, behind a hardened streamable-HTTP MCP server.

One platform-wide Deployment/Service in ns kagent (see markitdown-mcp.yaml), one
RemoteMCPServer CR per org pointing at it (packages/shared/src/index.ts MARKITDOWN_MCP, gated
by pluginOn and rendered in tenant-values.ts), bound on
opt-in. streamable-HTTP is the only MCP transport kagent, codex and claude all speak
(charts/kagent-tenant/values.yaml:138-147), and unlike a plugin bundle's mcp.json — which
binds only on the kagent engine — a RemoteMCPServer reaches every harness.

Serves on 0.0.0.0:8089 at /mcp (FastMCP's default endpoint path).

WHY THIS FILE EXISTS INSTEAD OF `pip install markitdown-mcp`. Upstream's MCP package
(0.0.1a9, still alpha) exposes one tool, `convert_uri(uri)`, and its body is
`MarkItDown().convert_uri(uri).markdown` — i.e. it hands the URI to markitdown, which
fetches it with a `requests` session that follows redirects and validates nothing. So any
public host answering `302 Location: http://169.254.169.254/latest/meta-data/` — or
`http://litellm.litellm.svc.cluster.local:4000/` — is fetched happily from a pod that has
no authentication at all. It also documents `file:` and `data:` support, which on a shared
pod is a filesystem read of everything the container image contains. This server inverts
that: WE own the fetch, every hop is validated, and MarkItDown only ever sees an
in-memory buffer of bytes we already chose to accept. That is the whole reason the
parameter is `url` and not `uri`.

Two consequences of owning the fetch, both deliberate:
  * `StreamInfo.url` is NEVER set. `_youtube_converter.py` keys on that hostname and
    fetches for itself, which would route around every check below. Omitting it means no
    converter inside markitdown opens a socket, so the egress audit stays "one host, the
    one the caller named". Not installing youtube-transcription is the second,
    independent layer for the same reason.
  * `local_path` is never set either: this pod reads no disk, so it cannot be pointed at
    one.

WHY THERE IS NO supergateway AND NO SUBPROCESS ANYWHERE. fleet-local/deploy/webfetch/Dockerfile:7-17
records the lesson: supergateway leaked a /bin/sh + mcp-server-fetch child pair per
stateless streamable-HTTP POST — 9,640 zombies in 15 days on one shared pod, which pinned
the kind VM and turned the stack into 502s. Here PID 1 IS the server and every conversion
runs in-process on a worker thread; nothing is spawned, not even for readability. Do not
"helpfully" wrap this in a shim.
"""

import asyncio
import io
import ipaddress
import logging
import os
import re
import socket
import threading
import time
from email.message import Message
from typing import Any, Callable, Optional, Sequence
from urllib.parse import urlsplit

import httpx
from mcp.server.fastmcp import FastMCP

log = logging.getLogger("markitdown-mcp")

# ---------------------------------------------------------------- configuration

# Every knob is an env var with a sane default so t38 can tighten the pod without a
# rebuild, but none of them reopens the SSRF surface: MAX_DOWNLOAD_BYTES only shrinks
# what the NetworkPolicy already caps at public 80/443.
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8089"))
# 20 MiB == MAX_ATTACHMENT_BYTES in packages/shared-core/src/attachments/types.js, so one
# number governs both document paths in the product rather than drifting by accident.
MAX_DOWNLOAD_BYTES = int(os.environ.get("MAX_DOWNLOAD_BYTES", str(20 * 1024 * 1024)))
DEFAULT_MAX_OUTPUT_CHARS = int(os.environ.get("DEFAULT_MAX_OUTPUT_CHARS", "200000"))
HARD_MAX_OUTPUT_CHARS = int(os.environ.get("HARD_MAX_OUTPUT_CHARS", "500000"))
DOWNLOAD_TIMEOUT_S = float(os.environ.get("DOWNLOAD_TIMEOUT_S", "30"))
# A 300-page PDF is seconds-to-minutes of pdfminer, not milliseconds. The RemoteMCPServer
# CR's timeout (120s, packages/shared/src/index.ts MARKITDOWN_MCP) is what the caller actually
# experiences; this is the in-process ceiling underneath it.
CONVERT_TIMEOUT_S = float(os.environ.get("CONVERT_TIMEOUT_S", "90"))
MAX_REDIRECTS = int(os.environ.get("MAX_REDIRECTS", "3"))
# Two: one conversion can be genuinely long while a caller waits, but the pod's 1 Gi limit
# must not be reachable by three concurrent pdfminer runs.
MAX_CONCURRENT = int(os.environ.get("MAX_CONCURRENT", "2"))

ALLOWED_PORTS = {80, 443}
# Refused by NAME before DNS, not only by address: cluster DNS resolves *.svc.cluster.local
# to a pod IP, and a resolver-based check alone would still work — but the name match is
# free, testable without a network, and it fails loudly instead of relying on the answer.
BLOCKED_NAME_SUFFIXES = (".svc.cluster.local", ".cluster.local", ".local")
BLOCKED_NAMES = {"localhost", "metadata.google.internal"}

# The only fetch scheme we offer, and the only ports the NetworkPolicy allows.
_FETCH_SCHEMES = ("http", "https")

# One line per call. The query string is never logged: the URLs that arrive here are
# frequently signed (SAS / presigned / ?sig=) and a log line must not become a credential
# store. The body and the produced markdown are never logged either.
_LOG_KEEP = re.compile(r"^[^?#]*")


class Refusal(Exception):
    """A validation failure with a machine-readable code.

    FastMCP turns a raised exception into a tool result with isError=true and this
    message as its text, which is version-proof across the mcp 1.x line (2.x renamed the
    exception module, so we do not import its error types at all). The code is the
    contract: an agent that reads `blocked_host` stops, one that reads
    `response_too_large` asks for a smaller document.
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"markitdown-mcp: {code}: {message}")
        self.code = code
        self.message = message


# ------------------------------------------------------- pure validators (unit-tested)


def loggable(url: str) -> str:
    """Everything up to the first `?` or `#` — host+path, never the query.

    Used for refusal messages as well as log lines, because a tool error's text lands in
    the agent transcript and, from there, in traces and logs that outlive the call.
    """
    return _LOG_KEEP.match(url or "").group(0)


def ip_is_public(addr: str) -> bool:
    """True only for addresses that are unambiguously on the public internet.

    Every other flag is checked by hand as well as via is_global, because is_global's
    answer for e.g. 100.64.0.0/10 (carrier-grade NAT, and the kind node network) is the
    one place a future Python change could silently widen the surface.
    """
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    if ip.version == 6:
        # IPv4-mapped (::ffff:127.0.0.1) must be judged as the v4 address it carries.
        mapped = ip.ipv4_mapped
        if mapped is not None:
            ip = mapped
    return bool(
        ip.is_global
        and not (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
        )
    )


def classify_url(raw: str) -> tuple[str, str, int, str]:
    """Validate scheme/shape/port and return (scheme, host, port, path_with_query).

    Raises Refusal with one of: unsupported_scheme, invalid_url, credentials_in_url,
    unsupported_port.
    """
    if not raw or not isinstance(raw, str):
        raise Refusal("invalid_url", "url must be a non-empty string")
    try:
        parts = urlsplit(raw.strip())
    except ValueError as exc:  # unbalanced brackets and friends
        raise Refusal("invalid_url", f"url could not be parsed: {exc}") from exc

    scheme = (parts.scheme or "").lower()
    if scheme not in _FETCH_SCHEMES:
        # Name the alternatives we refuse, so the caller does not retry a path.
        raise Refusal(
            "unsupported_scheme",
            f"scheme {scheme or '(none)'} is not allowed; pass a public http(s) URL. "
            "file: and data: are refused by design, and no workspace path is resolvable "
            "from this pod.",
        )
    if parts.username or parts.password:
        raise Refusal(
            "credentials_in_url",
            "userinfo in a URL is refused; the credential would be forwarded on redirects.",
        )
    host = parts.hostname
    if not host:
        raise Refusal("invalid_url", "url has no hostname")
    host = host.strip(".").lower()
    try:
        host.encode("idna")
    except UnicodeError:
        pass  # already-ASCII or already-encoded forms are handled by the resolver
    if host in BLOCKED_NAMES or host.endswith(BLOCKED_NAME_SUFFIXES):
        raise Refusal("blocked_host", f"{host} is an internal name and is refused")
    try:
        port = parts.port
    except ValueError as exc:
        raise Refusal("invalid_url", f"bad port in url: {exc}") from exc
    if port is None:
        port = 443 if scheme == "https" else 80
    if port not in ALLOWED_PORTS:
        raise Refusal(
            "unsupported_port",
            f"port {port} is refused; only 80 and 443 are reachable from this pod's "
            "egress NetworkPolicy anyway.",
        )
    return scheme, host, port, parts.path or "/"


# Module-level rather than a default argument: `resolver=socket.getaddrinfo` would bind the
# function at import time, so a test could not replace it without mutating the stdlib
# socket module for the whole process.
_RESOLVER = socket.getaddrinfo


def resolve_public(host: str, port: int, resolver: Optional[Callable] = None) -> Sequence[str]:
    """Resolve and require every answer to be a public address.

    The resolver is injectable so blocked_host is unit-testable with no network.
    Raises dns_failure or blocked_host.
    """
    lookup = resolver or _RESOLVER
    try:
        answers = sorted({entry[4][0] for entry in lookup(host, port)})
    except OSError as exc:
        raise Refusal("dns_failure", f"{host} did not resolve: {exc}") from exc
    if not answers:
        raise Refusal("dns_failure", f"{host} resolved to no address")
    # An IP literal arriving here is judged directly: urlsplit already gave us the host,
    # and getaddrinfo happily returns it back to us, which would otherwise be a pass.
    unsafe = [a for a in answers if not ip_is_public(a)]
    if unsafe:
        raise Refusal(
            "blocked_host",
            f"{host} resolves to a non-public address ({unsafe[0]}); private, loopback, "
            "link-local and cluster destinations are refused. Do not retry this target "
            "with the literal IP — that is the guard working.",
        )
    return answers


def safe_basename(name: Optional[str]) -> Optional[str]:
    """Reduce a caller-supplied filename to a bare extension-bearing basename.

    It only ever feeds a format hint, but a `../../etc/passwd` or an absolute path must
    not travel into StreamInfo.filename (markitdown documents that field as coming from
    a local path or a Content-Disposition header, so a defensive read of it downstream is
    a reasonable thing for someone to add later).
    """
    if not name or not isinstance(name, str):
        return None
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1].strip()
    if not leaf or leaf in (".", "..") or ".." in leaf or len(leaf) > 255:
        raise Refusal("invalid_url", f"filename {name!r} is not a bare file name")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in leaf):
        raise Refusal("invalid_url", "filename contains control characters")
    return leaf


def extension_of(name: Optional[str]) -> Optional[str]:
    """`.pdf` from a basename, a URL path, or either with a query tail; None when there is
    nothing to learn.

    The query/fragment strip matters because this runs on caller-supplied filenames too:
    `report.pdf?retry=1` names a real format, and `x.averylongtail` / `x.no_digits_1!` do not.
    """
    if not name:
        return None
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1].split("?", 1)[0].split("#", 1)[0]
    if "." not in leaf:
        return None
    ext = leaf.rsplit(".", 1)[-1].lower()
    # A directory-looking path segment ("/v1/files/") and absurd tails are not extensions.
    if not ext or len(ext) > 8 or not re.fullmatch(r"[a-z0-9]+", ext):
        return None
    return ext


def disposition_filename(value: Optional[str]) -> Optional[str]:
    """Bare filename from a Content-Disposition header, or None.

    The value is written by the REMOTE server, not the caller, so it goes through the same
    safe_basename discipline as the `filename` argument. This is what makes a signed blob
    URL convertible when the host names the file in its response
    (`…/abcdef?sig=…` carries no extension of its own).
    """
    if not value:
        return None
    header = Message()
    header["content-disposition"] = value
    try:
        raw = header.get_filename()
        # A hostile header value is a hint we can simply ignore; refusing the whole call
        # over it would let a server that names its download ".." break conversion.
        return safe_basename(raw) if raw else None
    except Exception:
        return None


def truncate(text: str, max_chars: int) -> str:
    """Cut at max_chars and say so. Truncation is a SUCCESS, never an error: an agent that
    gets an exception here has no way to learn that asking for a section would work."""
    if len(text) <= max_chars:
        return text
    return text[:max_chars] + f"\n\n[truncated: {max_chars} of {len(text)} characters returned]"


# ------------------------------------------------------------- conversion machinery

# MarkItDown builds one magika.Magika() model and one requests.Session in __init__
# (_markitdown.py:183), so a single instance is shared and its convert call is serialised.
# The lock below is load-bearing, not hygiene.
_converter_lock = threading.Lock()
_converter: Any = None


def get_converter() -> Any:
    """Build (once, lazily) the MarkItDown instance this pod converts with.

    Lazy on purpose: importing this module must not cost seconds of magika model loading,
    because readiness is the listening socket and a slow bind reads as a crash loop.
    """
    global _converter
    if _converter is not None:
        return _converter
    with _converter_lock:
        if _converter is None:
            from markitdown import ArchiveLimits, MarkItDown, PdfLimits

            _converter = MarkItDown(
                enable_builtins=True,
                # Explicit, not defaulted: upstream's check_plugins_enabled() reads
                # MARKITDOWN_ENABLE_PLUGINS, and one forgotten env var in a pod spec would
                # turn this service into an entry-point loader for attacker-named packages.
                enable_plugins=False,
                # Upstream defaults are 32/128 MiB and 10 000 entries (_archive.py:29-35)
                # and 128 MiB in / 10 M chars out (_pdf_limits.py:29-32) — all far past a
                # 1 Gi pod. zip is a CORE converter, so ArchiveLimits matters regardless
                # of which extras are installed.
                archive_limits=ArchiveLimits(
                    max_member_bytes=20 * 1024 * 1024,
                    max_total_bytes=50 * 1024 * 1024,
                    max_entries=2000,
                    max_depth=8,
                    max_compression_ratio=50.0,
                ),
                pdf_limits=PdfLimits(
                    max_input_bytes=20 * 1024 * 1024,
                    max_chars_per_page=50_000,
                    max_total_chars=1_000_000,
                    max_output_chars=1_000_000,
                ),
            )
    return _converter


def convert_bytes(body: bytes, extension: Optional[str], mimetype: Optional[str], filename: Optional[str]) -> str:
    """Run one conversion over already-validated bytes. Blocking; called via to_thread."""
    from markitdown import StreamInfo

    result = get_converter().convert_stream(
        io.BytesIO(body),
        # extension/mimetype/filename only. `url` and `local_path` are deliberately
        # absent — see the module docstring.
        stream_info=StreamInfo(extension=extension, mimetype=mimetype, filename=filename),
    )
    return getattr(result, "markdown", None) or ""


async def fetch_document(url: str) -> tuple[bytes, Optional[str], Optional[str]]:
    """Fetch with every hop validated, returning (body, mimetype, header_filename).

    follow_redirects is OFF because httpx would re-resolve on its own and never come back
    through classify_url/resolve_public; the loop below revalidates each Location instead.
    """
    timeout = httpx.Timeout(DOWNLOAD_TIMEOUT_S, connect=10.0)
    current = url
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        for _ in range(MAX_REDIRECTS + 1):
            scheme, host, port, _ = classify_url(current)
            resolve_public(host, port)
            try:
                async with client.stream("GET", current, headers={"Accept": "*/*"}) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        location = resp.headers.get("location")
                        if not location:
                            raise Refusal("http_status", f"{resp.status_code} with no Location header")
                        current = str(httpx.URL(current).join(location))
                        continue
                    if resp.status_code >= 400:
                        raise Refusal(
                            "http_status",
                            f"{loggable(current)} answered {resp.status_code}; the document "
                            "is not reachable",
                        )
                    declared = resp.headers.get("content-length")
                    if declared and declared.isdigit() and int(declared) > MAX_DOWNLOAD_BYTES:
                        raise Refusal(
                            "response_too_large",
                            f"Content-Length {declared} exceeds the {MAX_DOWNLOAD_BYTES} byte cap",
                        )
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in resp.aiter_bytes(65536):
                        total += len(chunk)
                        # Content-Length is a claim. This loop is the cap that holds.
                        if total > MAX_DOWNLOAD_BYTES:
                            raise Refusal(
                                "response_too_large",
                                f"body passed {MAX_DOWNLOAD_BYTES} bytes mid-stream; "
                                "ask for a smaller document",
                            )
                        chunks.append(chunk)
                    return (
                        b"".join(chunks),
                        resp.headers.get("content-type"),
                        disposition_filename(resp.headers.get("content-disposition")),
                    )
            except httpx.HTTPError as exc:
                raise Refusal(
                    "fetch_failed", f"{loggable(current)}: {type(exc).__name__}: {exc}"
                ) from exc
    raise Refusal(
        "too_many_redirects",
        f"more than {MAX_REDIRECTS} redirects (last seen {loggable(current)}); refusing to "
        "chase them further",
    )


# ------------------------------------------------------------------------ MCP server

INSTRUCTIONS = (
    "Convert a public document to Markdown. Pass an http(s) URL of a document the caller "
    "owns or may fetch. This server refuses file: and data: URIs, any workspace path (it "
    "runs outside the agent sandbox and cannot see your files), and any host that is "
    "private, loopback, link-local or in-cluster — a blocked_host error means the SSRF "
    "guard worked, so never retry the same target with a literal IP. Responses are capped "
    "at 20 MiB in and ~200k characters out; oversized output comes back truncated with a "
    "marker rather than as an error, which is your cue to ask about a section."
)

try:
    mcp = FastMCP("markitdown-mcp", instructions=INSTRUCTIONS, host=HOST, port=PORT, stateless_http=True)
except TypeError:  # older 1.x FastMCP has no instructions kwarg
    mcp = FastMCP("markitdown-mcp", host=HOST, port=PORT, stateless_http=True)

_limiter: Optional[asyncio.Semaphore] = None
_limiter_loop: Optional[object] = None


def get_limiter() -> asyncio.Semaphore:
    """The concurrency gate, built on the loop that will use it.

    An asyncio.Semaphore binds to its event loop on first acquire, so a module-level
    instance is a latent "attached to a different loop" failure for anything that runs the
    server more than once. In the pod there is exactly one loop (mcp.run), so this returns
    the same semaphore every call; the identity check is for tests and reloads.
    """
    global _limiter, _limiter_loop
    loop = asyncio.get_running_loop()
    if _limiter is None or _limiter_loop is not loop:
        _limiter = asyncio.Semaphore(MAX_CONCURRENT)
        _limiter_loop = loop
    return _limiter


@mcp.tool()
async def convert_to_markdown(
    url: str,
    filename: Optional[str] = None,
    max_chars: Optional[int] = None,
) -> str:
    """Convert a document at a PUBLIC http(s) URL to Markdown.

    Args:
        url: The document's public http(s) URL. file:, data:, and any private, loopback,
            link-local or *.svc.cluster.local host are refused — this pod can only reach
            the public internet, and no path from the agent's workspace exists here.
        filename: Optional bare file name, used ONLY as a format hint when the URL has no
            usable extension (a signed blob URL like /abc123?sig=… has none). Not a path.
        max_chars: Optional output cap. Must be a positive integer. Defaults to 200000,
            ceiling 500000. Truncation is reported with a trailing marker, not an error.

    In range: pdf, docx, pptx, xlsx, xls, msg, and the core html/htm, txt/md, csv, json,
    xml, zip, epub, image metadata. Out of range by install: audio/video transcription,
    YouTube URLs, and the Azure Document Intelligence / Content Understanding converters
    (not installed — documents never leave the cluster).

    Refusal codes a caller can act on: unsupported_scheme, invalid_url,
    credentials_in_url, unsupported_port, blocked_host, dns_failure, too_many_redirects,
    http_status, response_too_large, fetch_failed, unsupported_format, resource_limit,
    convert_timeout, conversion_failed, invalid_max_chars.
    """
    started = time.monotonic()
    # Argument checks come before the fetch: a call that cannot possibly succeed must not
    # spend 30s of network and a remote host's bandwidth first.
    limit = DEFAULT_MAX_OUTPUT_CHARS
    if max_chars is not None:
        if not isinstance(max_chars, int) or isinstance(max_chars, bool) or max_chars <= 0:
            raise Refusal(
                "invalid_max_chars",
                f"max_chars must be a positive integer, got {max_chars!r}; omit it for the "
                f"default {DEFAULT_MAX_OUTPUT_CHARS}",
            )
        limit = min(max_chars, HARD_MAX_OUTPUT_CHARS)
    hint_name = safe_basename(filename)
    body, content_type, header_name = await fetch_document(url)
    mimetype = (content_type or "").split(";", 1)[0].strip().lower() or None
    # Caller-supplied name wins, then the server's Content-Disposition, then the URL path:
    # the first is what the agent actually means by the file.
    name_for_hint = hint_name or header_name
    extension = extension_of(name_for_hint) or extension_of(urlsplit(url).path)

    try:
        async with get_limiter():
            markdown = await asyncio.wait_for(
                asyncio.to_thread(convert_bytes, body, extension, mimetype, name_for_hint),
                timeout=CONVERT_TIMEOUT_S,
            )
    except asyncio.TimeoutError as exc:
        # Honest about what does NOT happen here: wait_for cannot kill a thread, so the
        # worker keeps running and holds its limiter slot until it returns. That costs
        # throughput, never correctness; the caller-visible ceiling is the CR timeout.
        raise Refusal(
            "convert_timeout",
            f"conversion exceeded {CONVERT_TIMEOUT_S:.0f}s; try a smaller file or a "
            "format-specific extractor",
        ) from exc
    except Refusal:
        raise
    except Exception as exc:  # markitdown's exception family differs across patch versions
        raise Refusal(_classify_conversion_error(exc), f"{type(exc).__name__}: {exc}") from exc

    out = truncate(markdown or "", limit)
    log.info(
        "convert host=%s path=%s bytes=%d chars=%d ms=%d",
        urlsplit(url).hostname,
        urlsplit(url).path,
        len(body),
        len(out),
        int((time.monotonic() - started) * 1000),
    )
    if not out.strip():
        raise Refusal(
            "conversion_failed",
            "the document produced no text; it is probably a scanned image with no OCR "
            "layer in this install",
        )
    return out


def _classify_conversion_error(exc: Exception) -> str:
    """Map markitdown's exceptions onto our codes without importing its error module.

    Importing mcp/markitdown exception paths is version-fragile (2.x moved several), so
    the mapping runs on class names, which have been stable across the 0.1.x line.
    """
    name = type(exc).__name__
    if name in ("UnsupportedFormatException",):
        return "unsupported_format"
    if name in ("ResourceLimitExceeded", "ArchiveLimitExceeded"):
        return "resource_limit"
    if name in ("MissingDependencyException",):
        # An extra we deliberately did not install (audio, youtube, azure).
        return "unsupported_format"
    if name in ("FileConversionException", "FailedConversionAttempt"):
        return "conversion_failed"
    return "conversion_failed"


if __name__ == "__main__":
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
    mcp.run(transport="streamable-http")
