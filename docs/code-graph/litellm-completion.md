# litellm-completion

## Overview

Community of 7 nodes

- **Size**: 7 nodes
- **Cohesion**: 0.2115
- **Dominant Language**: python

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| chunk | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 16-26 |
| H | Class | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 29-87 |
| do_POST | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 32-42 |
| json_completion | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 44-59 |
| stream_completion | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 61-84 |
| event | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 74-76 |
| log_message | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py | 86-87 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py::H.send_header` (5 edge(s))
- `get` (4 edge(s))
- `int` (3 edge(s))
- `dumps` (3 edge(s))
- `write` (3 edge(s))
- `encode` (2 edge(s))
- `flush` (2 edge(s))
- `uuid4` (2 edge(s))
- `time` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py::H.send_response` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py::H.end_headers` (2 edge(s))
- `BaseHTTPRequestHandler` (1 edge(s))
- `loads` (1 edge(s))
- `read` (1 edge(s))
- `lower` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/llm-mock-server.py` (2 edge(s))
