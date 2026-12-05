# src-invitation

## Overview

Community of 53 nodes

- **Size**: 53 nodes
- **Cohesion**: 0.3445
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| createApp | Function | /Users/niravshah/git/symphony/services/email/src/app.js | 12-88 |
| envelope | Function | /Users/niravshah/git/symphony/services/email/src/app.test.js | 10-17 |
| invitation | Function | /Users/niravshah/git/symphony/services/email/src/app.test.js | 19-31 |
| billingAlert | Function | /Users/niravshah/git/symphony/services/email/src/app.test.js | 33-45 |
| testConfig | Function | /Users/niravshah/git/symphony/services/email/src/app.test.js | 47-53 |
| start | Function | /Users/niravshah/git/symphony/services/email/src/app.test.js | 55-72 |
| post | Function | /Users/niravshah/git/symphony/services/email/src/app.test.js | 74-80 |
| test:push authentication runs before delivery@L95 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 95-106 |
| test:delivers a valid invitation once and acknowledges a duplicate@L108 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 108-120 |
| test:does not acknowledge a concurrent redelivery while SMTP is unresolved@L122 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 122-138 |
| test:dispatches the allow-listed billing alert contract@L140 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 140-152 |
| test:acknowledges without releasing after SMTP succeeds but completion persistence fails@L154 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 154-169 |
| test:SMTP failure returns 500 and releases the key for a Pub/Sub retry@L171 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 171-191 |
| test:unsupported or malformed messages are acknowledged without sending@L193 | Test | /Users/niravshah/git/symphony/services/email/src/app.test.js | 193-205 |
| booleanEnv | Function | /Users/niravshah/git/symphony/services/email/src/config.js | 3-9 |
| loadConfig | Function | /Users/niravshah/git/symphony/services/email/src/config.js | 11-31 |
| configErrors | Function | /Users/niravshah/git/symphony/services/email/src/config.js | 33-49 |
| test:accepts a complete fixed SMTP configuration@L7 | Test | /Users/niravshah/git/symphony/services/email/src/config.test.js | 7-17 |
| test:rejects partial SMTP auth, header controls, and mutable URL fragments@L19 | Test | /Users/niravshah/git/symphony/services/email/src/config.test.js | 19-27 |
| createIdempotencyStore | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 110-118 |
| start | Function | /Users/niravshah/git/symphony/services/email/src/index.js | 8-22 |
| createTransport | Function | /Users/niravshah/git/symphony/services/email/src/mailer.js | 7-25 |
| createMailer | Function | /Users/niravshah/git/symphony/services/email/src/mailer.js | 27-70 |
| ready | Function | /Users/niravshah/git/symphony/services/email/src/mailer.js | 30-34 |
| send | Function | /Users/niravshah/git/symphony/services/email/src/mailer.js | 36-54 |
| sendInvitation | Function | /Users/niravshah/git/symphony/services/email/src/mailer.js | 57-59 |
| sendBillingAlert | Function | /Users/niravshah/git/symphony/services/email/src/mailer.js | 61-63 |
| config | Function | /Users/niravshah/git/symphony/services/email/src/mailer.test.js | 9-19 |
| job | Function | /Users/niravshah/git/symphony/services/email/src/mailer.test.js | 21-28 |
| test:uses the injected SMTP transport with fixed template fields only@L30 | Test | /Users/niravshah/git/symphony/services/email/src/mailer.test.js | 30-48 |
| test:readiness is false and sending fails closed when required config is absent@L50 | Test | /Users/niravshah/git/symphony/services/email/src/mailer.test.js | 50-56 |
| test:billing alerts use the same fixed SMTP envelope and server-rendered body@L58 | Test | /Users/niravshah/git/symphony/services/email/src/mailer.test.js | 58-76 |
| InvalidEmailJob | Class | /Users/niravshah/git/symphony/services/email/src/templates.js | 3-9 |
| constructor | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 4-8 |
| boundedText | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 11-17 |
| boundedBody | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 19-25 |
| mailbox | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 27-31 |
| idempotencyKey | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 33-37 |
| parseInvitationJob | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 39-62 |
| parseBillingAlertJob | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 64-82 |
| parseEmailJob | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 84-89 |
| escapeHtml | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 91-98 |
| invitationUrl | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 100-108 |
| renderInvitation | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 110-134 |
| renderBillingAlert | Function | /Users/niravshah/git/symphony/services/email/src/templates.js | 136-150 |
| message | Function | /Users/niravshah/git/symphony/services/email/src/templates.test.js | 15-29 |
| test:parses only the invitation contract and normalizes the recipient@L31 | Test | /Users/niravshah/git/symphony/services/email/src/templates.test.js | 31-38 |
| test:uses the Pub/Sub message id when a caller idempotency key is absent@L40 | Test | /Users/niravshah/git/symphony/services/email/src/templates.test.js | 40-44 |
| test:rejects arbitrary templates, invalid mailboxes, controls, and unsafe keys@L46 | Test | /Users/niravshah/git/symphony/services/email/src/templates.test.js | 46-55 |
| test:renders a fixed invitation template and escapes values and token URL@L57 | Test | /Users/niravshah/git/symphony/services/email/src/templates.test.js | 57-65 |

*... and 3 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (48 edge(s))
- `String` (17 edge(s))
- `trim` (14 edge(s))
- `push` (14 edge(s))
- `status` (9 edge(s))
- `json` (8 edge(s))
- `test` (8 edge(s))
- `match` (8 edge(s))
- `close` (7 edge(s))
- `freeze` (7 edge(s))
- `includes` (6 edge(s))
- `stringify` (5 edge(s))
- `isArray` (5 edge(s))
- `throws` (5 edge(s))
- `end` (4 edge(s))

### Incoming

- `equal` (48 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/templates.js` (20 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/app.test.js` (13 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/mailer.js` (8 edge(s))
- `match` (8 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/templates.test.js` (8 edge(s))
- `close` (7 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/config.js` (6 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/mailer.test.js` (5 edge(s))
- `throws` (5 edge(s))
- `push` (4 edge(s))
- `includes` (3 edge(s))
- `stringify` (3 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/index.js` (3 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/app.js` (2 edge(s))
