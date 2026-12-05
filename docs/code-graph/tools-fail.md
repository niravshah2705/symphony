# tools-fail

## Overview

Community of 3 nodes

- **Size**: 3 nodes
- **Cohesion**: 0.4211
- **Dominant Language**: c

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| fail | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/tools/network-sandbox.c | 18-21 |
| deny_syscall_if_available | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/tools/network-sandbox.c | 23-31 |
| main | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/tools/network-sandbox.c | 33-85 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `seccomp_rule_add` (3 edge(s))
- `SCMP_ACT_ERRNO` (3 edge(s))
- `SCMP_SYS` (2 edge(s))
- `SCMP_A0` (2 edge(s))
- `seccomp_syscall_resolve_name` (1 edge(s))
- `perror` (1 edge(s))
- `_exit` (1 edge(s))
- `fputs` (1 edge(s))
- `prctl` (1 edge(s))
- `seccomp_init` (1 edge(s))
- `seccomp_load` (1 edge(s))
- `seccomp_release` (1 edge(s))
- `execvp` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/network-sandbox.c` (3 edge(s))
