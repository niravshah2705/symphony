# litellm-event-async

## Overview

Community of 9 nodes

- **Size**: 9 nodes
- **Cohesion**: 0.1571
- **Dominant Language**: python

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| _entity | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 47-54 |
| _to_event | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 57-89 |
| _post_batch | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 92-115 |
| FlexpriceLogger | Class | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 118-154 |
| __init__ | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 119-124 |
| _enqueue | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 126-142 |
| async_log_success_event | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 144-145 |
| async_log_failure_event | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 147-148 |
| flush | Function | /Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py | 150-154 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `get` (16 edge(s))
- `str` (12 edge(s))
- `monotonic` (3 edge(s))
- `RuntimeError` (2 edge(s))
- `set` (2 edge(s))
- `CustomLogger` (1 edge(s))
- `ValueError` (1 edge(s))
- `Lock` (1 edge(s))
- `append` (1 edge(s))
- `len` (1 edge(s))
- `get_running_loop` (1 edge(s))
- `run_in_executor` (1 edge(s))
- `split` (1 edge(s))
- `isinstance` (1 edge(s))
- `encode` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/flexprice/docs/litellm/flexprice_callback.py` (5 edge(s))
