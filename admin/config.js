// Non-secret bootstrap for the admin console (admin.archagentix.com). The CD
// pipeline (.github/workflows/deploy-admin.yml) overwrites this file at deploy
// time with the admin-service origin — same pattern as secrets/config.js.
// The Firebase web config itself is fetched at runtime from
// `${apiBase}/api/admin/config`, so a stack move needs no edit here. The empty
// placeholder keeps a source checkout inert: app.mjs refuses to boot without
// a real apiBase.
window.__ADMIN_CONFIG__ = {
  apiBase: ''
};
