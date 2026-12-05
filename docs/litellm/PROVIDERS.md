# LiteLLM provider shortlist — practical providers only

Source: `model_prices_and_context_window.json` (fetched 2026-12-05, 5.4 MB, ~190 provider prefixes).
The catalog is dominated by media-generation (fal_ai 1078, replicate 325, runwayml, stability,
elevenlabs, deepgram, soniox, assemblyai), embeddings (voyage), and enterprise ML platforms
(databricks, snowflake, oci, watsonx, kyma, empiriolabs) — not useful for agent/chat routing.

Note: Anthropic models are keyed BARE (`claude-*` → default provider `anthropic`), and OpenAI
first-party models are keyed bare (`gpt-*`, `o*`); the `openai/` prefix is only for
OpenAI-compatible endpoints.

## US (incl. North America)

| Provider | Prefix | Models | Use case |
|---|---|---|---|
| Anthropic | bare `claude-*` | ~90 | Claude harness first-party |
| OpenAI | bare `gpt-*` / `chatgpt/` | ~30 | Codex harness first-party; `chatgpt/` = OAuth subscription |
| Google | `gemini/` (79), `vertex_ai/` (185) | 264 | Gemini harness; Vertex = enterprise/region-pinned |
| AWS | `bedrock/` (605), `bedrock_mantle/` (451), `sagemaker/` | 1000+ | Claude/GPT/Meta via AWS; egress via IAM |
| Microsoft Azure | `azure/` (350), `azure_ai/` (179) | 529 | OpenAI-compliant + Phi in Azure region |
| xAI | `xai/` (63) | 63 | Grok |
| Groq | `groq/` (12) | 12 | Low-latency Llama/Moonshot/GPU inference |
| Cerebras | `cerebras/` (8) | 8 | Fastest OSS-model throughput |
| SambaNova | `sambanova/` (8) | 8 | Fast Meta/DeepSeek hosting |
| Together AI | `together_ai/` (121) | 121 | Broad OSS catalog (Llama, DeepSeek, Qwen, GLM) |
| Fireworks AI | `fireworks_ai/` (368) | 368 | OSS + serverless endpoints |
| DeepInfra | `deepinfra/` (140) | 140 | Cheap OSS inference |
| OpenRouter | `openrouter/` (21) | 21 | Aggregator, one key to everything |
| Vercel AI Gateway | `vercel_ai_gateway/` (103) | 103 | Aggregator, spend controls |
| GitHub Copilot | `github_copilot/` (68) | 68 | Models via existing Copilot subscription |
| Ollama | `ollama/` (29) | 29 | Local / air-gapped |
| Cohere (Canada) | `cohere/` (4) | 4 | North-series chat + embeddings |

## EU origin

| Provider | Prefix | Country | Notes |
|---|---|---|---|
| Mistral AI | `mistral/` (83) | FR | First-party models, EU data residency |
| Nebius | `nebius/` (70) | NL/FI | GPU inference, EU regions |
| Scaleway | `scaleway/` (15) | FR | Local + Dedux endpoints, EU sovereign |
| OVHcloud | `ovhcloud/` (15) | FR | hosted OSS models, EU sovereign |
| Black Forest Labs | `black_forest_labs/` (8) | DE | image gen only — not for agent chat |

## India origin

| Provider | Prefix | Notes |
|---|---|---|
| Sarvam AI | `sarvam/` (8) | Only Indian-first-party in catalog (Sarvam-M, Sarvam-1, Bulbul TTS) |

No other India-origin LLM provider ships in the LiteLLM catalog; Krutrim (Ola) and the Tata
models are not listed. Access to Indian models is via aggregators (OpenRouter etc.).

## China origin

