'use strict';

const { CONFIG } = require('@software-factory/shared-core/config');
const log = require('@software-factory/shared-core/logger');
const creditRates = require('@software-factory/shared-core/billing/credit-rates');
const flexpriceConfig = require('@software-factory/shared-core/billing/flexprice-config');
const { createApp } = require('./app');
const { reportBoot: reportCallerTrustBoot } = require('./trusted-caller');

function start(options = {}) {
  // Which callers may name an org is a config fact the operator needs to see
  // before the first degraded Usage page, not after.
  reportCallerTrustBoot(options.trustedCaller || {});
  // The money-path assertions live in flexprice-config.js and are only un-bypassable
  // if the process that charges anyone passes through this door. Logged before being
  // enforced so a refused boot still shows which field reads MISSING. Temporal is
  // deliberately NOT checked here: the deployed FlexPrice is not on loopback, so the
  // default address would fail every healthy cloud boot — that check belongs to the
  // local verify scripts that own a compose stack.
  const line = flexpriceConfig.describe(CONFIG.FLEXPRICE);
  try {
    flexpriceConfig.validateForBoot();
    log.info(line);
  } catch (err) {
    log.error(`${line}\n${err.message}`);
    throw err;
  }
  // The card is what turns tokens into a debit, so a container that cannot see it must
  // fail here rather than meter every run into zero. Loaded once, memoised for the
  // process: a rate change is a redeploy.
  creditRates.ensureLoaded({ enabled: CONFIG.FLEXPRICE.enabled });
  const app = options.app || createApp(options);
  const port = Number(options.port) || Number(process.env.BILLING_SERVICE_PORT) || CONFIG.SERVICES.billingPort || 4050;
  const server = app.listen(port, () => log.info(`Software Factory billing service listening on :${port}`));
  const shutdown = () => server.close();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return server;
}

if (require.main === module) start();

module.exports = { createApp, start };
