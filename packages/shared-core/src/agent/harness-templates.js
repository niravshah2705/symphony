'use strict';

/**
 * Harness templates — the pre-stored, platform-global starting configurations
 * the Harness page renders and the CR preview renders from.
 *
 * The registry file is the source of truth (registry/harness-templates.json).
 * A template declares the CR-reaching parts (modelConfig, egress, tools,
 * plugins, context) and this module composes the workflow node's kagentSpec
 * FROM them, so the card an operator reads and the node the designer validates
 * can never disagree. It is cached for the life of the process, like the
 * model-family registry: a deploy restarts it.
 *
 * Validation is deliberately layered. normalizeNode/normalizeKagentSpec prove
 * the node is saveable, but they are permissive in ways a shipped template must
 * not be: they silently drop credential-shaped env rows, treat a git source as
 * a warning when the snapshot builder actually crashes on one, and check
 * ModelConfig and EgressPolicy names for shape but never for the rules the
 * chart enforces. So the template-only rules live here — the kagent name
 * shapes, the apiFormat enum, and the exact-origin requirement that a
 * substituted credential cannot ride a wildcard.
 *
 * A problem is recorded, never thrown: this module is read on a catalog route,
 * and a bad row must degrade the list rather than fail the gateway boot. The
 * drift gate in registry/harness-templates.test.js is what actually blocks a
 * bad registry from merging.
 */

const fs = require('node:fs');
const path = require('node:path');

const { normalizeNode, normalizeKagentSpec } = require('../workflow/model.js');
const { DEFAULT_AGENT_PROFILES } = require('../workflow-defaults.js');
const { modelFamilies, isKnownModelFamily, sovereignForFamily } = require('./model-families.js');
const { presetForModel } = require('./model-presets.js');

const REGISTRY_FILE = path.join(__dirname, 'registry', 'harness-templates.json');
const TEMPLATE_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
// Same shapes model.js uses, restated rather than imported because it does not
// export them: a template name becomes a real object's metadata.name.
const K8S_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const K8S_NS = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
// The CRD enum is exactly these two (camelCase — chat_completions is rejected),
// and the API default is chatCompletions. The codex runtime requires responses.
const API_FORMATS = Object.freeze(['responses', 'chatCompletions']);
const PROVIDERS = Object.freeze(['OpenAI', 'Anthropic']);
// The four keys Harness.spec accepts. `byo` is only valid with a pinned
// spec.workload.image, which no renderer here emits — so a template may name it
// as what it WANTS while `mapped:false` records that nothing hands it out.
const ENGINES = Object.freeze(['kagent', 'codex', 'claude', 'byo']);
// The kinds `renderWorkflowCrs` emits for an agent node. `ConfigMap` is in the list
// because the renderer can emit one — a prompt ConfigMap, and only when the composed
// prompt is non-empty. Every template here ships `systemPrompt: ""`, because the prompt
// is what the lane composes rather than what the harness configures, so no template may
// claim a ConfigMap: the store has to say what a finalise would write, not what the
// renderer is capable of.
const CR_KINDS = Object.freeze(['Harness', 'ModelConfig', 'ConfigMap', 'Agent']);
const SUMMARY_MAX = 240;
const LABEL_MAX = 80;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function stringList(value, max = 12, length = 400) {
  return (Array.isArray(value) ? value : [])
    .map((item) => text(item, length))
    .filter(Boolean)
    .slice(0, max);
}

/**
 * An origin kagent will accept a substituted credential on. A wildcard may be
 * granted, but the gateway cannot rewrite a header for a host it has to match
 * at request time, so `authentication` on one is a CR the cluster rejects.
 */
