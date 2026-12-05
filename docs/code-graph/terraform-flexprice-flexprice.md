# terraform-flexprice-flexprice

## Overview

Community of 79 nodes

- **Size**: 79 nodes
- **Cohesion**: 0.7228
- **Dominant Language**: hcl

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| local.db_init_image | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 31-31 |
| local.temporal_image | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 33-33 |
| local.db_init_script | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 36-54 |
| local.db_init_hash | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 61-61 |
| resource.kubectl_manifest.flexprice_db_init | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 64-146 |
| resource.kubectl_manifest.flexprice_temporal_service | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 157-185 |
| resource.kubectl_manifest.flexprice_temporal | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf | 187-307 |
| local.flexprice_front_enabled | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 28-28 |
| resource.google_compute_address.flexprice_ip | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 31-39 |
| resource.kubectl_manifest.flexprice_issuer | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 41-85 |
| resource.kubectl_manifest.flexprice_certificate | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 87-108 |
| resource.kubectl_manifest.flexprice_envoy_proxy | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 110-154 |
| resource.kubectl_manifest.flexprice_gateway | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 156-197 |
| resource.kubectl_manifest.flexprice_http_redirect | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 199-228 |
| resource.kubectl_manifest.flexprice_api_route | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf | 230-268 |
| resource.helm_release.flexprice_app | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_app.tf | 20-68 |
| local.flexprice_infra_registry | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf | 35-35 |
| local.flexprice_migration_registry | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf | 41-41 |
| local.flexprice_stores_elsewhere | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf | 56-78 |
| local.flexprice_image_ref | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf | 80-89 |
| local.flexprice_placement | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf | 98-106 |
| resource.helm_release.flexprice_infra | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf | 109-191 |
| resource.helm_release.flexprice_migration | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_migration.tf | 35-109 |
| data.google_project.flexprice | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/iam.tf | 18-20 |
| resource.google_artifact_registry_repository_iam_member.flexprice_app_node_reader | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/iam.tf | 29-37 |
| provider.google | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 1-4 |
| data.google_client_config.default | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 6-6 |
| data.google_container_cluster.substrate | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 11-16 |
| local.cluster_host | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 23-23 |
| local.cluster_ca | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 24-24 |
| local.cluster_token | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 25-25 |
| local.common_labels | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 27-31 |
| local.gcp_labels | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 37-41 |
| provider.kubernetes | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 44-48 |
| provider.helm | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 50-56 |
| provider.kubectl | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf | 58-63 |
| resource.kubernetes_namespace_v1.flexprice | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/namespaces.tf | 10-46 |
| resource.google_container_node_pool.flexprice | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/node_pool.tf | 14-82 |
| local.flexprice_base_url | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 11-11 |
| output.flexprice_namespace | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 14-17 |
| output.flexprice_api_service | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 19-22 |
| output.flexprice_ingress_ip | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 24-27 |
| output.flexprice_base_url | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 29-32 |
| output.flexprice_dns_hint | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 38-45 |
| output.flexprice_releases | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 47-77 |
| output.flexprice_secret_ids | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 79-82 |
| output.flexprice_node_pool | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf | 84-87 |
| resource.google_artifact_registry_repository.flexprice_app | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/registry.tf | 30-49 |
| resource.google_artifact_registry_repository.flexprice_chart | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/registry.tf | 51-62 |
| resource.google_project_service.flexprice_apis | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/registry.tf | 67-78 |

*... and 29 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Incoming

- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/variables.tf` (26 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/main.tf` (11 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/outputs.tf` (9 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/front.tf` (8 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/extras.tf` (7 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_infra.tf` (6 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/registry.tf` (3 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/secrets.tf` (3 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/iam.tf` (2 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_app.tf` (1 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/helm_migration.tf` (1 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/namespaces.tf` (1 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform-flexprice/node_pool.tf` (1 edge(s))
