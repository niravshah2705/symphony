// Public runtime configuration for the SPA. Empty API base = same-origin (local
// dev, where the gateway also serves this file). An empty GA4 measurement ID
// disables Google Analytics, which keeps local development and tests offline.
// Deployment pipelines OVERWRITE this file with their public values, e.g.:
//   window.__API_BASE__ = 'https://gateway-xxxx-uc.a.run.app';
//   window.__GA_MEASUREMENT_ID__ = 'G-XXXXXXXXXX';
// This is the SHARED gateway (the bootstrap origin). After sign-in the SPA may
// re-point the base at a per-org PROVISIONED gateway resolved at runtime via
// GET /api/config (auth.js → setApiBase). The per-org URL is NOT baked here — it
// is derived per session, so this file stays the shared bootstrap value.
window.__API_BASE__ = '';
window.__GA_MEASUREMENT_ID__ = '';
// Absolute base URL of the fleet control plane (the fleet-bff Deployment in the substrate
// cluster's fleet-system Namespace, served by that cluster's Envoy Gateway). The Fleet view on
// this workspace page calls it CROSS-ORIGIN with the signed-in user's Firebase ID token as
// `Authorization: Bearer`, so the BFF's FLEET_ALLOWED_ORIGINS must list this site's origin.
// Empty (the default) disables the view: it renders "not configured" and issues no request,
// keeping local/dev and every deployment that has no control plane front byte-identical to
// before this feature. Pipelines OVERWRITE this file with that origin, e.g.:
//   window.__FLEET_BFF__ = 'https://fleet.archagentix.com';
window.__FLEET_BFF__ = '';