function isExactOrigin(origin) {
  const value = text(origin, 300);
  if (!/^https?:\/\//.test(value)) return false;
  const authority = value.replace(/^https?:\/\//, '').split('/')[0];
  return Boolean(authority) && !authority.includes('*');
}

function normalizeEgress(raw, id, problems) {
  const policies = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isRecord(entry)) continue;
    const name = text(entry.name, 253);
    if (!K8S_NAME.test(name)) {
      problems.push(`template "${id}": egress policy ${JSON.stringify(entry.name)} is not a DNS subdomain — dropped`);
      continue;
    }
    const destinations = [];
    for (const destination of Array.isArray(entry.destinations) ? entry.destinations : []) {
      if (!isRecord(destination)) continue;
      const origin = text(destination.origin, 300);
      if (!/^https?:\/\//.test(origin)) {
        problems.push(`template "${id}": egress "${name}" destination ${JSON.stringify(destination.origin)} is not an HTTP(S) origin — dropped`);
        continue;
      }
      const row = { origin };
      const auth = destination.authentication;
      if (isRecord(auth)) {
        if (!isExactOrigin(origin)) {
          problems.push(`template "${id}": egress "${name}" grants ${origin} with a substituted credential, but kagent requires an exact origin for that rewrite`);
          continue;
        }
        const secret = isRecord(auth.secretKeyRef) ? auth.secretKeyRef : {};
        const secretName = text(secret.name, 253);
        const secretKey = text(secret.key, 253);
        if (!K8S_NAME.test(secretName) || !secretKey) {
          problems.push(`template "${id}": egress "${name}" destination ${origin} names no usable secretKeyRef`);
          continue;
        }
        row.authentication = {
          header: text(auth.header, 64) || 'authorization',
          ...(text(auth.prefix, 32) ? { prefix: text(auth.prefix, 32) } : {}),
          secretKeyRef: { name: secretName, key: secretKey },
        };
      }
      destinations.push(row);
    }
    if (!destinations.length) {
      problems.push(`template "${id}": egress "${name}" grants no destination — dropped`);
      continue;
    }
    policies.push({ name, destinations });
  }
  return policies;
}

function normalizeModelConfig(raw, id, problems) {
  if (!isRecord(raw)) {
    problems.push(`template "${id}": modelConfig is missing`);
    return null;
  }
  const name = text(raw.name, 253);
  const provider = text(raw.provider, 32);
  const model = text(raw.model, 200);
  if (!K8S_NAME.test(name)) problems.push(`template "${id}": modelConfig.name ${JSON.stringify(raw.name)} is not a DNS subdomain`);
  if (!PROVIDERS.includes(provider)) problems.push(`template "${id}": modelConfig.provider ${JSON.stringify(raw.provider)} is not one of ${PROVIDERS.join(' | ')}`);
  if (!model) problems.push(`template "${id}": modelConfig.model is required`);
  const apiFormat = text(raw.apiFormat, 32);
  if (apiFormat && !API_FORMATS.includes(apiFormat)) {
    problems.push(`template "${id}": modelConfig.apiFormat ${JSON.stringify(raw.apiFormat)} is not one of ${API_FORMATS.join(' | ')}`);
  }
  // The chart renders apiFormat inside the openAI block only, so an Anthropic
  // ModelConfig carrying one is a field the renderer would drop.
  if (apiFormat && provider !== 'OpenAI') {
    problems.push(`template "${id}": modelConfig.apiFormat is only rendered for provider OpenAI, not ${provider}`);
  }
  const baseUrl = text(raw.baseUrl, 512);
  if (!/^https?:\/\/\S+$/.test(baseUrl)) problems.push(`template "${id}": modelConfig.baseUrl must be an HTTP(S) URL`);
  const apiKeySecret = text(raw.apiKeySecret, 253);
  const apiKeySecretKey = text(raw.apiKeySecretKey, 253);
  if (!K8S_NAME.test(apiKeySecret)) problems.push(`template "${id}": modelConfig.apiKeySecret ${JSON.stringify(raw.apiKeySecret)} is not a DNS subdomain`);
  if (!apiKeySecretKey) problems.push(`template "${id}": modelConfig.apiKeySecretKey is required — a ModelConfig references a Secret key, never a value`);
  return {
    name,
    provider,
    model,
    ...(apiFormat ? { apiFormat } : {}),
    baseUrl,
    apiKeySecret,
    apiKeySecretKey,
    stream: raw.stream !== false,
  };
}

/** The node's kagentSpec, composed from the parts the template declares. */
function composeKagentSpec(template, egress) {
  return {
    modelConfig: { name: template.modelConfig.name },
    skills: Array.isArray(template.skills) ? template.skills : [],
    plugins: template.plugins,
    tools: template.tools,
    // Env rows belong to the shared Harness, not the Agent: renderWorkflowCrs
    // strips them and reports a warning the publish path cannot act on, so a
    // template ships none rather than shipping a warning.
    env: [],
    egressPolicyRefs: egress.map((policy) => policy.name),
  };
}

