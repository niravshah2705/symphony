'use strict';

const log = require('@software-factory/shared-core/logger');
const { createAdminApp } = require('./app');
const { parseAllowlist } = require('./auth');

const PORT = Number(process.env.ADMIN_SERVICE_PORT) || Number(process.env.PORT) || 8090;

function main() {
  const allowlist = parseAllowlist(process.env.ADMIN_ALLOWED_EMAILS);
  if (!allowlist.length) {
    // Not a boot failure — the API denies everything until an operator sets the
    // allowlist — but it must not be invisible either.
    log.warn('ADMIN_ALLOWED_EMAILS is unset: every admin request will be refused (fail closed)');
  }
  const app = createAdminApp();
  app.listen(PORT, () => {
    log.info(`admin service listening on ${PORT}; allowlist size ${allowlist.length}`);
  });
}

main();