| Provider | Prefix | Company | Notes |
|---|---|---|---|
| DeepSeek | `deepseek/` (13) | DeepSeek | First-party API; also hosted on Together/Fireworks/Novita |
| Alibaba Qwen | `dashscope/` (66), `qwen_ai_platform/` (58), `qwencloud/` (56) | Alibaba | DashScope = CN endpoint; qwencloud = intl endpoint |
| Moonshot | `moonshot/` (14) | Moonshot AI | Kimi |
| Z.ai | `zai/` (19) | Zhipu | GLM coding models |
| MiniMax | `minimax/` (16) | MiniMax | M-series coding models |
| Volcengine | `volcengine/` (23) | ByteDance | Doubao/Seed |
| Tencent | `tencent/` (18) | Tencent | Hunyuan |
| Xiaomi | `xiaomi_mimo/` (2) | Xiaomi | MiMo |
| aiHubMix | `aihubmix/` (72) | aggregator | Reseller — treat with data-residency caution |

## Harness → provider mapping

Harness images pinned in `go/harness/runtime-images.csv`; provider seam in
`packages/shared-core/src/agent/harness-catalog.json` (`requiresProvider`).

| Harness | Image (current) | requiresProvider | LiteLLM provider(s) that matter |
|---|---|---|---|
| claude | claude-runtime 2.1.334 | `claude` (first-party) | bare `claude-*`; `bedrock/` / `vertex_ai/` for cloud-hosted Claude |
| codex | codex-runtime 0.173.0 | `codex` (first-party) | bare `gpt-*`, `chatgpt/`, `azure/` |
| gemini | gemini-runtime 0.71.1 | Google direct | `gemini/`, `vertex_ai/` (antigravity preset stays direct) |
| deepseek | deepseek-runtime 0.2.3-alpha.3 | BYO | `deepseek/` first-party; `together_ai/`/`fireworks_ai/` as alternates |
| opencode | opencode-runtime 1.19.6 | BYO multi-provider | any OpenAI-compatible: `openrouter/`, `vercel_ai_gateway/`, `github_copilot/`, `ollama/`, `groq/` |
| kilo | kilo-runtime 7.8.40 | BYO multi-provider | same as opencode (+ Kilo gateway) |
| pi | pi-runtime 1.7.0 | BYO multi-provider | same set |
| goose | goose-runtime 1.61.1 | BYO multi-provider | same set |
| deepagent | deepagent-runtime 0.2.9 | `-` (resolveLlm) | anthropic + any OpenAI-compatible via the egress proxy |
| qoder | qoder-runtime 1.1.97 | `qoder` | own backend subscription — no LiteLLM key applies |

App-level presets today (`llm-presets.json`): antigravity, claude, codex, huggingface, lmstudio,
ollama, omlx, qoder. The regional list above is what a LiteLLM-gateway run
(`X-AI-Fleet-Llm-Gateway: litellm`) should actually configure model entries for.

## Kept harness set (see `harness_bindings.json`)

| Harness | Binding | Status | Image (current) | Primary model |
|---|---|---|---|---|
| claude | Anthropic | current 2.1.334 | claude-runtime | claude-sonnet-5 |
| codex | OpenAI | current 0.173.0 | codex-runtime | gpt-5.2 |
| gemini | Google | current 0.71.1 | gemini-runtime | gemini/gemini-3.5-flash |
| antigravity | Google | coming soon | — | gemini/gemini-3.6-flash |
| qoder | Qwen native | coming soon 1.1.97 | qoder-runtime | qwencloud/qwen-coder |
| deepseek | DeepSeek | current 0.2.3-alpha.3 | deepseek-runtime | deepseek/deepseek-coder |
| opencode | Qwen | current 1.19.6 | opencode-runtime | qwencloud/qwen-coder |
| deepagent | Qwen | current 0.2.9 | deepagent-runtime | qwencloud/qwen-coder |

Dropped: pi, kilo, goose.

## Decision models (`decision_models.json`, generated by `gen-decision.js`)

Rules: (1) chat/decision endpoints only — image, video, audio/TTS, embeddings, rerank
all excluded; (2) only providers in `providers_tool_capable.json` / known first-party;
(3) **input-cost > 0 but output-cost = 0** — output-free classification/decision
endpoints. Found directly from the original LiteLLM catalog, tagged with
`origin_country` + `cloud_provider` + `litellm_mode`. 67 models: US 61, EU 6
(jev family), INDIA 0, CHINA 0 — no Indian or Chinese vendor publishes an
output-free decision endpoint in the catalog today.
