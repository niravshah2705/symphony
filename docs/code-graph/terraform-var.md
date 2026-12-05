# terraform-var

## Overview

Community of 521 nodes

- **Size**: 521 nodes
- **Cohesion**: 0.7188
- **Dominant Language**: hcl

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| local.required_apis | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/apis.tf | 8-26 |
| resource.google_project_service.services | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/apis.tf | 29-35 |
| local.observability_apis | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/apis.tf | 41-44 |
| resource.google_project_service.observability_apis | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/apis.tf | 47-53 |
| resource.google_artifact_registry_repository.docker | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/artifact_registry.tf | 5-36 |
| local.billing_jobs | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 11-52 |
| local.billing_job_cashfree_secrets | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 54-57 |
| resource.google_cloud_run_v2_job.billing | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 65-161 |
| resource.google_cloud_run_v2_service_iam_member.billing_invokes_org | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 164-170 |
| resource.google_cloud_run_v2_service_iam_member.billing_invokes_settings | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 173-179 |
| resource.google_secret_manager_secret_iam_member.billing_internal_token | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 181-187 |
| resource.google_service_account.billing_scheduler | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 192-196 |
| resource.google_cloud_run_v2_job_iam_member.billing_scheduler_runs_job | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 198-206 |
| resource.google_cloud_scheduler_job.billing_job | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf | 213-243 |
| resource.google_service_account.billing | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 6-10 |
| resource.google_project_iam_member.billing_datastore | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 12-16 |
| resource.google_secret_manager_secret.cashfree_app_id | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 18-28 |
| resource.google_secret_manager_secret.cashfree_secret_key | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 30-40 |
| resource.google_secret_manager_secret_iam_member.billing_cashfree_app_id_accessor | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 42-47 |
| resource.google_secret_manager_secret_iam_member.billing_cashfree_secret_key_accessor | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 49-54 |
| resource.google_secret_manager_secret.flexprice | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 61-73 |
| resource.google_secret_manager_secret_iam_member.billing_flexprice_accessor | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 75-82 |
| local.billing_flexprice_env | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 85-95 |
| local.billing_flexprice_secrets | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 111-114 |
| resource.google_cloud_run_v2_service.billing | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 117-229 |
| resource.google_cloud_run_v2_service_iam_member.gateway_invokes_billing | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 231-237 |
| resource.google_cloud_run_v2_service_iam_member.push_invokes_billing | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf | 239-245 |
| resource.google_service_account.clm_inference | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/clm_inference.tf | 6-10 |
| resource.google_cloud_run_v2_service.clm | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/clm_inference.tf | 12-71 |
| resource.google_cloud_run_v2_service_iam_member.orchestrator_invokes_clm | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/clm_inference.tf | 74-80 |
| resource.google_cloud_run_v2_service_iam_member.gateway_invokes_clm | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/clm_inference.tf | 82-88 |
| local.skills_enabled | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 19-19 |
| local.skills_mount_enabled | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 20-20 |
| local.skills_env | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 21-24 |
| local.memory_enabled | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 36-36 |
| local.memory_env | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 37-39 |
| local.gateway_env | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 43-94 |
| local.egress_env | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 101-101 |
| local.proxy_plain_env | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 107-150 |
| resource.google_secret_manager_secret.google_one_tap_client_id | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 169-189 |
| resource.google_secret_manager_secret_version.google_one_tap_client_id | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 191-195 |
| resource.google_secret_manager_secret_iam_member.gateway_one_tap | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 197-203 |
| local.gateway_vpc_access | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 220-220 |
| resource.google_cloud_run_v2_service.gateway | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf | 223-336 |
| local.email_public_app_url | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf | 7-7 |
| local.email_smtp_secret_refs | Function | /Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf | 8-8 |
| resource.google_service_account.email | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf | 11-15 |
| resource.google_project_iam_member.email_datastore | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf | 19-23 |
| resource.google_secret_manager_secret.email_smtp_user | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf | 25-33 |
| resource.google_secret_manager_secret.email_smtp_password | Class | /Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf | 35-43 |

*... and 471 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Incoming

- `/Users/niravshah/git/symphony/deploy/gcp/terraform/variables.tf` (199 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/locals.tf` (52 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/outputs.tf` (30 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/settings_service.tf` (24 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/provisioner.tf` (19 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/pipeline.tf` (17 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/observability.tf` (15 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/email_service.tf` (14 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/litellm.tf` (14 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/billing_service.tf` (13 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/cloud_run.tf` (13 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/iam.tf` (11 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/firebase.tf` (10 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/billing_job.tf` (9 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/terraform/org_service.tf` (9 edge(s))
