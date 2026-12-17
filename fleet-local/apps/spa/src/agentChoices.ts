// The create-org agent checklist. This list is FIXED BY OPERATOR DECISION: it is not
// derived from the deployment, so it must be kept in sync with two places —
// deploy/bff/configmap.yaml's FLEET_MODELS rows and BYO_CATALOG_ENTRIES in
// packages/shared/src/index.ts. Drift is not silent: POST /api/orgs validates every id
// against the live catalog and answers 400 naming both the unknown id and the ids this
// cluster does have.
//
// The ids here are catalog ids, so the cluster objects stay
// `agent-<id>-worker[-<uuid8>]` (src/onboarding/names.ts). The label is what the
// operator reads, not what kubectl shows.
export interface AgentChoice {
  id: string;
  label: string;
  note: string;
  // Mirrors ModelCatalogEntry.experimental. A flagged row is rendered but never waited
  // on during onboarding and stays out of the chat picker, so ticking it provisions an
  // agent you cannot talk to yet.
  experimental?: boolean;
}

export const AGENT_CHOICES: readonly AgentChoice[] = [
  {
    id: 'qoder',
    label: 'Qwen3.8 Flash (Qoder runtime)',
    note: 'Dials Qoder with the organisation token, substituted per call at the egress gateway.',
  },
  {
    id: 'qoder-a2ui',
    label: 'Qwen3.8 Flash (Qoder A2UI surfaces)',
    note: 'The qoder model rendered with interactive A2UI choice/confirmation surfaces over A2A. Today a hand-applied example (deploy/kagent/a2ui-examples), not provisioned by onboarding; the org must also carry `qoder-a2ui` in its agent_ids or a turn is refused with unknown_model even though the picker lists it. Ticking it on a re-onboard makes helm render its own pair under the same name — delete the example objects first.',
  },
  {
    id: 'qoder-a2ui-mcp',
    label: 'Qwen3.8 Flash (A2UI over MCP)',
    note: 'The same A2UI surfaces delivered through the MCP tool path instead of A2A. Hand-applied example agent; like qoder-a2ui it needs the id in the org agent_ids to be runnable, and a re-onboard collides by name with the example unless those objects are removed first.',
  },
  {
    id: 'claude',
    label: 'Claude Sonnet 4',
    note: 'Anthropic provider on the kagent runtime.',
  },
  {
    id: 'claude-hitl',
    label: 'Nemotron 550B (Claude runtime, approvals on)',
    note: 'The Nemotron model the other rows use, on the release claude harness, with the webfetch tool bound for approval: a turn that wants it pauses here for a yes/no instead of fetching on its own.',
  },
  {
    id: 'nemotron-codex',
    label: 'Nemotron 550B (Codex runtime)',
    note: 'OpenAI-compatible wire, responses API.',
  },
  {
    id: 'nemotron-claude',
    label: 'Nemotron 550B (Claude Code runtime)',
    note: 'The same model driven by the Claude Code harness.',
  },
  {
    id: 'nemotron',
    label: 'Nemotron 3 Ultra 550B (free)',
    note: 'Free tier through the tenant LiteLLM.',
  },
  {
    id: 'deepagent',
    label: 'Nemotron 550B (DeepAgent runtime)',
    note: 'A turn settled through it in-cluster, so onboarding waits on it and the picker offers it.',
  },
  {
    id: 'deepseek',
    label: 'Nemotron 550B (DeepSeek runtime)',
    note: 'The same Nemotron model driven by the DeepSeek harness. Rendered, but not waited on and not in the chat picker: no published image routes it at the tenant LiteLLM yet.',
    experimental: true,
  },
  {
    id: 'opencode',
    label: 'Nemotron 550B (OpenCode runtime)',
    note: 'The OpenCode CLI on the tenant LiteLLM. Its Go loader reads the BYO bundle and generates the provider config, and a turn settled through it in-cluster.',
  },
  {
    id: 'gemini',
    label: 'Nemotron 550B (Gemini CLI runtime)',
    note: 'The Gemini CLI on the tenant LiteLLM. Rendered, not waited on: the CLI dials the GenAI route, which only the tenant model groups with a single name segment can match.',
    experimental: true,
  },
  {
    id: 'mock',
    label: 'Mock GPT (offline)',
    note: 'Runs offline: no credential leaves the cluster. Declining it binds the project to the first selected agent.',
  },
];
