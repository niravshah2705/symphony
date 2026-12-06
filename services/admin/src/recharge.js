'use strict';

/**
 * View-only recharge panel: composes the billing service's existing reads for
 * any org over the internal-token proof (services/billing/src/trusted-caller.js
 * proof 1 accepts `x-internal-token` + `x-ai-fleet-billing-org-id`).
 *
 * Only GETs are ever issued — the POST /api/billing/recharge surface is a
 * customer checkout and has no place here. Each upstream degrades
 * independently: a FlexPrice outage turns the overview/history into nulls, but
 * the wallet balance from /summary still renders.
 */

const SUMMARY_PATH = '/api/billing/summary';
const OVERVIEW_PATH = '/api/billing/flexprice/overview';
const LOG_PATH = '/api/billing/flexprice/log?tab=earned&limit=50';

function billingHeaders(orgId) {
  return {
    'x-ai-fleet-billing-org-id': orgId,
    'x-ai-fleet-billing-org-role': 'ORG_ADMIN',
  };
}

async function readJson(deps, path, orgId) {
  try {
    const resp = await deps.s2s(deps.billingUrl, path, { headers: billingHeaders(orgId) });
    if (resp.status !== 200 || !resp.data) return null;
    return resp.data;
  } catch (_) {
    return null;
  }
}

function buildRechargeView(orgId, summary, overview, log) {
  if (!summary) return null;
  const pack = (row) => ({
    id: row.id || null,
    reason: row.reason || null,
    creditAmount: row.credit_amount ?? row.creditAmount ?? null,
    status: row.status || null,
    createdAt: row.created || row.createdAt || null,
  });
  return {
    orgId,
    unit: summary.unit || 'credits',
    balanceCredits: summary.balanceCredits ?? null,
    balanceTokenCredits: summary.balanceTokenCredits ?? null,
    fundState: summary.fundState || null,
    fundStatus: summary.fundStatus || null,
    billingStatus: summary.billingStatus || null,
    spend: summary.spend || null,
    paymentInfo: summary.paymentInfo || null,
    autoRecharge: summary.autoRecharge ? {
      enabled: Boolean(summary.autoRecharge.enabled),
      mode: summary.autoRecharge.mode || 'amount',
      thresholdCredits: summary.autoRecharge.thresholdCredits ?? null,
      amountCredits: summary.autoRecharge.amountCredits ?? null,
    } : { enabled: false },
    // The plan side (what the tier grants, what packs are live) — null when
    // FlexPrice is unreachable; the UI renders that as "wallet data unavailable".
    tier: overview
      ? {
        walletResolved: Boolean(overview.walletResolved),
        degraded: Boolean(overview.degraded),
        reason: overview.reason || null,
        planCredits: overview.planCredits || null,
        addOnCredits: overview.addOnCredits || null,
        creditPacks: overview.creditPacks || [],
      }
      : null,
    history: log && Array.isArray(log.rows) ? log.rows.map(pack) : [],
    historyNote: (log && log.note) || null,
  };
}

function createRechargeReader(deps) {
  return async function getRecharge({ orgId }) {
    const [summary, overview, log] = await Promise.all([
      readJson(deps, SUMMARY_PATH, orgId),
      readJson(deps, OVERVIEW_PATH, orgId),
      readJson(deps, LOG_PATH, orgId),
    ]);
    if (!summary) {
      const error = new Error('Billing service did not answer for this org');
      error.status = 502;
      error.code = 'upstream_error';
      throw error;
    }
    return buildRechargeView(orgId, summary, overview, log);
  };
}

module.exports = { createRechargeReader, buildRechargeView, billingHeaders, SUMMARY_PATH, OVERVIEW_PATH, LOG_PATH };
