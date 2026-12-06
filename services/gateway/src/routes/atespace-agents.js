'use strict';

/**
 * Public read of the atespace default-agents display mirror.
 *
 * Mounted in index.js BEFORE requireAuthenticated, next to the anonymous
 * /api/workflows surface. It answers ONLY from the platform-global
 * `atespaceAgents` collection (agent/atespace-store.js), listed records only —
 * never a tenant root, never the substrate control plane. The collection is the
 * visibility boundary; this route is GET-only by construction, so nothing on it
 * can write.
 */

const { asyncHandler } = require('@software-factory/shared-core/util');
const atespaceStore = require('@software-factory/shared-core/agent/atespace-store');

const publicAtespaceAgentsHandler = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store').json({ agents: atespaceStore.listAtespaceAgents({ listedOnly: true }) });
});

module.exports = { publicAtespaceAgentsHandler };
