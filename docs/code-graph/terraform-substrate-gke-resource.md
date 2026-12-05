# terraform-substrate-gke-resource

## Overview

Community of 161 nodes

- **Size**: 161 nodes
- **Cohesion**: 0.6530
- **Dominant Language**: hcl

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| local.agentgateway_enabled | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 50-50 |
| local.agentgateway_front | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 52-52 |
| local.agentgateway_labels | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 56-56 |
| local.agentgateway_models | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 64-64 |
| local.agentgateway_model_expression | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 68-68 |
| local.agentgateway_key_entries | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 74-80 |
| local.agentgateway_service_spec | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 93-98 |
| local.agentgateway_service_config | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 100-113 |
| local.agentgateway_llm_listener | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 118-128 |
| local.agentgateway_tls_policy | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 130-132 |
| local.agentgateway_backend_manifest | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 134-178 |
| resource.kubernetes_namespace_v1.agentgateway_system | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 185-197 |
| resource.helm_release.agentgateway_crds | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 201-210 |
| resource.helm_release.agentgateway | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 212-240 |
| resource.google_compute_address.agentgateway_ip | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 246-254 |
| resource.kubectl_manifest.agentgateway_parameters | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 256-290 |
| resource.kubectl_manifest.agentgateway_certificate | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 292-314 |
| resource.kubectl_manifest.agentgateway_gateway | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 316-359 |
| resource.kubernetes_config_map_v1.agentgateway_virtual_keys | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 365-380 |
| resource.kubectl_manifest.agentgateway_litellm_backend | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 386-394 |
| resource.kubectl_manifest.agentgateway_llm_route | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 396-426 |
| resource.kubectl_manifest.agentgateway_policy | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf | 439-482 |
| resource.google_container_cluster.primary | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/gke.tf | 7-97 |
| local.system_node_selector | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/gke.tf | 112-114 |
| resource.google_container_node_pool.primary_nodes | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/gke.tf | 117-172 |
| resource.google_container_node_pool.system_nodes | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/gke.tf | 178-238 |
| resource.helm_release.envoy_gateway | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/helm_components.tf | 13-41 |
| resource.kubectl_manifest.gateway_class | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/helm_components.tf | 43-54 |
| resource.helm_release.cert_manager | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/helm_components.tf | 60-92 |
| resource.kubectl_manifest.letsencrypt_staging | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/helm_components.tf | 103-123 |
| resource.kubectl_manifest.letsencrypt_prod | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/helm_components.tf | 125-145 |
| local.kagent_publisher_user | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/kagent_rbac.tf | 37-37 |
| local.kagent_declared_spaces | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/kagent_rbac.tf | 47-49 |
| local.kagent_grant_spaces | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/kagent_rbac.tf | 50-53 |
| resource.kubectl_manifest.kagent_publisher_role | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/kagent_rbac.tf | 56-78 |
| resource.kubectl_manifest.kagent_publisher_role_binding | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/kagent_rbac.tf | 85-108 |
| provider.google | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 1-4 |
| data.google_client_config.default | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 6-6 |
| local.cluster_host | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 12-12 |
| local.cluster_ca | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 13-13 |
| local.cluster_token | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 14-14 |
| provider.kubernetes | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 17-21 |
| provider.helm | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 23-29 |
| provider.kubectl | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf | 31-36 |
| resource.kubernetes_namespace_v1.cert_manager | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/namespaces.tf | 5-11 |
| resource.kubernetes_namespace_v1.envoy_gateway_system | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/namespaces.tf | 13-19 |
| local.tenants | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/namespaces.tf | 30-30 |
| resource.kubernetes_namespace_v1.tenants | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/namespaces.tf | 33-57 |
| resource.kubernetes_namespace_v1.substrate_credentials | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/namespaces.tf | 68-81 |
| resource.google_project_service.required_apis | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/network.tf | 5-18 |

*... and 111 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Incoming

- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/variables.tf` (54 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/substrate.tf` (25 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/agentgateway.tf` (22 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/outputs.tf` (21 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/main.tf` (8 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/tenant_config.tf` (7 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/helm_components.tf` (5 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/kagent_rbac.tf` (5 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/namespaces.tf` (5 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/network.tf` (5 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-substrate-gke/gke.tf` (4 edge(s))
