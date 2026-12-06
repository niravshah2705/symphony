'use strict';

const express = require('express');
const { asyncHandler } = require('@software-factory/shared-core/util');
const { httpError } = require('./auth');

/**
 * Organization roster from the org service's internal S2S list.
 *
 * The split the console is built around is `is_default` — the free-tier marker
 * stamped ONLY by onboarding (services/org/app/services/onboarding_service.py),
 * explicitly not the name or tag. Pages are walked server-side so the browser
 * sees one array regardless of org count; the walk is bounded so a broken
 * total cannot spin the admin service.
 */

const INTERNAL_ORGS_PATH = '/api/v1/internal/orgs';
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/** snake_case row -> camelCase admin shape (the only consumer of this mapping). */
function toAdminOrg(row) {
  return {
    id: String(row.id || ''),
    name: String(row.name || ''),
    slug: String(row.slug || ''),
    isDefault: Boolean(row.is_default),
    billingStatus: String(row.billing_status || 'active'),
    billingStatusAt: row.billing_status_at || null,
    substrateAtespace: String(row.substrate_atespace || ''),
    createdAt: row.created_at || null,
  };
}

function splitOrganizations(orgs) {
  const defaults = orgs.filter((org) => org.isDefault);
  const normal = orgs.filter((org) => !org.isDefault);
  return {
    default: defaults,
    normal,
    counts: { total: orgs.length, default: defaults.length, normal: normal.length },
  };
}

async function fetchOrganizations(deps) {
  const s2s = deps.s2s;
  const orgUrl = deps.orgUrl;
  const orgs = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const resp = await s2s(orgUrl, `${INTERNAL_ORGS_PATH}?page=${page}&limit=${PAGE_SIZE}`);
    if (resp.status !== 200 || !resp.data) {
      throw httpError(502, `Org service returned ${resp.status} for the org roster`, 'upstream_error');
    }
    const rows = Array.isArray(resp.data.data) ? resp.data.data : [];
    orgs.push(...rows.map(toAdminOrg));
    const total = Number(resp.data.meta && resp.data.meta.total) || orgs.length;
    if (orgs.length >= total || rows.length === 0) return orgs;
  }
  return orgs;
}

function createOrgsRouter(deps) {
  const router = express.Router();

  router.get('/', asyncHandler(async (req, res) => {
    const orgs = await fetchOrganizations(deps);
    res.set('Cache-Control', 'no-store').json(splitOrganizations(orgs));
  }));

  // View-only recharge panel for one org (billing reads; never any POST here).
  router.get('/:orgId/recharge', asyncHandler(async (req, res) => {
    const orgId = String(req.params.orgId || '').trim();
    if (!orgId || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(orgId)) {
      throw httpError(400, 'Malformed organization id');
    }
    const view = await deps.getRecharge({ orgId });
    res.set('Cache-Control', 'no-store').json(view);
  }));

  return router;
}

module.exports = { createOrgsRouter, fetchOrganizations, splitOrganizations, toAdminOrg };
