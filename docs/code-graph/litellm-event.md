# litellm-event

## Overview

Community of 17 nodes

- **Size**: 17 nodes
- **Cohesion**: 0.1721
- **Dominant Language**: python

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| headers_dict | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_identity.py | 27-34 |
| parse_baggage | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_identity.py | 37-52 |
| identity_from_headers | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_identity.py | 55-62 |
| identity_from_slp | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_identity.py | 65-87 |
| _stamp | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_metadata.py | 31-67 |
| FleetMetadataHook | Class | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_metadata.py | 70-75 |
| async_log_success_event | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_metadata.py | 71-72 |
| async_log_failure_event | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_metadata.py | 74-75 |
| _entity | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 55-62 |
| _to_event | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 65-99 |
| _post_batch | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 102-125 |
| FlexpriceLogger | Class | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 128-164 |
| __init__ | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 129-134 |
| _enqueue | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 136-152 |
| async_log_success_event | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 154-155 |
| async_log_failure_event | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 157-158 |
| flush | Function | /Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py | 160-164 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `get` (34 edge(s))
- `str` (11 edge(s))
- `isinstance` (7 edge(s))
- `split` (3 edge(s))
- `strip` (3 edge(s))
- `monotonic` (3 edge(s))
- `update` (2 edge(s))
- `CustomLogger` (2 edge(s))
- `RuntimeError` (2 edge(s))
- `set` (2 edge(s))
- `items` (1 edge(s))
- `lower` (1 edge(s))
- `partition` (1 edge(s))
- `unquote` (1 edge(s))
- `ValueError` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/flexprice_callback.py` (5 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_identity.py` (4 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/deploy/litellm/fleet_metadata.py` (3 edge(s))
