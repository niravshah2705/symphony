/**
 * kagent capabilities for the workflow designer.
 *
 * The cluster decides which Harness, ModelConfig, RemoteMCPServer,
 * AgentTemplate, Agent and EgressPolicy names exist, and which version of the
 * api.kagent.dev group it serves; this browser does not. `normalizeKagentSpec` accepts any DNS-shaped
 * name, so a typed-in one saves cleanly and only fails when the CR is applied —
 * with nothing in the error to say the name was never deployed. Reading the
 * namespace turns those fields from guesses into choices.
 *
 * The read is per organization and shared by every node inspector opened in the
 * same session: one agent node and forty cost the same one request. An
 * unanswered read is remembered rather than re-issued on every redraw — the
 * inspector re-renders whenever anything is edited, so a retry-per-render would
 * turn an unconfigured deployment into a request loop. "Read again" retries on
 * demand instead, which is what an operator who has just turned kagent on needs.
 */

export const KAGENT_CAPABILITY_REASONS = Object.freeze([
  'not_read', 'kagent_not_configured', 'read_failed', 'kagent_capabilities_failed',
]);

const EMPTY = Object.freeze({
  enabled: false,
  reason: 'not_read',
  namespace: '',
  harnesses: [],
  modelConfigs: [],
  remoteMcpServers: [],
  agentTemplates: [],
  agents: [],
  egressPolicies: [],
  // The API group discovery: { ok, code?, group, expected, served, storage }.
  // null means it was never read, which is a different fact from a cluster that
  // answered and does not serve the pinned version.
  api: null,
});

function nameList(value) {
  const seen = [];
  for (const item of Array.isArray(value) ? value : []) {
    const name = String(item ?? '').trim();
    if (name && !seen.includes(name)) seen.push(name);
  }
  return seen;
}

/**
 * The api.kagent.dev discovery, shaped for the card. `missing` and `mismatch`
 * are the two ways a publish can be refused by a cluster that is running: the
 * CRDs were never installed, or they are installed at a version this renderer
 * does not emit. Both come from the server's `code`, so the browser never
 * re-spells a code it could get wrong.
 */
function clusterApi(value) {
  if (!value || typeof value !== 'object') return null;
  const code = String(value.code || '');
  return {
    ok: Boolean(value.ok),
    missing: code === 'kagent_crd_missing',
    mismatch: code === 'kagent_version_mismatch',
    group: String(value.group || ''),
    expected: String(value.expected || ''),
    served: nameList(value.served),
    storage: String(value.storage || ''),
    error: String(value.error || ''),
  };
}

/**
 * @param {() => Promise<object>} read  resolves one GET of the capabilities
 *   route; injected so the cache and the failure path are testable without a
 *   browser or a cluster.
 */
export function createCapabilitiesReader({ read } = {}) {
  const settled = new Map();
  const refused = new Map();
  const pending = new Map();

  async function load(organizationId, { force = false } = {}) {
    const key = String(organizationId || '');
    if (force) {
      settled.delete(key);
      refused.delete(key);
      pending.delete(key);
    }
    if (settled.has(key)) return settled.get(key);
    if (refused.has(key)) return refused.get(key);
    if (pending.has(key)) return pending.get(key);

    const request = (async () => {
      try {
        const payload = await read();
        const value = {
          enabled: Boolean(payload && payload.enabled),
          reason: payload && payload.reason ? String(payload.reason) : (payload && payload.enabled ? '' : 'kagent_not_configured'),
          namespace: String((payload && payload.namespace) || ''),
          harnesses: nameList(payload && payload.harnesses),
          modelConfigs: nameList(payload && payload.modelConfigs),
          remoteMcpServers: nameList(payload && payload.remoteMcpServers),
          agentTemplates: nameList(payload && payload.agentTemplates),
          agents: nameList(payload && payload.agents),
          egressPolicies: nameList(payload && payload.egressPolicies),
          api: clusterApi(payload && payload.api),
          error: payload && payload.detail ? String(payload.detail) : '',
        };
        // Only a read that answered with names is worth keeping for the whole
        // session; a refusal is remembered too (so nothing re-asks it on every
        // redraw) but is dropped by force, since the cluster may have changed.
        (value.enabled ? settled : refused).set(key, value);
        return value;
      } catch (cause) {
        const value = { ...EMPTY, reason: 'read_failed', error: String((cause && cause.message) || cause) };
        refused.set(key, value);
        return value;
      } finally {
        pending.delete(key);
      }
    })();

    pending.set(key, request);
    return request;
  }

  return {
    load,
    peek: (organizationId) => {
      const key = String(organizationId || '');
      return settled.get(key) || refused.get(key) || null;
    },
    inFlight: (organizationId) => pending.has(String(organizationId || '')),
    /** Retry after the operator changes the deployment, or a new org is opened. */
    forget: (organizationId) => {
      const key = String(organizationId || '');
      settled.delete(key);
      refused.delete(key);
      pending.delete(key);
    },
  };
}

