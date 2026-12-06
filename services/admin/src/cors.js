'use strict';

/**
 * CORS for the admin.archagentix.com static UI calling this API cross-origin.
 * Same posture as services/gateway/src/cors.js: reflect ONLY an allowlisted
 * origin, never `*` with credentials. The admin allowlist is one origin by
 * deployment (ADMIN_UI_ORIGIN); dev may add localhost via the same env.
 */

function parseOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function createCorsMiddleware(allowed) {
  const list = Array.isArray(allowed) ? allowed : parseOrigins(allowed || process.env.ADMIN_UI_ORIGIN);
  const allowlist = new Set(list);
  return function cors(req, res, next) {
    const origin = req.get('origin');
    if (origin && allowlist.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Authorization,Content-Type');
      res.set('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      // Preflight answers 204 with or without a match; an unlisted origin simply
      // gets no CORS headers and the browser blocks the call.
      return res.status(204).end();
    }
    return next();
  };
}

module.exports = { createCorsMiddleware, parseOrigins };
