// Client-side view of the authorization model. This ONLY hides menu items and
// gates views for UX — the gateway independently enforces the same rules on
// every /api route (services/gateway/src/auth.js requirePermission), so a
// hidden item is never a security control. Keep the domains/levels in sync with
// packages/shared/src/authz.js.

// Each route → the permission its view needs to be usable. `read` = viewable;
// `write` = the view performs actions (so read-only roles don't see it).
export const MENU_PERMISSIONS = Object.freeze({
  agent: { domain: 'workspace', level: 'read' },
  // The gateway mounts /api/workflows under `workspace` (services/gateway/src/index.js),
  // and an anonymous GET answers with the frozen demo lane (workflow/demo.js), so the
  // designer is part of the public read-only surface rather than an org-scoped one.
  workflows: { domain: 'workspace', level: 'read' },
  // The harness page reads /api/workflows/catalog and /api/workflows/harness-templates/:id/cr-preview,
  // both GETs under the workspace domain, and writes nothing — so read is exactly the
  // level that can use it, and a read-only member sees no route they would be refused.
  harness: { domain: 'workspace', level: 'read' },
  'agent-jobs': { domain: 'workspace', level: 'read' },
  calls: { domain: 'workspace', level: 'write' },
  // Actor cards: the list is workspace:read, but every verb on a card is a write
  // and the gateway's /api/agent catch-all asks for write on POST/DELETE, so the
  // nav entry appears for exactly the members who can use it.
  actors: { domain: 'workspace', level: 'write' },
  business: { domain: 'planning', level: 'read' },
  projects: { domain: 'planning', level: 'read' },
  board: { domain: 'planning', level: 'read' },
  analytics: { domain: 'insights', level: 'read' },
  cost: { domain: 'insights', level: 'read' },
  // Same visibility as Cost: it reads the org's own wallet, and every write it can
  // make is the Cashfree recharge, which the server re-checks at org-admin.
  usage: { domain: 'insights', level: 'read' },
  troubleshooting: { domain: 'insights', level: 'read' },
  // Signed-in viewers already have settings:read. The view renders a scoped
  // policy-only surface for them, so selected ORG_ADMIN/PROJECT_ADMIN roles can
  // administer their active context without requiring a global Firebase admin
  // claim. Global operational controls remain settings:write-only.
  settings: { domain: 'settings', level: 'read' },
  // The fleet control plane, mounted into this view as a microfrontend. Its own API, gated
  // independently server-side by the edge's own auth; this entry only governs whether the nav
  // item and view show for a platform session. Every action here mutates infrastructure, so it is
  // write-gated: read-only members never see a button that the edge would refuse.
  fleet: { domain: 'settings', level: 'write' },
  // Personal projects + organization (org service). org:read → visible to any
  // signed-in user (even org-less); hidden for anonymous visitors. Create
  // actions inside are auth-only (/api/org/me/*), enforced server-side.
  organization: { domain: 'org', level: 'read' },
  // The settings-policy surface was merged into the Settings page (see
  // views/settings.js policyGroup); the gateway still gates /api/settings-policy
  // with requirePermission('org') for org scope and auth-only for the /me scope.
});

// Where an unauthenticated visitor (or a signed-out session) lands.
export const DEFAULT_PUBLIC_ROUTE = 'agent';
// Unlike /api/workflows, whose anonymous GET answers with the frozen demo lane, the
// harness catalog and its CR previews sit behind the authenticated, organization-scoped
// mount: a signed-out visitor would get a 401 from every read on the page.
const AUTHENTICATED_ONLY_ROUTES = new Set(['agent-jobs', 'harness']);

// Surfaces removed from the default sidebar. They stay reachable (nav + direct
// links) only for requests that opt in with `x-ai-fleet-deprecated: true`,
// which the gateway echoes as `deprecatedUiEnabled` (request-context.js).
export const DEPRECATED_ROUTES = new Set(['business', 'board', 'identity', 'agent-jobs']);

// Pages that ship in a later release. Hidden from the sidebar AND blocked at
// the route renderer until the request opts in with
// `x-ai-fleet-to-bereleased: true` (gateway echoes `toBeReleasedUiEnabled`).
// Visibility only — permissions still decide who sees them once revealed.
export const TO_BE_RELEASED_ROUTES = new Set([
  'calls',
  'projects',
  'organization',
  'analytics',
  'cost',
  'usage',
  'troubleshooting',
  'settings',
  'fleet',
]);

const LEVEL_RANK = { read: 1, write: 2 };

// Guest demo cost tab: the anonymous visitor gets the Cost view scoped to the
// demo org only (GET /api/demo/cost). Visibility follows the publicDemo.cost
// capability flag carried on the session (public/js/auth.js → /api/auth/config);
// the server-side org filter is the boundary. Read off `session` rather than
// imported: this module stays dependency-free (permissions.test.mjs loads it
// as standalone ESM).
function isGuestDemoCost(session, route) {
  return route === 'cost' && !session?.authenticated && Boolean(session?.publicDemo && session.publicDemo.cost);
}

export function permitted(permissions, domain, level) {
  const have = permissions && permissions[domain];
  if (!have) return false;
  return (LEVEL_RANK[have] || 0) >= (LEVEL_RANK[level] || 0);
}

export function canAccessRoute(session, route) {
  if (AUTHENTICATED_ONLY_ROUTES.has(route) && !session?.authenticated) return false;
  if (isGuestDemoCost(session, route)) return true;
  const permissions = session?.permissions || {};
  const need = MENU_PERMISSIONS[route];
  if (!need) return true; // routes without an entry are not permission-gated
  return permitted(permissions, need.domain, need.level);
}

// Sidebar visibility: permission check plus the deprecated-tabs and
// to-be-released-pages opt-ins. Direct links keep working for deprecated tabs
// (canAccessRoute above) so bookmarks don't break; to-be-released pages are
// also blocked at render time by toBeReleasedBlocked.
export function menuRouteVisible(session, route) {
  if (isGuestDemoCost(session, route)) return true;
  if (DEPRECATED_ROUTES.has(route) && !session?.deprecatedUiEnabled) return false;
  if (toBeReleasedBlocked(session, route)) return false;
  return canAccessRoute(session, route);
}

// True when the route is unreleased and this request did not opt in. The guest
// demo cost tab is the one exception: its capability flag is explicit server-side
// opt-in, not the deprecated local-dev header path.
export function toBeReleasedBlocked(session, route) {
  return TO_BE_RELEASED_ROUTES.has(route) && !session?.toBeReleasedUiEnabled && !isGuestDemoCost(session, route);
}
