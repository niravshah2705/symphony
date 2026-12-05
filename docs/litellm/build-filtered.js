const fs = require('fs');
// source catalog: local, gitignored — refresh with:
//   curl -sL -o data/litellm/model_prices_and_context_window.json \
//     https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json
const SRC = 'data/litellm/model_prices_and_context_window.json';
const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));

// Curated provider map: key = provider id in output. "bare:<regex>" handled below.
const PROVIDERS = {
  // ---- US ----
  anthropic:        { origin: 'US', cloud: false },
  openai:           { origin: 'US', cloud: false },
  gemini:           { origin: 'US', cloud: false },
  xai:              { origin: 'US', cloud: false },
  groq:             { origin: 'US', cloud: false },
  cerebras:         { origin: 'US', cloud: false },
  sambanova:        { origin: 'US', cloud: false },
  together_ai:      { origin: 'US', cloud: false },
  fireworks_ai:     { origin: 'US', cloud: false },
  deepinfra:        { origin: 'US', cloud: false },
  openrouter:       { origin: 'US', cloud: false },
  vercel_ai_gateway:{ origin: 'US', cloud: false },
  github_copilot:   { origin: 'US', cloud: false },
  ollama:           { origin: 'US', cloud: false },
  bedrock:          { origin: 'US', cloud: true, cloud_provider: 'AWS' },
  bedrock_mantle:   { origin: 'US', cloud: true, cloud_provider: 'AWS' },
  sagemaker:        { origin: 'US', cloud: true, cloud_provider: 'AWS' },
  azure:            { origin: 'US', cloud: true, cloud_provider: 'Microsoft' },
  azure_ai:         { origin: 'US', cloud: true, cloud_provider: 'Microsoft' },
  vertex_ai:        { origin: 'US', cloud: true, cloud_provider: 'Google' },
  // ---- EU ----
  mistral:          { origin: 'EU', cloud: false, country: 'FR' },
  nebius:           { origin: 'EU', cloud: false, country: 'NL' },
  scaleway:         { origin: 'EU', cloud: false, country: 'FR', sovereign: true },
  ovhcloud:         { origin: 'EU', cloud: false, country: 'FR', sovereign: true },
  // ---- INDIA ----
  sarvam:           { origin: 'INDIA', cloud: false, country: 'IN' },
  // ---- CHINA ----
  deepseek:         { origin: 'CHINA', cloud: false },
  dashscope:        { origin: 'CHINA', cloud: false, vendor: 'Alibaba (CN endpoint)' },
  qwencloud:        { origin: 'CHINA', cloud: false, vendor: 'Alibaba (intl endpoint)' },
  qwen_ai_platform: { origin: 'CHINA', cloud: false, vendor: 'Alibaba' },
  moonshot:         { origin: 'CHINA', cloud: false },
  zai:              { origin: 'CHINA', cloud: false },
  minimax:          { origin: 'CHINA', cloud: false },
  volcengine:       { origin: 'CHINA', cloud: false, vendor: 'ByteDance' },
  tencent:          { origin: 'CHINA', cloud: false },
  xiaomi_mimo:      { origin: 'CHINA', cloud: false },
};

function providerOf(key) {
  if (key.includes('/')) return key.slice(0, key.indexOf('/'));
  if (/^claude/.test(key)) return 'anthropic';
  if (/^(gpt|o[1-9]|chatgpt|text-embedding)/.test(key)) return 'openai';
  if (/^(mistral|codestral|devstral|magistral|pixtral|voxtral|leanstral)/.test(key)) return 'mistral';
  return null;
}

function trim(m) {
  const out = {};
  for (const [k, v] of Object.entries(m)) {
    if (['input_cost_per_token','output_cost_per_token','cache_read_input_token_cost',
         'max_input_tokens','max_output_tokens','mode','supports_tool_choice',
         'supports_parallel_function_calling','supports_vision','reasoning_effort',
         'provider_governance'].includes(k) && v !== undefined) out[k] = v;
  }
  return out;
}

const result = {};
for (const [key, m] of Object.entries(raw)) {
  if (key.startsWith('_')) continue;
  const p = providerOf(key);
  if (!p || !PROVIDERS[p]) continue;
  // keep only chat-mode models with function calling (drops image/video/audio/embed/plain text)
  if (m.mode && m.mode !== 'chat') continue;
  if (m.supports_function_calling !== true) continue;
  const cfg = PROVIDERS[p];
  result[p] ??= {
    origin_country: cfg.origin,
    sovereign_region: cfg.origin,
    ...(cfg.country ? { country: cfg.country } : {}),
    ...(cfg.sovereign ? { sovereign_data: true } : {}),
    cloud_provider: cfg.cloud ? cfg.cloud_provider : null,
    models: {},
  };
  // key = full LiteLLM model id (verbatim), usable directly in litellm config
  result[p].models[key] = trim(m);
}

for (const p of Object.values(result)) p.model_count = Object.keys(p.models).length;

const out = {
  schema: 'symphony.litellm.tool-capable.v1',
  generated: '2026-12-05',
  source: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
  filters: ['mode == chat (or unset)', 'supports_function_calling == true', 'curated provider allowlist'],
  providers: Object.fromEntries(Object.entries(result).sort((a,b) =>
    a[1].origin_country === b[1].origin_country
      ? b[0].localeCompare(a[0])
      : ['US','EU','INDIA','CHINA'].indexOf(a[1].origin_country) - ['US','EU','INDIA','CHINA'].indexOf(b[1].origin_country))),
};
fs.writeFileSync('docs/litellm/providers_tool_capable.json', JSON.stringify(out, null, 1));

// decision models are generated separately from the FULL catalog: gen-decision.js -> decision_models.json

console.log('providers_tool_capable.json providers:', Object.keys(result).length,
  '| models total:', Object.values(result).reduce((s,p)=>s+p.model_count,0));
for (const [p,c] of Object.entries(result)) console.log(`  ${c.origin_country.padEnd(5)} ${p.padEnd(18)} ${String(c.model_count).padStart(4)}${c.cloud_provider ? '  ['+c.cloud_provider+']' : ''}`);