function normalizeTemplate(raw, index, problems, seen) {
  if (!isRecord(raw)) {
    problems.push(`template #${index + 1} is not an object — skipped`);
    return null;
  }
  const id = text(raw.id, 63);
  if (!TEMPLATE_NAME.test(id)) {
    problems.push(`template #${index + 1}: missing or malformed id — skipped`);
    return null;
  }
  if (seen.has(id)) {
    problems.push(`template "${id}": duplicate id — skipped`);
    return null;
  }
  seen.add(id);

  const harness = text(raw.harness, 63);
  if (!harness) problems.push(`template "${id}": harness is required`);
  const materializable = raw.materializable === true;
  const modelFamily = text(raw.modelFamily, 63);
  const model = text(raw.model, 200);
  const families = modelFamilies();
  const declaredSovereign = text(raw.sovereign, 16) || null;

  if (materializable) {
    if (!isKnownModelFamily(modelFamily)) {
      problems.push(`template "${id}": modelFamily ${JSON.stringify(raw.modelFamily)} is not a family the registry lists`);
    } else if (declaredSovereign !== (sovereignForFamily(families, modelFamily) || null)) {
      // The one rule that keeps the residency filter honest: a template may not
      // claim an origin its own model family does not have.
      problems.push(`template "${id}": sovereign ${JSON.stringify(raw.sovereign)} contradicts the ${modelFamily} family's origin ${JSON.stringify(sovereignForFamily(families, modelFamily))}`);
    }
    if (!model) problems.push(`template "${id}": model is required`);
  } else {
    if (modelFamily || model) problems.push(`template "${id}": a template with no CR must not name a model family or model`);
    if (declaredSovereign) problems.push(`template "${id}": a template with no CR has no data residency to claim`);
    if (!Array.isArray(raw.crKinds) || raw.crKinds.length) problems.push(`template "${id}": a template with no CR must declare crKinds: []`);
  }

  const modelConfig = materializable ? normalizeModelConfig(raw.modelConfig, id, problems) : null;
  const egress = materializable ? normalizeEgress(raw.egress, id, problems) : [];
  const tools = Array.isArray(raw.tools) ? raw.tools : [];
  const plugins = Array.isArray(raw.plugins) ? raw.plugins : [];
  const skills = Array.isArray(raw.skills) ? raw.skills : [];

  const engine = isRecord(raw.engine) ? raw.engine : {};
  const expected = text(engine.expected, 16) || null;
  if (materializable && !ENGINES.includes(expected)) {
    problems.push(`template "${id}": engine.expected ${JSON.stringify(engine.expected)} is not one of ${ENGINES.join(' | ')}`);
  }
  if (typeof engine.mapped !== 'boolean') problems.push(`template "${id}": engine.mapped must be a boolean`);

  const crKinds = stringList(raw.crKinds, 8, 32);
  for (const kind of crKinds) {
    if (!CR_KINDS.includes(kind)) problems.push(`template "${id}": crKinds names an object this renderer never emits: ${kind}`);
  }
  if (materializable && !crKinds.length) problems.push(`template "${id}": a materializable template must declare the kinds it renders`);

  const context = isRecord(raw.context)
    ? {
      contextWindow: Number(raw.context.contextWindow),
      maxOutputTokens: Number(raw.context.maxOutputTokens),
    }
    : null;
  if (materializable) {
    if (!context || !Number.isInteger(context.contextWindow) || !Number.isInteger(context.maxOutputTokens)) {
      problems.push(`template "${id}": context must carry integer contextWindow and maxOutputTokens`);
    } else {
      // Pin the budget to the preset the designer's Model dropdown offers, so a
      // template cannot advertise a window the selected model does not have.
      const family = families.find((entry) => entry.id === modelFamily);
      const preset = (family ? family.providers : [])
        .map((provider) => presetForModel(provider, model))
        .find(Boolean);
      if (!preset) {
        problems.push(`template "${id}": model ${JSON.stringify(model)} is not a preset any ${modelFamily} provider ships, so the designer's Model dropdown could never offer it`);
      } else if (preset.limits.contextWindow !== context.contextWindow || preset.limits.maxOutputTokens !== context.maxOutputTokens) {
        problems.push(`template "${id}": context ${context.contextWindow}/${context.maxOutputTokens} contradicts the ${preset.id} preset's ${preset.limits.contextWindow}/${preset.limits.maxOutputTokens}`);
      }
    }
  }

  const node = normalizeNode({
    ...(isRecord(raw.node) ? raw.node : {}),
    id: isRecord(raw.node) && text(raw.node.id, 160) ? raw.node.id : id,
    kind: 'agent',
    harness,
    modelFamily,
    model,
    ...(materializable && modelConfig
      ? { kagentSpec: composeKagentSpec({ modelConfig, tools, plugins, skills }, egress) }
      : {}),
  });
  if (!node) {
    problems.push(`template "${id}": the composed node is not a node the workflow model accepts`);
    return null;
  }
  if (Array.isArray(node.kagentErrors) && node.kagentErrors.length) {
    problems.push(`template "${id}": kagentSpec rejected — ${node.kagentErrors.join('; ')}`);
  }
  if (!DEFAULT_AGENT_PROFILES.some((entry) => entry.id === node.refId)) {
    // Fatal, unlike the rest: the browser canvas drops an agent node whose refId
    // is not in its catalog and says nothing, so a template carrying one would
    // vanish from the designer's graph with no error anywhere.
    problems.push(`template "${id}": refId ${JSON.stringify(node.refId)} is not a platform agent profile, so the canvas would drop the node silently`);
    return null;
  }
  if (materializable) {
    const spec = normalizeKagentSpec(node.kagentSpec);
    if (spec.errors.length) problems.push(`template "${id}": kagentSpec errors — ${spec.errors.join('; ')}`);
    // A git/bucket source is a warning to normalizeKagentSpec and a crash to the
    // snapshot builder, so a shipped template may not carry one.
    if (spec.unavailableSources.length) {
      problems.push(`template "${id}": ${spec.unavailableSources.join(', ')} uses a non-OCI source, which never becomes Ready`);
    }
  } else if (node.backend !== 'substrate') {
    // The structural half of "no kagent CR": renderWorkflowCrs filters substrate
    // nodes out, so an unmaterializable template cannot be rendered by accident.
    problems.push(`template "${id}": a template with no CR must compose a backend:substrate node`);
  }

  return {
    id,
    harness,
    label: text(raw.label, LABEL_MAX) || id,
    summary: text(raw.summary, SUMMARY_MAX),
    sovereign: declaredSovereign,
    modelFamily,
    model,
    materializable,
    node,
    modelConfig,
    egress,
    tools,
    plugins,
    skills,
    context,
    engine: { expected, mapped: engine.mapped === true },
    crKinds,
    notes: stringList(raw.notes, 8, 800),
  };
}