/**
 * Cluster names first, then the platform's current runtime images, then the
 * platform's own static list underneath: a harness that exists in the
 * namespace is the one a publish will accept, the global image registry says
 * what the platform ships, while the static list is what an operator is about
 * to install. Marked so the card can say which is which rather than
 * presenting an unlabelled union.
 */
export function harnessChoices(caps, platformHarnesses = [], globalImages = []) {
  const cluster = nameList(caps && caps.harnesses);
  const globalNames = (Array.isArray(globalImages) ? globalImages : [])
    .map((row) => String((row && row.runtime) || '').trim())
    .filter(Boolean);
  return [
    ...cluster.map((value) => ({ value, label: value, source: 'cluster' })),
    ...globalNames
      .filter((value) => !cluster.includes(value))
      .map((value) => ({ value, label: value, source: 'global' })),
    ...nameList(platformHarnesses)
      .filter((value) => !cluster.includes(value) && !globalNames.includes(value))
      .map((value) => ({ value, label: value, source: 'platform' })),
  ];
}

/** The empty entry has to say why it is empty: nothing read yet is not the
 * same fact as a namespace that genuinely has no ModelConfig. */
export function modelConfigEmptyLabel(caps) {
  if (!caps) return 'Reading the cluster…';
  if (!caps.enabled) return 'No ModelConfig names available (kagent not configured)';
  return caps.modelConfigs.length
    ? 'Cluster default (from the Harness)'
    : 'No ModelConfig in this namespace';
}

/** A ModelConfig is only ever a cluster object, so an empty list says so. */
export function modelConfigChoices(caps) {
  return nameList(caps && caps.modelConfigs).map((value) => ({ value, label: value, source: 'cluster' }));
}

export function mcpChoices(caps) {
  return nameList(caps && caps.remoteMcpServers).map((value) => ({ value, label: value, source: 'cluster' }));
}

/**
 * EgressPolicies the Agent could be told to obey. Like a RemoteMCPServer, a
 * reference to a policy the namespace does not have is accepted at write time and
 * simply never takes effect, so the cluster list is the only honest vocabulary.
 */
export function egressPolicyChoices(caps) {
  return nameList(caps && caps.egressPolicies).map((value) => ({ value, label: value, source: 'cluster' }));
}

/**
 * The one sentence that says whether the names below can be trusted. A group
 * that serves a different version than the renderer writes is the failure a
 * published CR shows as an unknown-field error minutes later, so it belongs on
 * the card and not only in the preflight report.
 */
export function clusterReadProblem(caps) {
  if (!caps || !caps.enabled || !caps.api) return '';
  if (caps.api.missing) {
    return `No ${caps.api.group || 'api.kagent.dev'} objects are installed on this cluster, so every binding here is unvalidated.`;
  }
  if (caps.api.mismatch) {
    return `This cluster does not serve ${caps.api.expected}: it has ${(caps.api.served || []).join(', ') || 'none'}. Publish renders ${caps.api.expected}.`;
  }
  if (!caps.api.ok) {
    return `The API group could not be read (${caps.api.error || 'no response'}); the names below are still the lists that answered.`;
  }
  return '';
}

export function capabilitiesSummary(caps) {
  if (!caps || caps.reason === 'not_read') return 'Reading the cluster…';
  if (!caps.enabled) {
    return caps.reason === 'read_failed'
      ? `The cluster could not be read (${caps.error || 'no response'}). Names are not validated until it answers.`
      : 'kagent is not configured for this deployment, so no cluster names are available. Saves still accept a binding; publish will answer 503.';
  }
  const list = (key) => (Array.isArray(caps[key]) ? caps[key].length : 0);
  const counts = [
    `${list('harnesses')} harness`,
    `${list('modelConfigs')} ModelConfig`,
    `${list('remoteMcpServers')} RemoteMCPServer`,
    `${list('agentTemplates')} AgentTemplate`,
    `${list('egressPolicies')} EgressPolicy`,
    `${list('agents')} Agent`,
  ];
  return `Namespace ${caps.namespace || 'kagent'} · ${counts.join(' · ')}`;
}

