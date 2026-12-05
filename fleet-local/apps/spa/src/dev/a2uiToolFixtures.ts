// The exact JSON fleet-local/deploy/a2ui-tools/payloads.py emits for its two
// fixtures (regenerate with: python3 payloads.py --fixture choices|confirm).
// This file is the render-parity check: the Python builders claim the same
// A2UI v1.0 vocabulary the TypeScript processors consume, and only a browser
// mounting them side by side proves it. Dev preview only.
import type { A2uiWireMessage } from '../assistant-ui/a2ui/hitlSurface';

export const CHOICES_FIXTURE: A2uiWireMessage[] =
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "choice-fixture",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "components": [
        {
          "id": "prompt_text",
          "component": "Text",
          "text": "Which environment should I deploy to?"
        },
        {
          "id": "choice_picker",
          "component": "ChoicePicker",
          "options": [
            {
              "label": "Staging",
              "value": "staging"
            },
            {
              "label": "Production \u2014 requires sign-off",
              "value": "prod"
            }
          ],
          "value": {
            "@path": "/choice"
          },
          "variant": "mutuallyExclusive",
          "displayStyle": "chips"
        },
        {
          "id": "root",
          "component": "Column",
          "children": [
            "prompt_text",
            "choice_picker",
            "actions_row"
          ]
        },
        {
          "id": "actions_row",
          "component": "Row",
          "children": [
            "submit_btn",
            "cancel_btn"
          ]
        },
        {
          "id": "submit_label",
          "component": "Text",
          "text": "Send choice"
        },
        {
          "id": "submit_btn",
          "component": "Button",
          "child": "submit_label",
          "variant": "primary",
          "action": {
            "event": {
              "name": "choice_submit",
              "context": {
                "choice": {
                  "@path": "/choice"
                }
              }
            }
          }
        },
        {
          "id": "cancel_label",
          "component": "Text",
          "text": "Cancel"
        },
        {
          "id": "cancel_btn",
          "component": "Button",
          "child": "cancel_label",
          "action": {
            "event": {
              "name": "choice_cancel",
              "context": {}
            }
          }
        }
      ],
      "dataModel": {
        "choice": []
      }
    }
  }
];

export const CONFIRM_FIXTURE: A2uiWireMessage[] =
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "confirm-fixture",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "components": [
        {
          "id": "title_text",
          "component": "Text",
          "text": "Apply database migration?"
        },
        {
          "id": "severity_text",
          "component": "Text",
          "text": "Severity: warning",
          "variant": "caption"
        },
        {
          "id": "detail_0",
          "component": "Text",
          "text": "Target: orders-db"
        },
        {
          "id": "detail_1",
          "component": "Text",
          "text": "Destructive: yes"
        },
        {
          "id": "actions_row",
          "component": "Row",
          "children": [
            "confirm_btn",
            "cancel_btn"
          ]
        },
        {
          "id": "confirm_label",
          "component": "Text",
          "text": "Approve"
        },
        {
          "id": "confirm_btn",
          "component": "Button",
          "child": "confirm_label",
          "variant": "primary",
          "action": {
            "event": {
              "name": "confirm_submit",
              "context": {
                "decision": "approved",
                "severity": "warning"
              }
            }
          }
        },
        {
          "id": "cancel_label_text",
          "component": "Text",
          "text": "Reject"
        },
        {
          "id": "cancel_btn",
          "component": "Button",
          "child": "cancel_label_text",
          "action": {
            "event": {
              "name": "confirm_submit",
              "context": {
                "decision": "rejected",
                "severity": "warning"
              }
            }
          }
        },
        {
          "id": "card_col",
          "component": "Column",
          "children": [
            "title_text",
            "severity_text",
            "detail_0",
            "detail_1",
            "actions_row"
          ]
        },
        {
          "id": "root",
          "component": "Card",
          "child": "card_col"
        }
      ],
      "dataModel": {}
    }
  }
];
