# helm-ping

## Overview

Community of 31 nodes

- **Size**: 31 nodes
- **Cohesion**: 0.4253
- **Dominant Language**: bash

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| log | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 123-123 |
| info | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 124-124 |
| ok | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 125-125 |
| warn | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 126-126 |
| err | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 127-127 |
| die | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 128-128 |
| step | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 129-129 |
| read_lines_array | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 157-163 |
| run | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 165-171 |
| helm_values_flags | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 173-177 |
| helm_image_flags | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 179-188 |
| wait_for_local_port | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 190-197 |
| start_port_forward | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 199-204 |
| wait_statefulset | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 206-213 |
| check_prereqs | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 216-242 |
| check_required_secrets | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 244-258 |
| setup_cluster_dev | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 261-280 |
| provision_namespace_secrets | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 283-319 |
| build_load_image_dev | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 325-336 |
| deploy_infra | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 339-383 |
| ping_postgres | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 386-386 |
| ping_clickhouse | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 387-387 |
| ping_redis | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 388-388 |
| ping_kafka | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 389-389 |
| ping_databases | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 391-399 |
| run_migrations | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 402-420 |
| deploy_services | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 423-458 |
| deploy_ingress | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 461-480 |
| integration_tests_dev | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 483-500 |
| frontend_dev | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 503-531 |
| external_health_check_prod | Function | /Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh | 534-552 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `return` (23 edge(s))
- `kubectl` (16 edge(s))
- `echo` (12 edge(s))
- `true` (10 edge(s))
- `kind` (5 edge(s))
- `kill` (5 edge(s))
- `docker` (3 edge(s))
- `command` (3 edge(s))
- `exit` (3 edge(s))
- `grep` (3 edge(s))
- `curl` (3 edge(s))
- `sleep` (2 edge(s))
- `cd` (2 edge(s))
- `pwd` (2 edge(s))
- `printf` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/flexprice/infrastructure/helm/provision.sh` (44 edge(s))