function normalize(source) {
  const problems = [];
  if (!source || typeof source !== 'object' || !Array.isArray(source.templates)) {
    return { templates: [], problems: ['registry/harness-templates.json has no "templates" array'] };
  }
  const seen = new Set();
  const templates = source.templates
    .map((raw, index) => normalizeTemplate(raw, index, problems, seen))
    .filter(Boolean);
  if (!templates.length) problems.push('registry/harness-templates.json carries no usable template');
  const gaps = [];
  for (const gap of Array.isArray(source.knownGaps) ? source.knownGaps : []) {
    const harness = text(gap && gap.harness, 63);
    const reason = text(gap && gap.reason, 800);
    if (harness && reason) gaps.push({ harness, reason });
  }
  return { templates, gaps, problems };
}

function load(filePath = REGISTRY_FILE) {
  let text_ = '';
  try { text_ = fs.readFileSync(filePath, 'utf8'); } catch (error) {
    return { templates: [], gaps: [], problems: [`registry/harness-templates.json could not be read: ${error.code || error.message}`] };
  }
  let source = null;
  try { source = JSON.parse(text_); } catch (error) {
    return { templates: [], gaps: [], problems: [`registry/harness-templates.json is not valid JSON: ${error.message}`] };
  }
  return normalize(source);
}

let cache = null;
function loaded() {
  if (!cache) cache = load();
  return cache;
}

/** Every template the file declares, in file order. */
function harnessTemplates() {
  return loaded().templates;
}

/** One template by id, or null. */
function harnessTemplate(id) {
  const name = String(id == null ? '' : id).trim().toLowerCase();
  if (!name) return null;
  return loaded().templates.find((template) => template.id === name) || null;
}

/** Parse/skip notes for the current file — empty when the registry is clean. */
function harnessTemplateProblems() {
  return loaded().problems;
}

/**
 * Platform harnesses the store deliberately does not cover, with the reason.
 * A page that renders the template list must render these too, or it implies a
 * completeness it does not have.
 */
function harnessTemplateGaps() {
  return loaded().gaps;
}

module.exports = {
  REGISTRY_FILE,
  TEMPLATE_NAME,
  API_FORMATS,
  PROVIDERS,
  ENGINES,
  CR_KINDS,
  load,
  normalize,
  harnessTemplates,
  harnessTemplate,
  harnessTemplateProblems,
  harnessTemplateGaps,
};