export const EMPTY_CAPABILITIES = EMPTY;

/**
 * The platform-wide component catalog (runtime images, model families, plugin
 * and skill bundles, the pre-stored harness templates and the sovereign origin
 * projection) is identical for every organization, so one session-level read
 * covers the whole designer. A failed read is remembered like a refused
 * capabilities read — the inspector re-renders on every keystroke and must
 * not turn a dead endpoint into a request loop — and `force` retries it.
 */
export function createCatalogReader({ read } = {}) {
  let settled = null;
  let pending = null;

  function load({ force = false } = {}) {
    if (force) settled = null;
    if (settled) return Promise.resolve(settled);
    if (pending) return pending;
    const request = (async () => {
      const list = (payload, key) => (Array.isArray(payload && payload[key]) ? payload[key] : []);
      const record = (payload, key) => (payload && payload[key] && typeof payload[key] === 'object' && !Array.isArray(payload[key]) ? payload[key] : {});
      try {
        const payload = await read();
        settled = {
          ok: true,
          harnesses: list(payload, 'harnesses'),
          modelFamilies: list(payload, 'modelFamilies'),
          modelFamilyProblems: list(payload, 'modelFamilyProblems'),
          plugins: list(payload, 'plugins'),
          skills: list(payload, 'skills'),
          harnessTemplates: list(payload, 'harnessTemplates'),
          harnessTemplateProblems: list(payload, 'harnessTemplateProblems'),
          harnessTemplateGaps: list(payload, 'harnessTemplateGaps'),
          sovereignProviders: record(payload, 'sovereignProviders'),
        };
      } catch (cause) {
        // Every key is spelled out rather than spread from a shared empty, so a
        // key added to the served catalog and forgotten here reads as
        // `undefined` in a page instead of quietly passing for "none".
        settled = {
          ok: false,
          error: String((cause && cause.message) || cause),
          harnesses: [],
          modelFamilies: [],
          modelFamilyProblems: [],
          plugins: [],
          skills: [],
          harnessTemplates: [],
          harnessTemplateProblems: [],
          harnessTemplateGaps: [],
          sovereignProviders: {},
        };
      } finally {
        pending = null;
      }
      return settled;
    })();
    pending = request;
    return request;
  }

  return {
    load,
    peek: () => settled,
    forget: () => { settled = null; },
  };
}

/**
 * Model families, straight from the served registry
 * (packages/shared-core/src/agent/registry/model-families.json): the file owns
 * the id, the display label, the card icon, which LLM-preset providers belong
 * to the family, and the order. There is no fallback list in the browser — an
 * empty input means the catalog has not been read, which the inspector shows as
 * such rather than inventing a vocabulary.
 *
 * A family marked `enabled: false` disappears from new selections but stays
 * visible on the node that already uses it, so hiding a family never erases the
 * value an operator saved.
 */
export function modelFamilyChoices(families, current = '') {
  const items = [];
  for (const family of Array.isArray(families) ? families : []) {
    if (!family || !family.id) continue;
    if (family.enabled === false && family.id !== current) continue;
    items.push({
      value: String(family.id),
      label: String(family.label || family.id),
      icon: String(family.icon || ''),
      // '' for a family whose models have no single origin (byok).
      sovereign: String(family.sovereign || ''),
      source: 'global',
    });
  }
  const saved = String(current || '');
  if (saved && !items.some((item) => item.value === saved)) {
    items.push({ value: saved, label: saved, icon: '', sovereign: '', source: 'saved' });
  }
  return items;
}

/** The preset providers one family claims; empty when the family is unknown. */
export function familyProviders(families, family) {
  const record = (Array.isArray(families) ? families : []).find((item) => item && item.id === family);
  return Array.isArray(record && record.providers) ? record.providers : [];
}

/** The concrete models behind one family: the presets whose provider it claims. */
export function modelChoices(presets, family, families = []) {
  const providers = familyProviders(families, family);
  if (!providers.length) return [];
  return (Array.isArray(presets) ? presets : [])
    .filter((preset) => providers.includes(String((preset && preset.provider) || '').toLowerCase()))
    .map((preset) => ({
      value: String(preset.id),
      label: `${preset.label || preset.id} · ${preset.model}`,
      source: 'global',
    }));
}
