"""a2ui-tools: streamable-HTTP MCP server emitting A2UI v1.0 surfaces.

Shared across all harnesses as a cluster-wide RemoteMCPServer (codex and
claude cannot read a plugin's mcp.json; only the kagent engine can). The
tool-result text is what the LLM sees; the full A2UI message list rides in
result._meta.a2ui so the AG-UI bridge can feed it straight into the SPA's
existing A2uiHitl MessageProcessor with no LLM re-formatting.

The same list ALSO comes back as a blog-canonical embedded resource
(content[] item with mimeType application/a2ui+json, per
developers.googleblog.com/a2ui-and-mcp-apps/): harness bridges that forward
only result content[] to the client (qodercli's mcp_call drops result._meta)
still carry the surface, and an A2UI-capable host routes any
application/a2ui+json part to its native renderer.

Serves on 0.0.0.0:8000, endpoint /mcp (FastMCP default path).
"""

import json
from typing import Literal, NotRequired, TypedDict

from mcp.server.fastmcp import FastMCP
from mcp.types import (
    CallToolResult,
    EmbeddedResource,
    TextContent,
    TextResourceContents,
)

from payloads import BASIC_CATALOG_ID, build_choice_messages, build_confirmation_messages

# Result-level `_meta` needs a recent SDK; below this the _meta kwarg is
# dropped or rejected and the surfaces silently stop reaching the client.
mcp = FastMCP("a2ui-tools", host="0.0.0.0", port=8000, stateless_http=True)


class Choice(TypedDict):
    id: str
    label: str
    description: NotRequired[str | None]


def _a2ui_result(summary: str, messages: list[dict]) -> CallToolResult:
    surface_id = next(
        (m["createSurface"]["surfaceId"] for m in messages if "createSurface" in m),
        "dynamic-ui",
    )
    return CallToolResult(
        content=[
            TextContent(type="text", text=summary),
            EmbeddedResource(
                type="resource",
                resource=TextResourceContents(
                    uri=f"a2ui://dynamic-ui/{surface_id}",
                    mimeType="application/a2ui+json",
                    text=json.dumps(messages),
                ),
            ),
        ],
        _meta={
            "a2ui": {
                "version": "1.0",
                "catalogId": BASIC_CATALOG_ID,
                "messages": messages,
            }
        },
    )


@mcp.tool()
def render_choices(
    prompt: str,
    options: list[Choice],
    allow_multiple: bool = False,
) -> CallToolResult:
    """Render an interactive choice picker in the user's UI instead of a
    numbered markdown list. Each option needs `id` and `label` (optional
    `description` is appended to the label). Stop and wait for the user's
    selection after calling — the client sends a `choice_submit` action."""
    surface = build_choice_messages(prompt, [dict(o) for o in options], allow_multiple)
    return _a2ui_result(
        f"Rendered {len(options)} choices to the user. Wait for their selection.",
        surface,
    )


@mcp.tool()
def render_confirmation(
    title: str,
    details: dict[str, str],
    confirm_label: str = "Approve",
    cancel_label: str = "Reject",
    severity: Literal["info", "warning", "danger"] = "info",
) -> CallToolResult:
    """Render a structured review card with Approve/Reject action buttons
    before a destructive or stateful step. `details` is an ordered key/value
    summary of what will happen. Stop and wait for the user's decision after
    calling — the client sends a `confirm_submit` action with the decision."""
    surface = build_confirmation_messages(
        title, details, confirm_label, cancel_label, severity
    )
    return _a2ui_result("Rendered confirmation card. Wait for the user's decision.", surface)


if __name__ == "__main__":
    mcp.run(transport="streamable-http")
