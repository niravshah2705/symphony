{{/*
Namespace for every object. Empty falls back to the release namespace.
*/}}
{{- define "kagent-tenant.namespace" -}}
{{- .Values.namespace | default .Release.Namespace -}}
{{- end -}}

{{/*
Object-name composition. A tenant's objects are named <prefix><kind>-<name><suffix>.

The prefix defaults to "<tenant.id>-" for backward compatibility, but tenant.id is
NOT the name: onboarding sets tenant.namePrefix / tenant.nameSuffix explicitly,
because two tenants can share a namespace (and therefore must disambiguate) without
sharing an id, and a tenant alone in its own namespace wants no token in its names at
all. Both are settable to the empty string; `default` cannot express that, hence the
hasKey tests.

The kind segment keeps a tenant's ModelConfigs, Harnesses, templates and Agents
distinguishable in a shared namespace, where `kubectl get agents` alone would
otherwise show a wall of names.
*/}}
{{- define "kagent-tenant.objectPrefix" -}}
{{- if hasKey .Values.tenant "namePrefix" -}}
{{- .Values.tenant.namePrefix -}}
{{- else -}}
{{- printf "%s-" .Values.tenant.id -}}
{{- end -}}
{{- end -}}

{{- define "kagent-tenant.objectSuffix" -}}
{{- if hasKey .Values.tenant "nameSuffix" -}}
{{- .Values.tenant.nameSuffix -}}
{{- else -}}
{{- "" -}}
{{- end -}}
{{- end -}}

{{/*
Usage:
  {{ include "kagent-tenant.objectName" (dict "root" $ "kind" "model" "name" .name) }}
*/}}
{{- define "kagent-tenant.objectName" -}}
{{- printf "%s%s-%s%s" (include "kagent-tenant.objectPrefix" .root) .kind .name (include "kagent-tenant.objectSuffix" .root) -}}
{{- end -}}

