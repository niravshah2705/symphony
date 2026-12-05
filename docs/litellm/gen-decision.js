// Generates data/litellm/decision_models.json directly from the original
// model_prices_and_context_window.json.
// Decision-model rule (v3): input_cost_per_token > 0 AND output_cost_per_token == 0
// (output-free = classification/scoring/decision endpoints), excluding embedding /
// rerank / image / audio / media modes. These are models you PAY ONLY TO READ —
// they emit a label/decision, not tokens. e.g. typesafe/jev*, eu_jev/*,
// azure_ai/Microsoft-Decision-*, gemini/gemini-decision-1, perplexity/pplx-decider-*.
const fs = require('fs');
// source catalog: local, gitignored — see build-filtered.js header for the download command
const SRC = 'data/litellm/model_prices_and_context_window.json';
const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));

const ORIGIN = {
  // US (incl. North America)
  anthropic: 'US', openai: 'US', chatgpt: 'US', gemini: 'US', vertex_ai: 'US',
  bedrock: 'US', bedrock_mantle: 'US', sagemaker: 'US', azure: 'US', azure_ai: 'US',
  xai: 'US', groq: 'US', cerebras: 'US', sambanova: 'US', together_ai: 'US',
  fireworks_ai: 'US', deepinfra: 'US', openrouter: 'US', vercel_ai_gateway: 'US',
  github_copilot: 'US', ollama: 'US', cohere: 'US', baseten: 'US', cloudflare: 'US',
  databricks: 'US',
  perplexity: 'US', inception: 'US', liquid: 'US', scaledown: 'US', nace: 'US',
  empiriolabs: 'US', jaredpalmer: 'US', respan: 'US',
  // EU
  mistral: 'EU', scaleway: 'EU', ovhcloud: 'EU', nebius: 'EU',
  typesafe: 'EU',   // Typesafe (Jev/Jeep tooling) — CH/EU
  eu_jev: 'EU',
  // INDIA
  sarvam: 'INDIA',
  // CHINA
  deepseek: 'CHINA', dashscope: 'CHINA', qwencloud: 'CHINA', qwen_ai_platform: 'CHINA',
  moonshot: 'CHINA', zai: 'CHINA', minimax: 'CHINA', volcengine: 'CHINA',
  tencent: 'CHINA', xiaomi_mimo: 'CHINA', aihubmix: 'CHINA',
};
const CLOUD = { bedrock: 'AWS', bedrock_mantle: 'AWS', sagemaker: 'AWS',
  azure: 'Microsoft', azure_ai: 'Microsoft', vertex_ai: 'Google' };

function providerOf(key) {
  if (key.includes('/')) return key.slice(0, key.indexOf('/')).replace(/^~/, '');
  if (/^claude/.test(key)) return 'anthropic';
  if (/^(gpt|o[1-9]|chatgpt)/.test(key)) return 'openai';
  return null;
}

const NON_DECISION_MODES = new Set(['embedding', 'rerank', 'image_generation', 'audio_generation',
  'audio_speech', 'transcription', 'moderation', 'ocr', 'video_generation', 'moderation', 'realtime']);
const BAD_NAME = /embed|rerank|clip|tts|whisper|dall|imagen|veo|audio/i;

const rows = [];
for (const [key, m] of Object.entries(raw)) {
  if (key.startsWith('_')) continue;
  const ci = m.input_cost_per_token;
  if (!(ci > 0)) continue;
  // output-free: 0 or absent
  if (m.output_cost_per_token != null && m.output_cost_per_token !== 0) continue;
  if (NON_DECISION_MODES.has(m.mode)) continue;
  if (m.mode == null) continue; // require an explicit decision/evaluation/chat-class mode
  if (BAD_NAME.test(key)) continue;
  const p = providerOf(key);
  rows.push({
    model: key,
    provider: p,
    origin_country: p ? (ORIGIN[p] ?? 'OTHER') : 'OTHER',
    cloud_provider: CLOUD[p] ?? null,
    litellm_mode: m.mode,
    input_cost_per_M: +(ci * 1e6).toFixed(3),
    output_cost_per_M: 0,
    max_input_tokens: m.max_input_tokens ?? null,
    supports_function_calling: m.supports_function_calling ?? false,
    deprecation_date: m.deprecation_date ?? null,
    successor_model: m.successor_model ?? null,
  });
}
rows.sort((a, b) => a.origin_country.localeCompare(b.origin_country)
  || (a.provider ?? '').localeCompare(b.provider ?? '')
  || a.input_cost_per_M - b.input_cost_per_M);

const by_region = {};
for (const r of ['US', 'EU', 'INDIA', 'CHINA', 'OTHER']) {
  by_region[r] = rows.filter((x) => x.origin_country === r);
}
const out = {
  schema: 'symphony.decision-models.v3',
  generated: '2026-12-05',
  source: 'model_prices_and_context_window.json (original full catalog)',
  rule: 'input_cost_per_token > 0 AND output_cost_per_token == 0/absent, explicit non-embed/rerank mode — output-free decision/classification endpoints (modes: decisions, evaluation, chat)',
  note: "'jev' family = typesafe/jev-* and eu_jev/eu-jeff-* (EU); Microsoft-Decision, gemini-decision-1, pplx-decider, gpt-6-luna-decisions, solar-decide, mercury-decide are the other named decision lines",
  total: rows.length,
  by_region,
};
fs.writeFileSync('docs/litellm/decision_models.json', JSON.stringify(out, null, 1));
console.log('decision models:', rows.length);
for (const r of Object.keys(by_region)) console.log(`  ${r}: ${by_region[r].length}`);
