'use strict';

const express = require('express');
const { asyncHandler } = require('@software-factory/shared-core/util');

/**
 * Per-organization running-actor counts, straight from the substrate control
 * plane (the orchestrator's `listRunningActors` is tenant-scoped to the
 * caller's workspace; the admin console must fan out across orgs).
 *
 * The atespace a count is taken from is the org row's OWN binding
 * (`substrate_atespace`, written by provisioning) — never re-derived here, so a
 * count can never stray into another tenant's namespace. Fan-out is bounded:
 * one control-plane URL/token shared across the sweep, a per-org timeout, and
 * a small concurrency cap. Any failure degrades that org to `unknown` — the
 * panel reports what could not be seen instead of guessing zero.
 *
 * ListActors goes through the raw grpcCall rather than substrate.listActors:
 * the helper's atespace resolver enforces the RUNTIME tenancy policy
 * (SUBSTRATE_ALLOWED_ATESPACES pins where a tenant's actors may be created),
 * which is not what a read-only admin roster needs — here the space name comes
 * straight from the org row, and nothing is created in it.
 */

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`actor lookup timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function createActorCounter(deps) {
  const resolveUrl = deps.resolveUrl || (async () => '');
  const resolveToken = deps.resolveToken || (async () => '');
  const listActors = deps.listActors || (async () => { throw new Error('substrate client not wired'); });
  const concurrency = deps.concurrency || 4;
  const timeoutMs = deps.timeoutMs || 5000;

  async function countFor(org, url, token) {
    const base = {
      orgId: org.id,
      name: org.name,
      atespace: org.substrateAtespace || '',
      running: null,
      byState: null,
      state: 'unknown',
      reason: null,
    };
    if (!org.substrateAtespace) return { ...base, reason: 'no_atespace_binding' };
    if (!url || !token) return { ...base, reason: 'substrate_unconfigured' };
    try {
      const actors = await withTimeout(
        listActors({ url, atespace: org.substrateAtespace, token }),
        timeoutMs,
      );
      const byState = {};
      let running = 0;
      for (const actor of actors || []) {
        const state = String((actor && actor.status && actor.status.state) || 'UNSPECIFIED').toUpperCase();
        byState[state] = (byState[state] || 0) + 1;
        if (state === 'RUNNING' || state === 'RESUMING') running += 1;
      }
      return { ...base, running, byState, state: 'ok', reason: null };
    } catch (_) {
      return { ...base, reason: 'lookup_failed' };
    }
  }

  return async function countActors(orgs) {
    const url = await resolveUrl().catch(() => '');
    const token = await resolveToken().catch(() => '');
    const results = new Array(orgs.length);
    let cursor = 0;
    async function worker() {
      while (cursor < orgs.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await countFor(orgs[index], url, token);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, orgs.length) }, worker));
    const known = results.filter((row) => row.state === 'ok');
    return {
      generatedAt: new Date().toISOString(),
      totals: {
        running: known.reduce((sum, row) => sum + (row.running || 0), 0),
        orgsKnown: known.length,
        orgsUnknown: orgs.length - known.length,
      },
      orgs: results,
    };
  };
}

/** Raw ListActors against the ateapi control plane (no tenancy resolver). */
async function listActorsForAtespace(input) {
  const substrate = require('@software-factory/shared-core/agent/substrate');
  const { pbString, decodeFields, getSubmessages } = require('@software-factory/shared-core/agent/grpc-wire');
  const res = await substrate.grpcCall('ListActors', pbString(1, input.atespace), {
    url: input.url,
    token: input.token,
    timeoutMs: input.timeoutMs || 5000,
  });
  if (res.status !== substrate.GRPC_OK) {
    throw new Error(`ListActors failed (${res.status}): ${res.message}`);
  }
  return getSubmessages(decodeFields(res.firstFrame), 1).map(substrate.decodeActor).filter(Boolean);
}

function createActorsRouter(deps) {
  const router = express.Router();
  router.get('/', asyncHandler(async (_req, res) => {
    const orgs = await deps.listOrgs();
    const view = await deps.countActors(orgs);
    res.set('Cache-Control', 'no-store').json(view);
  }));
  return router;
}

module.exports = { createActorCounter, createActorsRouter, listActorsForAtespace, withTimeout };
