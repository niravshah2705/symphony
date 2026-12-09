'use strict';

// The service's whole configuration is the three knobs that decide how much damage a
// mistake can do: MODE (does it write at all), DETECT (how it finds candidates), and the
// pair of upstreams it dials. Everything else has a safe default.

const MODES = ['off', 'shadow', 'enforce'];
const DETECTS = ['alerts', 'scan'];

// Mirrors packages/shared-core/src/logger.js's SECRET_KEY_RE: a loose SUBSTRING match,
// because accessToken/apiKeyId are camelCase and an anchored pattern misses the very names
// the scrubber exists for.
const SECRET_KEY_RE = /(secret|apikey|api_key|token|password|passwd|authorization|credential)/i;
// tokenCredits is the billing subunit, not a credential — without this exemption a field
// named `tokenCredits` is masked to "••••" and the balance decision reads as a blank.
const CREDIT_UNIT_KEY_RE = /token[_-]?credits$/i;

function isSecretKey(key) {
  return SECRET_KEY_RE.test(key) && !CREDIT_UNIT_KEY_RE.test(key);
}

function text(value, fallback = '') {
  const s = String(value == null ? '' : value).trim();
  return s || fallback;
}

function number(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Mode is resolved defensively: an unrecognised value is `off`, not a throw. A typo in a
// ConfigMap must not crashloop the pod, and it must not silently escalate to enforce.
function resolveMode(value) {
  const m = text(value).toLowerCase();
  return MODES.includes(m) ? m : 'off';
}

function resolveDetect(value) {
  const d = text(value).toLowerCase();
  return DETECTS.includes(d) ? d : 'alerts';
}

function loadConfig(env = process.env) {
  return Object.freeze({
    port: number(env.FLSYNC_PORT, 4060),
    mode: resolveMode(env.FLSYNC_MODE),
    // `alerts` is one call to find candidates; `scan` reads every active org's wallet.
    // Both are implemented because gate I (does a wallet crossing zero land an alert row
    // on this Flexprice build) was never measured — see probe.js.
    detect: resolveDetect(env.FLSYNC_DETECT),
    tickSeconds: number(env.FLSYNC_TICK_SECONDS, 300),
    timeoutMs: number(env.FLSYNC_TIMEOUT_MS, 10_000),
    // How long a candidate list stays worth acting on. Only bounds the scan; the verdict
    // itself is never cached.
    maxOrgsPerTick: number(env.FLSYNC_MAX_ORGS, 200),
    litellm: Object.freeze({
      url: text(env.LITELLM_URL).replace(/\/+$/, ''),
      masterKey: text(env.LITELLM_MASTER_KEY),
    }),
    flexprice: Object.freeze({
      url: text(env.FLEXPRICE_API_URL).replace(/\/+$/, ''),
      apiKey: text(env.FLEXPRICE_API_KEY),
      environmentId: text(env.FLEXPRICE_ENVIRONMENT_ID),
      // The wallet this service is allowed to read. createWallet only ever makes
      // INR/PRE_PAID, so this normally selects the single wallet — but the filter is what
      // stops a future currency from being read as this org's credit.
      currency: text(env.FLSYNC_WALLET_CURRENCY, 'INR').toUpperCase(),
    }),
    databaseUrl: text(env.FLEET_DATABASE_URL),
    adminToken: text(env.FLSYNC_ADMIN_TOKEN),
    // The advisory-lock key. Namespaced as an integer because that is what
    // pg_try_advisory_lock takes; two replicas of this service contend on it, and nothing
    // else in the common database uses it.
    lockKey: number(env.FLSYNC_LOCK_KEY, 72_510_101),
  });
}

// The boot report: the failure this prevents is an operator setting enforce and finding out
// at the first block that a value was never set. gate.js's reportBoot takes the same
// position (packages/shared-core/src/billing/gate.js:113-115) for the same reason.
function configErrors(config) {
  const errors = [];
  if (!config.litellm.url) errors.push('litellm_url');
  if (!config.litellm.masterKey) errors.push('litellm_master_key');
  if (!config.flexprice.url) errors.push('flexprice_api_url');
  if (!config.flexprice.apiKey) errors.push('flexprice_api_key');
  if (!config.databaseUrl) errors.push('fleet_database_url');
  if (config.mode === 'enforce' && errors.length) errors.push('enforce_with_incomplete_config');
  return errors;
}

function isReady(config) {
  return configErrors(config).length === 0;
}

// Never a key value: this list is what a redactor is for, and the field names below are the
// ones this service actually handles.
function scrub(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value == null) continue;
    if (isSecretKey(key)) {
      out[key] = typeof value === 'string' && value ? '••••' : value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 50);
    } else {
      out[key] = value;
    }
  }
  return out;
}

module.exports = {
  MODES,
  DETECTS,
  loadConfig,
  configErrors,
  isReady,
  isSecretKey,
  scrub,
};