{{/*
Common labels. kagent.dev/tenant mirrors the placement-label scheme the kagent
chart uses for WorkerPool discovery (kagent.dev/worker-pool-name / -namespace).
*/}}
{{- define "kagent-tenant.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version }}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/part-of: kagent
kagent.dev/tenant: {{ .root.Values.tenant.id }}
kagent.dev/tenant-namespace: {{ include "kagent-tenant.namespace" .root }}
{{- with .root.Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/*
Tenant ids are used twice over: as a Kubernetes name prefix (RFC1123 label) and
as a Substrate snapshot path segment. Take the stricter intersection so an id
that renders today does not fail at the first snapshot tomorrow.
*/}}
{{- define "kagent-tenant.validateTenantId" -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" .Values.tenant.id) }}
  {{- fail (printf "tenant.id %q must be an RFC1123 label: lowercase alphanumerics and '-', no leading or trailing '-'" .Values.tenant.id) }}
{{- end }}
{{- if eq .Values.tenant.id "atespaces" }}
  {{- fail "tenant.id must not be \"atespaces\"; Substrate reserves that segment for the actor address space under a snapshot root" }}
{{- end }}
{{- end -}}

{{/*
Snapshot root: scheme must match the backend, and every path segment must pass
Substrate's own validation (internal/resources/validate.go) or the Harness is
rejected at apply time with a message that does not name the field.
*/}}
{{- define "kagent-tenant.validateSnapshotRoot" -}}
{{- $root := trimSuffix "/" .Values.tenant.snapshotRoot }}
{{- if not (regexMatch "^(s3|gs)://[^[:space:]]+$" $root) }}
  {{- fail (printf "tenant.snapshotRoot %q must be \"s3://…\" for an S3-compatible store (RustFS on kind) or \"gs://…\" for GCS, with no spaces" .Values.tenant.snapshotRoot) }}
{{- end }}
{{- $path := regexReplaceAll "^[a-z0-9]+://" $root "" }}
{{- range $segment := splitList "/" $path }}
{{- if and (ne $segment "") (not (regexMatch "^[A-Za-z0-9_-]+$" $segment)) }}
    {{- fail (printf "tenant.snapshotRoot segment %q is illegal: only [A-Za-z0-9_-] are allowed (no dots, no spaces, no %%)" $segment) }}
{{- end }}
{{- if eq $segment "atespaces" }}
    {{- fail (printf "tenant.snapshotRoot %q must not contain the reserved segment \"atespaces\"" .Values.tenant.snapshotRoot) }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
Referential integrity. These are the mistakes that produce a Ready-looking Agent
whose Harness never resolves: a typo in template/harness/model is silently
permitted by the API and only surfaces as a stalled reconcile.
*/}}
{{- define "kagent-tenant.validateRefs" -}}
{{/*
Names first: a missing name would otherwise surface as a Go type error out of
printf, or as an object literally named "acme-model-", which is worse — it
applies cleanly and then never resolves.
*/}}
{{- $lists := dict "models" "model" "harnesses" "harness" "templates" "template" "agents" "agent" "mcp" "mcp" "egress" "egress" }}
{{- $prefix := include "kagent-tenant.objectPrefix" . }}
{{- $suffix := include "kagent-tenant.objectSuffix" . }}
{{- range $list, $kind := $lists }}
{{- $seen := dict }}
{{- range $entry := index $.Values $list }}
{{- if not $entry.name }}
  {{- fail (printf "%s entry %s has no name; every entry needs one to build the %s%s-<name>%s object name" $list (toYaml $entry | trunc 60 | trim) $prefix $kind $suffix) }}
{{- end }}
{{- if hasKey $seen $entry.name }}
  {{- fail (printf "duplicate %s name %q: two entries would render the same object %s%s-%s%s" $kind $entry.name $prefix $kind $entry.name $suffix) }}
{{- end }}
{{/*
A Kubernetes object name is capped at 63 characters. That budget is shared by the
prefix, the kind and the entry name, so a long tenant token or a long catalog id
fails here — before the Agent applies and reports a name no reference can resolve.
*/}}
{{- $objectName := printf "%s%s-%s%s" $prefix $kind $entry.name $suffix }}
{{- if gt (len $objectName) 63 }}
  {{- fail (printf "%s object name %q is %d characters; Kubernetes names are capped at 63 — shorten tenant.namePrefix/nameSuffix or the %s entry name" $kind $objectName (len $objectName) $list) }}
{{- end }}
{{- $_ := set $seen $entry.name "" }}
{{- end }}
{{- end }}
{{- $models := dict }}
{{- range $m := .Values.models }}{{ $_ := set $models $m.name "" }}{{ end }}
{{- $harnesses := dict }}
{{- range $h := .Values.harnesses }}{{ $_ := set $harnesses $h.name "" }}{{ end }}
{{- $templates := dict }}
{{- range $t := .Values.templates }}{{ $_ := set $templates $t.name "" }}{{ end }}
{{- $mcps := dict }}
{{- $egress := dict }}
{{/*
The tenant's LiteLLM origin, as an EgressPolicy destination must be written
(scheme://host[:port], no path). Secret keys "key" and "key-<runtime>" are the
tenant's LiteLLM virtual keys (the legacy shared one and the per-harness family),
so they may be substituted onto this origin and nowhere else.
*/}}
{{- $litellmOrigin := "" }}
{{- with .Values.litellm.baseUrl }}{{ $litellmOrigin = regexFind "^https?://[^/]+" . }}{{ end }}
{{- range $e := .Values.egress | default list }}
{{- if not $e.destinations }}
  {{- fail (printf "egress entry %q has no destinations — an EgressPolicy with no destination grants nothing and the Agent's EgressPoliciesApplied never turns True" $e.name) }}
{{- end }}
{{- $origins := dict }}
{{- range $d := $e.destinations }}
{{- $origin := $d.origin | default "" }}
{{- if hasKey $origins $origin }}
  {{- fail (printf "egress entry %q lists origin %q twice: one destination per origin, otherwise which authentication wins is undefined" $e.name $origin) }}
{{- end }}
{{- $_ := set $origins $origin "" }}
{{- $host := regexReplaceAll "^https?://" $origin "" }}
{{- if or (not (regexMatch "^https?://" $origin)) (not $host) (contains "/" $host) }}
  {{- fail (printf "egress entry %q destination %q is not an origin: the CRD pattern is ^https?://<host>(:port)?$ — a path (or a bare host) rejects the whole EgressPolicy" $e.name $origin) }}
{{- end }}
{{- if and (contains "*" $host) (not (regexMatch "^\\*\\.[^*]+(:[0-9]+)?$" $host)) }}
  {{- fail (printf "egress entry %q destination %q misuses the wildcard: it replaces exactly one leftmost label, e.g. https://*.qoder.sh" $e.name $origin) }}
{{- end }}
{{- with $d.authentication }}
{{- if contains "*" $origin }}
  {{- fail (printf "egress entry %q cannot substitute a credential into the wildcard %q: kagent requires an exact HTTP(S) origin for authentication, so grant the wildcard without authentication and authenticate the host the API is actually called on" $e.name $origin) }}
{{- end }}
{{- if or (not .secretRef) (not .secretRef.name) (not .secretRef.key) }}
  {{- fail (printf "egress entry %q destination %q needs authentication.secretRef{name,key}: the gateway substitutes the credential from that Secret key on every matching call" $e.name $origin) }}
{{- end }}
{{- if or (eq .secretRef.key "key") (hasPrefix "key-" .secretRef.key) }}
{{- if ne $origin $litellmOrigin }}
  {{- fail (printf "egress entry %q destination %q authenticates with Secret key %q, which is a LiteLLM virtual key (the bare \"key\" or a per-harness \"key-<runtime>\"): a third-party origin would be handed the platform's billing credential. The only destination that may carry one is the tenant's own LiteLLM origin %q. Point secretRef at the origin's own key (e.g. QODER_API_KEY, the control-plane-minted job token)" $e.name $origin .secretRef.key $litellmOrigin) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- $_ := set $egress $e.name "" }}
{{- end }}
{{- range $mcp := .Values.mcp }}
{{- if not $mcp.url }}
  {{- fail (printf "mcp entry %q has no url" $mcp.name) }}
{{- end }}
{{- $_ := set $mcps $mcp.name "" }}
{{- end }}
{{- range $t := .Values.templates }}
{{- if and $t.modelConfig (not (hasKey $models $t.modelConfig)) }}
  {{- fail (printf "templates[%q].modelConfig %q names no entry in models" $t.name $t.modelConfig) }}
{{- end }}
{{- range $r := $t.mcp | default list }}
{{- $mcpName := $r }}
{{- if not (kindIs "string" $r) }}
{{- if not $r.name }}
  {{- fail (printf "templates[%q].mcp entry has no name (an entry is either a bare mcp name or {name, requireApproval})" $t.name) }}
{{- end }}
{{- $mcpName = $r.name }}
{{- end }}
{{- if not (hasKey $mcps $mcpName) }}
  {{- fail (printf "templates[%q].mcp %q names no entry in mcp" $t.name $mcpName) }}
{{- end }}
{{- end }}
{{- end }}
{{/*
Delegation. spec.tools[].subAgent is the only delegation the pinned CRD (kagent-crds 1.1.0)
offers, and it requires name + description + templateRef.name — all three checked here rather
than at apply time, because the API server's rejection of a subAgent binding does not name the
parent that declared it. 1.1.0's new `subAgent.mode` is not exposed (see agenttemplate.yaml:
Go-ADK-only implementation, BYO images must build the binding themselves). What the CRD CANNOT
check is the shape of the graph: a template that delegates to
itself (or around a ring) compiles into the parent's runtime as a tool that is the parent, so a
model that calls it recurses until the turn budget dies. That is what the walk below is for.
*/}}
{{- $delegates := dict }}
{{- range $t := .Values.templates }}
{{- range $s := $t.subAgents | default list }}
{{- if not $s.name }}
  {{- fail (printf "templates[%q].subAgents entry has no name: spec.tools[].subAgent.name is required by the CRD and is the tool name the parent's model sees" $t.name) }}
{{- end }}
{{- if not $s.description }}
  {{- fail (printf "templates[%q].subAgents[%q] has no description: the CRD requires one (minLength 1) because it is the ONLY routing hint the parent has for when to delegate" $t.name $s.name) }}
{{- end }}
{{- if not $s.template }}
  {{- fail (printf "templates[%q].subAgents[%q] has no template: an entry is {name, description, template}, and template names an entry in templates" $t.name $s.name) }}
{{- end }}
{{- if not (hasKey $templates $s.template) }}
  {{- fail (printf "templates[%q].subAgents[%q] delegates to %q, which names no entry in templates — the binding would point at %stemplate-%s%s, an object nothing renders" $t.name $s.name $s.template $prefix $s.template $suffix) }}
{{- end }}
{{- if eq $s.template $t.name }}
  {{- fail (printf "templates[%q].subAgents[%q] delegates to itself" $t.name $s.name) }}
{{- end }}
{{- $edge := get $delegates $t.name | default list }}
{{- $_ := set $delegates $t.name (append $edge $s.template) }}
{{- end }}
{{- end }}
{{- range $start := keys $delegates }}
{{- $front := get $delegates $start }}
{{- $seen := dict }}
{{- range $hop := until (len $delegates) }}
{{- $next := list }}
{{- range $dep := $front }}
{{- if eq $dep $start }}
  {{- fail (printf "templates[%q] reaches itself through its subAgents chain: a delegated subagent is compiled into the parent's runtime, so a ring is a tool that calls the tool that calls it" $start) }}
{{- end }}
{{- if not (hasKey $seen $dep) }}
{{- $_ := set $seen $dep "" }}
{{- $next = concat $next (get $delegates $dep | default list) }}
{{- end }}
{{- end }}
{{- $front = $next }}
{{- end }}
{{- end }}
{{- range $h := .Values.harnesses }}
{{- if not (has $h.type (list "kagent" "codex" "claude" "byo")) }}
  {{- fail (printf "harnesses[%q].type %q must be one of kagent|codex|claude|byo (the Harness CRD enforces ExactlyOneOf)" $h.name $h.type) }}
{{- end }}
{{- if and (eq $h.type "byo") (or (not $h.image) (not $h.command)) }}
  {{- fail (printf "harnesses[%q]: a byo Harness requires both workload.image, pinned by @sha256 digest, and workload.command" $h.name) }}
{{- end }}
{{- if eq $h.type "byo" }}
{{- if not (regexMatch "@sha256:[a-f0-9]{64}$" $h.image) }}
  {{- fail (printf "harnesses[%q].image %q must be pinned by @sha256 digest — the Harness CRD rejects tags" $h.name $h.image) }}
{{- end }}
{{- range $e := $h.env | default list }}
{{- if and (has $e.name (list "QODER_API_KEY" "QODER_PAT" "QODER_REFRESH_TOKEN" "ANTHROPIC_API_KEY" "OPENAI_API_KEY" "OPENROUTER_API_KEY" "CODEX_API_KEY" "LITELLM_API_KEY" "DEEPSEEK_API_KEY")) (ne $e.value "kagent-egress-placeholder") (not $h.allowLiteralKey) }}
  {{- fail (printf "harnesses[%q].env sets %q with a literal value — Harness spec.env has no valueFrom, so this writes the credential into the release (visible to helm get values, kubectl get -o yaml, and every Actor snapshot). Supply it via ModelConfig.apiKeySecret/apiKeySecretKey instead; set allowLiteralKey: true to acknowledge the plaintext deliberately." $h.name $e.name) }}
{{- end }}
{{- if and (eq $e.name "QODER_JOB_TOKEN") (regexMatch "(jt-|jrt-|pt-)[A-Za-z0-9]" $e.value) }}
  {{- fail (printf "harnesses[%q].env QODER_JOB_TOKEN carries a real Qoder token. The CLI must be handed the inert placeholder envelope ({\"token\":\"kagent-egress-placeholder\",...}) and the EgressPolicy substitutes the live job token at the gateway; a literal here is frozen into the ActorTemplate snapshot and cannot be rotated." $h.name) }}
{{- end }}
{{- if and (eq $e.name "CLAUDE_MEM_WORKER_INGEST_TOKEN") (ne $e.value "kagent-egress-placeholder") }}
  {{- fail (printf "harnesses[%q].env sets CLAUDE_MEM_WORKER_INGEST_TOKEN to something other than the inert placeholder. It is the bearer the claude-mem hooks present on the memory origin, and the EgressPolicy substitutes the tenant's guard token there; a literal would freeze one tenant's memory credential into every Actor snapshot of this Harness." $h.name) }}
{{- end }}
{{- if and (eq $e.name "CLAUDE_MEM_DATA_DIR") (or (eq $e.value "/data") (hasPrefix "/data/" $e.value)) }}
  {{- fail (printf "harnesses[%q].env puts the claude-mem client state under /data: DurableDir contents enter the Actor snapshot, and the hook outbox holds captured prompt and tool content. Point it at an ephemeral path (the control plane renders /tmp/claude-mem)." $h.name) }}
{{- end }}
{{- end }}
{{- end }}
{{- if and (or (eq $h.type "codex") (eq $h.type "claude")) (or $h.command $h.args) }}
  {{- fail (printf "harnesses[%q]: a %s Harness accepts neither workload.command nor workload.args" $h.name $h.type) }}
{{- end }}
{{- if eq $h.type "claude" }}
{{- if and $h.image (not (regexMatch "@sha256:[a-f0-9]{64}$" $h.image)) }}
  {{- fail (printf "harnesses[%q].image %q must be pinned by @sha256 digest — the Harness CRD rejects tags" $h.name $h.image) }}
{{- end }}
{{- range $e := $h.env | default list }}
{{- if hasPrefix "ANTHROPIC_" $e.name }}
  {{- fail (printf "harnesses[%q].env sets %q — ANTHROPIC_* vars are Claude-runtime-owned and the controller marks every Agent on the Harness Compatible=False; supply base URL/model/key via an Anthropic-provider ModelConfig instead" $h.name $e.name) }}
{{- end }}
{{- end }}
{{- end }}
{{- if eq $h.type "codex" }}
{{- if and $h.image (not (regexMatch "@sha256:[a-f0-9]{64}$" $h.image)) }}
  {{- fail (printf "harnesses[%q].image %q must be pinned by @sha256 digest — the Harness CRD rejects tags; leave it empty to run the release-bundled codex-harness image" $h.name $h.image) }}
{{- end }}
{{- range $e := $h.env | default list }}
{{- if or (hasPrefix "OPENAI_" $e.name) (hasPrefix "CODEX_" $e.name) (hasPrefix "AWS_" $e.name) }}
  {{- fail (printf "harnesses[%q].env sets %q — OPENAI_*/CODEX_*/AWS_* credential vars are compiled by the Codex adapter from the ModelConfig and the controller marks every Agent on the Harness Compatible=False (\"conflicts with Codex's compiled configuration\")" $h.name $e.name) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- range $a := .Values.agents }}
{{- if not (hasKey $templates $a.template) }}
  {{- fail (printf "agents[%q].template %q names no entry in templates" $a.name $a.template) }}
{{- end }}
{{- if not (hasKey $harnesses $a.harness) }}
  {{- fail (printf "agents[%q].harness %q names no entry in harnesses" $a.name $a.harness) }}
{{- end }}
{{- range $r := $a.egress | default list }}
{{- if not (hasKey $egress $r) }}
  {{- fail (printf "agents[%q].egress %q names no entry in egress: the Agent would report EgressPolicyNotFound and stay not-Applied" $a.name $r) }}
{{- end }}
{{- end }}
{{- end }}
{{- $egressUsed := dict }}
{{- range $a := .Values.agents }}
{{- range $r := $a.egress | default list }}{{ $_ := set $egressUsed $r "" }}{{ end }}
{{- end }}
{{- range $name := keys $egress }}
{{- if not (hasKey $egressUsed $name) }}
  {{- fail (printf "egress entry %q is referenced by no agent: the policy applies and reports Ready while nothing can use it, so a credential grant sits in the namespace unexamined" $name) }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
One entry point so every template file cannot forget to check.
*/}}
{{- define "kagent-tenant.validate" -}}
{{- include "kagent-tenant.validateTenantId" . }}
{{- include "kagent-tenant.validateSnapshotRoot" . }}
{{- include "kagent-tenant.validateRefs" . }}
{{- end -}}
