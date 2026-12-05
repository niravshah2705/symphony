"""A2UI v1.0 payload builders for the a2ui-tools MCP server.

Stdlib-only on purpose: the shapes are the contract (mirrored from
fleet-local/apps/spa/src/assistant-ui/a2ui/hitlSurface.ts, which is the
canonical v1.0 builder this repo's renderer already accepts), and
payloads.test.js exercises them with `python3` alone — no `mcp` SDK needed.

Run `python3 payloads.py --fixture choices|confirm` to print the canonical
fixture payloads the node test asserts against.
"""

from __future__ import annotations

import json
import sys
import uuid
from typing import Any

BASIC_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"

# Event names are the bridge contract: A2uiHitl hands the card handler
# (action.name, resolved action.context); the tool-surface handler maps these
# back into the agent turn.
EVENT_CHOICE_SUBMIT = "choice_submit"
EVENT_CHOICE_CANCEL = "choice_cancel"
EVENT_CONFIRM_SUBMIT = "confirm_submit"


def _text(id_: str, value: str, **props: Any) -> dict:
    return {"id": id_, "component": "Text", "text": value, **props}


def _button(
    id_: str,
    label_id: str,
    event_name: str,
    context: dict | None = None,
    variant: str | None = None,
) -> dict:
    return {
        "id": id_,
        "component": "Button",
        "child": label_id,
        **({"variant": variant} if variant else {}),
        # v1.0 wraps the payload in `event`; context is a {key: value} object
        # whose values may be plain literals or {"@path": ...} client-side
        # resolutions against the surface data model.
        "action": {"event": {"name": event_name, "context": context or {}}},
    }


def _create_surface(
    surface_id: str, components: list[dict], data_model: dict
) -> dict:
    return {
        "version": "1.0",
        "createSurface": {
            "surfaceId": surface_id,
            "catalogId": BASIC_CATALOG_ID,
            "components": components,
            "dataModel": data_model,
        },
    }


def build_choice_messages(
    prompt: str,
    options: list[dict],
    allow_multiple: bool = False,
    surface_id: str | None = None,
) -> list[dict]:
    """One labelled ChoicePicker (chips) writing its selection to /choice,
    plus Submit/Cancel buttons — the v1.0 shape of buildAskUserMessages,
    single-question edition."""
    surface_id = surface_id or f"choice-{uuid.uuid4().hex[:8]}"
    picker: dict = {
        "id": "choice_picker",
        "component": "ChoicePicker",
        "options": [
            # v1.0 ChoicePicker options carry exactly {label, value}.
            {
                "label": opt["label"]
                + (f" — {opt['description']}" if opt.get("description") else ""),
                "value": opt["id"],
            }
            for opt in options
        ],
        "value": {"@path": "/choice"},
        "variant": "multipleSelection" if allow_multiple else "mutuallyExclusive",
        "displayStyle": "chips",
    }
    components = [
        _text("prompt_text", prompt),
        picker,
        {
            "id": "root",
            "component": "Column",
            "children": ["prompt_text", "choice_picker", "actions_row"],
        },
        {
            "id": "actions_row",
            "component": "Row",
            "children": ["submit_btn", "cancel_btn"],
        },
        _text("submit_label", "Send choice"),
        _button(
            "submit_btn",
            "submit_label",
            EVENT_CHOICE_SUBMIT,
            {"choice": {"@path": "/choice"}},
            "primary",
        ),
        _text("cancel_label", "Cancel"),
        _button("cancel_btn", "cancel_label", EVENT_CHOICE_CANCEL),
    ]
    return [_create_surface(surface_id, components, {"choice": []})]


def build_confirmation_messages(
    title: str,
    details: dict[str, str],
    confirm_label: str = "Approve",
    cancel_label: str = "Reject",
    severity: str = "info",
    surface_id: str | None = None,
) -> list[dict]:
    """A Card with title, one Text row per detail key, and Approve/Reject
    buttons both firing confirm_submit with an explicit decision literal."""
    surface_id = surface_id or f"confirm-{uuid.uuid4().hex[:8]}"
    components = [
        _text("title_text", title),
        _text("severity_text", f"Severity: {severity}", variant="caption"),
    ]
    detail_ids: list[str] = ["title_text", "severity_text"]
    for index, (key, value) in enumerate(details.items()):
        row_id = f"detail_{index}"
        detail_ids.append(row_id)
        components.append(_text(row_id, f"{key}: {value}"))

    components.extend(
        [
            {
                "id": "actions_row",
                "component": "Row",
                "children": ["confirm_btn", "cancel_btn"],
            },
            _text("confirm_label", confirm_label),
            _button(
                "confirm_btn",
                "confirm_label",
                EVENT_CONFIRM_SUBMIT,
                {"decision": "approved", "severity": severity},
                "primary",
            ),
            _text("cancel_label_text", cancel_label),
            _button(
                "cancel_btn",
                "cancel_label_text",
                EVENT_CONFIRM_SUBMIT,
                {"decision": "rejected", "severity": severity},
            ),
            {
                "id": "card_col",
                "component": "Column",
                "children": [*detail_ids, "actions_row"],
            },
            {"id": "root", "component": "Card", "child": "card_col"},
        ]
    )
    return [_create_surface(surface_id, components, {})]


_FIXTURES = {
    "choices": lambda: build_choice_messages(
        "Which environment should I deploy to?",
        [
            {"id": "staging", "label": "Staging"},
            {"id": "prod", "label": "Production", "description": "requires sign-off"},
        ],
        allow_multiple=False,
        surface_id="choice-fixture",
    ),
    "confirm": lambda: build_confirmation_messages(
        "Apply database migration?",
        {"Target": "orders-db", "Destructive": "yes"},
        severity="warning",
        surface_id="confirm-fixture",
    ),
}


def _main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[1] == "--fixture" and argv[2] in _FIXTURES:
        print(json.dumps(_FIXTURES[argv[2]](), indent=2))
        return 0
    print(f"usage: {argv[0]} --fixture [{'|'.join(_FIXTURES)}]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
