// Hash router and global workspace shell.

import { api } from './api.js';
import {
  state,
  isImmersiveRoute,
  setActiveRoute,
  setCurrentProject,
  setSidebarOpen,
  setSidebarCollapsed,
} from './state.js';
import { el, initials, toast } from './dom.js';
import { hydrateIcons } from './icons.js';
import * as i18n from './i18n.js';
import {
  ensureFreshToken,
  expireAuthentication,
  getAuthenticationState,
  getAuthProviders,
  initializeAuthentication,
  promptOneTap,
  recordEulaChoice,
  signIn,
  signInWithMicrosoft,
  signOut,
} from './auth.js';
import { initThemeToggle } from './theme.js';
import { initCookiePreferences } from './cookie-preferences.js';
import { initNotifications } from './notifications.js';
import { trackGoogleAnalyticsPageView } from './google-analytics.mjs';
import { dismissGuestBanner, guestBannerDismissed } from './guest-banner.mjs';
import {
  EULA_REQUIRED_EVENT,
  isEulaBlocked,
  shellNoticeVariant,
  shouldOpenEulaModal,
} from './eula-gate.mjs';
import { openEulaModal } from './eula-modal.mjs';
import { canAccessRoute, menuRouteVisible, permitted, toBeReleasedBlocked, DEFAULT_PUBLIC_ROUTE } from './permissions.js';
import {
  activeWorkspaceOrganization,
  activeWorkspaceProject,
  changeWorkspaceOrganization,
  changeWorkspaceProject,
  getWorkspaceContext,
} from './workspace-context.js';

const { initializeI18n, localize, renderLanguageControl, t } = i18n;
const stylesheetLoads = new Map();
const SHARED_STYLESHEET = '/styles.css';
const ADLC_BRAND_TITLE = 'Archagentix — ADLC (Agentic Development Life Cycle)';
let footerResizeObserver = null;

function ensureStylesheet(href) {
  if (stylesheetLoads.has(href)) return stylesheetLoads.get(href);

  const absoluteHref = new URL(href, document.baseURI).href;
  let link = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
    .find((candidate) => candidate.href === absoluteHref);
  if (!link) {
    link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.routeStyle = 'true';
    document.head.append(link);
  }

  const load = link.dataset.loaded === 'true' || (link.sheet && link.media !== 'print')
    ? Promise.resolve(link)
    : new Promise((resolve, reject) => {
      link.addEventListener('load', () => resolve(link), { once: true });
      link.addEventListener('error', () => reject(new Error(`Could not load ${href}`)), { once: true });
    });
  stylesheetLoads.set(href, load);
  return load;
}

function route(loader, exportName, styles = []) {
  const routeStyles = [SHARED_STYLESHEET, ...styles];
  let rendererLoad = null;
  let moduleLoad = null;
  let module = null;
  return Object.freeze({
    styles: Object.freeze([...routeStyles]),
    load() {
      if (!rendererLoad) {
        moduleLoad = loader();
        rendererLoad = Promise.all([
          ...routeStyles.map(ensureStylesheet),
          moduleLoad,
        ]).then((results) => {
          module = results.at(-1);
          const renderer = module?.[exportName];
          if (typeof renderer !== 'function') throw new Error(`Route module is missing ${exportName}.`);
          return renderer;
        });
      }
      return rendererLoad;
    },
    // Views hold tenant-derived data at module scope, and navigating away does not
    // unload a module. This is the only way to reach a view that is NOT on screen
    // when the workspace changes underneath it.
    async invalidate() {
      if (!moduleLoad) return;
      const mod = await moduleLoad.catch(() => null);
      mod?.invalidate?.();
    },
    // A view that owns a running app — the fleet microfrontend mounts a React root with
    // streams, timers and observers — has to release it the moment #view is discarded.
    // Synchronous on purpose: freshView() calls this before it swaps the element out.
    dispose() {
      module?.dispose?.();
    },
  });
}

/** Name the destination while a switch is in flight. The note normally reports
 * where work is filed; during a switch it must not keep naming the old tenant. */
function announceSwitch(panel, select) {
  const note = panel.querySelector('.account-context-note');
  const destination = select.selectedOptions?.[0]?.textContent || select.value;
  if (note) note.textContent = `${t('switchingTo', 'Switching to')} ${destination}…`;
}

function invalidateWorkspaceViews() {
  return Promise.all(Object.values(routes).map((entry) => entry.invalidate()));
}

// Clear the tenant caches, then reload — and reload even if a view never settles.
// The reload is what actually completes a switch today; the clearing only closes the
// window between the new context being applied and the page going away, and a stuck
// view must not leave the switcher disabled with nothing on screen.
function reloadWorkspace() {
  let reloaded = false;
  const reload = () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  };
  window.setTimeout(reload, 500);
  invalidateWorkspaceViews().catch(() => {}).then(reload);
}

const routes = Object.freeze({
  agent: route(() => import('./views/agent.js'), 'renderAgent', ['/styles/immersive.css']),
  workflows: route(() => import('./views/workflows.js'), 'renderWorkflows', ['/styles/workflows.css']),
  // The read-only harness catalog: same canvas module, same stylesheet, plus the origin filter
  // and the rendered CRDs of its own page.
  harness: route(() => import('./views/harness.js'), 'renderHarness', ['/styles/workflows.css', '/styles/harness.css']),
  'agent-jobs': route(() => import('./views/agent-jobs.js'), 'renderAgentJobs', ['/styles/operations.css']),
  calls: route(() => import('./views/calls.js'), 'renderCalls', ['/styles/immersive.css']),
  actors: route(() => import('./views/actors.js'), 'renderActors', ['/styles/operations.css']),
  business: route(() => import('./views/business.js'), 'renderBusiness', ['/styles/planning.css']),
  projects: route(() => import('./views/projects.js'), 'renderProjects', ['/styles/planning.css']),
  board: route(() => import('./views/board.js'), 'renderBoard', ['/styles/planning.css']),
  analytics: route(() => import('./views/analytics.js'), 'renderAnalytics', ['/styles/operations.css']),
  cost: route(() => import('./views/cost.js'), 'renderCost', ['/styles/operations.css']),
  // The FlexPrice-sourced usage page. Its own stylesheet, because the grid and the
  // chart shapes here have nothing in common with the Cost table.
  usage: route(() => import('./views/usage.js'), 'renderUsage', ['/styles/operations.css', '/styles/usage.css']),
  troubleshooting: route(() => import('./views/troubleshooting.js'), 'renderTroubleshooting', ['/styles/operations.css']),
  identity: route(() => import('./views/identity.js'), 'renderIdentity', ['/styles/operations.css']),
  settings: route(() => import('./views/settings.js'), 'renderSettings', ['/styles/settings.css']),
  // The fleet microfrontend: the fleet app is published as an ES module at /fleet-embed/ and
  // mounted into this view, so the app renders inside the platform's own shell. It brings its
  // own stylesheet (adopted into a shadow root), which is why no platform stylesheet is listed.
  fleet: route(() => import('./views/fleet.js'), 'renderFleet'),
  organization: route(() => import('./views/organization.js'), 'renderOrganization'),
  invite: route(() => import('./views/invite.js'), 'renderInvitation'),
  privacy: route(() => import('./views/legal.js'), 'renderPrivacy'),
  terms: route(() => import('./views/legal.js'), 'renderTerms'),
  refund: route(() => import('./views/legal.js'), 'renderRefund'),
  shipping: route(() => import('./views/legal.js'), 'renderShipping'),
});

// Authenticated users may legitimately exist before they create an organization
// or accept an invitation. Keep both onboarding routes and the public legal
// documents reachable in that state; workspace routes redirect to Organization.
const ORGANIZATION_OPTIONAL_ROUTES = new Set(['organization', 'invite', 'privacy', 'terms', 'refund', 'shipping']);
const AUTHENTICATION_INDEPENDENT_ROUTES = new Set(['privacy', 'terms', 'refund', 'shipping']);

const routeMeta = {
  agent: { titleKey: 'agentWorkspace', eyebrowKey: 'workspace' },
  workflows: { titleKey: 'workflows', eyebrowKey: 'workspace' },
  harness: { titleKey: 'harness', eyebrowKey: 'workspace' },
  'agent-jobs': { titleKey: 'agentJobs', eyebrowKey: 'workspace' },
  calls: { titleKey: 'callRecorder', eyebrowKey: 'workspace' },
  actors: { titleKey: 'actors', eyebrowKey: 'workspace' },
  business: { titleKey: 'business', eyebrowKey: 'planning' },
  projects: { titleKey: 'projects', eyebrowKey: 'planning' },
  board: { titleKey: 'board', eyebrowKey: 'planning' },
  analytics: { titleKey: 'analytics', eyebrowKey: 'insights' },
  cost: { titleKey: 'cost', eyebrowKey: 'insights' },
  usage: { titleKey: 'usage', eyebrowKey: 'insights' },
  troubleshooting: { titleKey: 'troubleshooting', eyebrowKey: 'system' },
  identity: { title: 'Identity verification', eyebrow: 'System' },
  settings: { titleKey: 'settings', eyebrowKey: 'system' },
  fleet: { title: 'Fleet', eyebrowKey: 'workspace' },
  organization: { titleKey: 'organization', eyebrowKey: 'workspace' },
  invite: { titleKey: 'invitation', eyebrowKey: 'workspace' },
  privacy: { title: 'Privacy Notice', eyebrow: 'Legal' },
  terms: { title: 'Terms of Use', eyebrow: 'Legal' },
  refund: { title: 'Refund and Cancellation Policy', eyebrow: 'Legal' },
  shipping: { title: 'Delivery Policy', eyebrow: 'Legal' },
};

// These existing surfaces depend on the configured project-management connection.
const connectionRoutes = new Set(['business', 'projects', 'board']);
const CONNECTION_TIMEOUT_MS = 8_000;

function currentRoute() {
  const hash = window.location.hash.replace(/^#\//, '');
  const [name] = hash.split(/[/?]/);
  if (routes[name]) return name;
  const fallback = routes[state.lastWorkspaceRoute] ? state.lastWorkspaceRoute : 'agent';
  window.history.replaceState(null, '', `#/${fallback}`);
  return fallback;
}

// Hide nav links (and their now-empty sections) the current permissions don't
// allow. UX only — the gateway enforces the same rules on every /api route.
function applyMenuPermissions(session) {
  const nav = document.getElementById('tabs');
  if (!nav) return;
  nav.querySelectorAll('a[data-route]').forEach((link) => {
    link.hidden = !menuRouteVisible(session, link.dataset.route);
  });
  nav.querySelectorAll('.nav-section').forEach((section) => {
    const links = section.querySelectorAll('a[data-route]');
    const anyVisible = Array.from(links).some((link) => !link.hidden);
    section.hidden = links.length > 0 && !anyVisible;
  });
}

// Connection/role toolbar refreshes call permission-gated APIs — only run them
// for a session that actually holds the permission (avoids public 401 noise).
function organizationContextRequired(session) {
  return Boolean(
    session.enabled
    && session.authenticated
    && !activeWorkspaceOrganization(getWorkspaceContext())
  );
}

function maybeRefreshConnection(session) {
  if (
    session.authenticated
    && !organizationContextRequired(session)
    && permitted(session.permissions, 'settings', 'read')
  ) return refreshConnection();
  return Promise.resolve();
}
function maybeRefreshRole(session) {
  if (
    session.authenticated
    && !organizationContextRequired(session)
    && permitted(session.permissions, 'settings', 'write')
  ) return refreshRole();
  const chip = document.getElementById('assumed-role');
  if (chip) { chip.hidden = true; chip.replaceChildren(); }
  return Promise.resolve();
}

// The fleet view hosts the mounted fleet app, which paints the whole pane and scrolls inside
// itself — so it takes neither the standard page padding nor the view's own scroll. Derived
// here rather than set by the view, because syncShell also runs on a locale change and would
// otherwise put the padding back.
function viewClassFor(name) {
  if (isImmersiveRoute(name)) return 'view view-immersive';
  return name === 'fleet' ? 'view view-fleet' : 'view view-standard';
}

function syncShell(name, view, { analyticsIdentity = null } = {}) {
  const meta = routeMeta[name];
  const title = meta.title || t(meta.titleKey);
  const eyebrow = meta.eyebrow || t(meta.eyebrowKey);
  setActiveRoute(name);

  document.body.dataset.route = name;
  // The agent view IS the platform root, so its rendered title must match the
  // static <title> in index.html — a mismatch makes crawlers trust the JS one.
  document.title = name === 'agent' ? ADLC_BRAND_TITLE : `${title} | ${ADLC_BRAND_TITLE}`;
  const routeEyebrow = document.getElementById('route-eyebrow');
  const routeTitle = document.getElementById('route-title');
  if (meta.eyebrowKey) {
    routeEyebrow.dataset.i18n = meta.eyebrowKey;
    delete routeEyebrow.dataset.i18nSkip;
  } else {
    delete routeEyebrow.dataset.i18n;
    routeEyebrow.dataset.i18nSkip = 'true';
  }
  if (meta.titleKey) {
    routeTitle.dataset.i18n = meta.titleKey;
    delete routeTitle.dataset.i18nSkip;
  } else {
    delete routeTitle.dataset.i18n;
    routeTitle.dataset.i18nSkip = 'true';
  }
  routeEyebrow.textContent = eyebrow;
  routeTitle.textContent = title;

  view.className = viewClassFor(name);
  view.setAttribute('aria-label', title);

  document.querySelectorAll('#tabs a[data-route]').forEach((link) => {
    const active = link.dataset.route === name;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  const session = getAuthenticationState();
  // A user can change the hash while Firebase session restoration is pending.
  // Wait for the authoritative gateway-backed state so signed-in visitors are
  // never mislabeled as anonymous. A public legal route can explicitly supply
  // an anonymous identity after authentication configuration has failed.
  if (session.mode === 'loading' && !analyticsIdentity) return;
  const identity = analyticsIdentity || {
    authenticated: session.authenticated,
    // `sub` is the gateway-verified Firebase subject. It is stable and opaque;
    // never fall back to the user's display name, email, organization, or token.
    userId: session.user?.sub,
  };
  trackGoogleAnalyticsPageView(name, identity);
}

function syncSidebar(open, { restoreFocus = false } = {}) {
  const sidebar = document.getElementById('app-sidebar');
  const toggle = document.getElementById('sidebar-toggle');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (!sidebar || !toggle || !backdrop) return;
  const compact = window.matchMedia('(max-width: 900px)').matches;

  setSidebarOpen(open);
  sidebar.classList.toggle('open', state.sidebarOpen);
  toggle.setAttribute('aria-expanded', String(state.sidebarOpen));
  toggle.dataset.i18n = state.sidebarOpen ? 'closeNavigation' : 'openNavigation';
  toggle.setAttribute('aria-label', state.sidebarOpen ? t('closeNavigation') : t('openNavigation'));
  backdrop.hidden = !state.sidebarOpen;
  document.body.classList.toggle('nav-open', state.sidebarOpen);
  sidebar.inert = compact && !state.sidebarOpen;
  sidebar.removeAttribute('aria-hidden');

  const backgroundInert = compact && state.sidebarOpen;
  const view = document.getElementById('view');
  const footer = document.getElementById('app-footer');
  const brand = document.querySelector('.brand');
  const context = document.querySelector('.topbar-context');
  const actions = document.querySelector('.topbar-actions');
  const skipLink = document.querySelector('.skip-link');
  if (view) view.inert = backgroundInert;
  if (footer) footer.inert = backgroundInert;
  if (brand) brand.inert = backgroundInert;
  if (context) context.inert = backgroundInert;
  if (actions) actions.inert = backgroundInert;
  if (skipLink) skipLink.inert = backgroundInert;

  if (state.sidebarOpen) {
    window.requestAnimationFrame(() => {
      sidebar.querySelector('a[aria-current="page"]')?.focus();
    });
  } else if (restoreFocus) {
    toggle.focus();
  }
}

function syncSidebarCollapsed(collapsed = state.sidebarCollapsed) {
  const button = document.getElementById('sidebar-collapse');
  setSidebarCollapsed(collapsed);
  document.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  if (!button) return;
  button.dataset.i18n = state.sidebarCollapsed ? 'expandNavigation' : 'collapseNavigation';
  button.setAttribute('aria-expanded', String(!state.sidebarCollapsed));
  button.setAttribute('aria-pressed', String(state.sidebarCollapsed));
  button.setAttribute('aria-label', state.sidebarCollapsed ? t('expandNavigation') : t('collapseNavigation'));
  button.title = state.sidebarCollapsed ? t('expandNavigation') : t('collapseNavigation');
}

function copyWithLegacyFallback(text) {
  const field = document.createElement('textarea');
  field.name = 'copy-buffer';
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset:auto auto 0 -9999px;opacity:0';
  document.body.append(field);
  field.select();
  field.setSelectionRange(0, field.value.length);
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
  }
}

async function copyAdlcPrompt(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Older browsers and denied Clipboard API permissions can still support
      // the user-gesture-based copy command below.
    }
  }
  return copyWithLegacyFallback(text);
}

function initShellInteractions() {
  const toggle = document.getElementById('sidebar-toggle');
  const backdrop = document.getElementById('sidebar-backdrop');
  const sidebar = document.getElementById('app-sidebar');
  const collapse = document.getElementById('sidebar-collapse');
  const navigation = document.getElementById('tabs');
  const skipLink = document.querySelector('.skip-link');
  const footer = document.getElementById('app-footer');
  const compactLayout = window.matchMedia('(max-width: 900px)');

  // Keep fixed status toasts above the responsive footer. Its height changes
  // when the legal and assistant groups stack, so a static offset would cover
  // controls on narrow screens.
  const syncFooterHeight = () => {
    if (!footer) return;
    const height = Math.ceil(footer.getBoundingClientRect().height);
    document.documentElement.style.setProperty('--app-footer-height', `${height}px`);
  };
  syncFooterHeight();
  if (footer && typeof ResizeObserver === 'function') {
    footerResizeObserver?.disconnect();
    footerResizeObserver = new ResizeObserver(syncFooterHeight);
    footerResizeObserver.observe(footer);
  } else {
    window.addEventListener('resize', syncFooterHeight);
  }

  // The footer nav groups collapse via <details> only on small screens; a
  // closed state carried into desktop width would hide links the CSS cannot
  // reveal, so force them open above the breakpoint.
  const wideFooter = window.matchMedia('(min-width: 781px)');
  const forceOpenFooterGroups = () => {
    if (!wideFooter.matches) return;
    document.querySelectorAll('#app-footer .footer-nav-group:not([open])').forEach((group) => { group.open = true; });
  };
  forceOpenFooterGroups();
  wideFooter.addEventListener('change', forceOpenFooterGroups);

  toggle?.addEventListener('click', () => syncSidebar(!state.sidebarOpen, { restoreFocus: state.sidebarOpen }));
  collapse?.addEventListener('click', () => syncSidebarCollapsed(!state.sidebarCollapsed));
  backdrop?.addEventListener('click', () => syncSidebar(false, { restoreFocus: true }));
  navigation?.addEventListener('click', (event) => {
    if (event.target.closest('a[data-route]') && compactLayout.matches) syncSidebar(false);
  });
  const prepareNavigationTarget = (event) => {
    const name = event.target.closest('a[data-route]')?.dataset.route;
    if (name && routes[name]) routes[name].load().catch(() => {});
  };
  navigation?.addEventListener('pointerover', prepareNavigationTarget);
  navigation?.addEventListener('focusin', prepareNavigationTarget);
  skipLink?.addEventListener('click', (event) => {
    event.preventDefault();
    document.getElementById('view')?.focus({ preventScroll: true });
  });
  document.addEventListener('click', (event) => {
    const link = event.target.closest('[data-ai-assistant]');
    if (!link) return;
    const prompt = link.closest('.adlc-ai-links')?.querySelector('[data-adlc-ai-prompt]')?.textContent?.trim();
    if (!prompt) return;
    copyAdlcPrompt(prompt).then((copied) => {
      if (copied) toast(`Searching ADLC on ${link.dataset.aiAssistant}. A fuller prompt is copied to your clipboard.`, 'ok');
      else toast(`Searching ADLC on ${link.dataset.aiAssistant}. Copy the prompt from the ADLC source page.`, 'error');
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.sidebarOpen) syncSidebar(false, { restoreFocus: true });
    if (event.key === 'Escape') {
      const account = document.querySelector('.account-context[open]');
      if (account) {
        account.removeAttribute('open');
        account.querySelector('summary')?.focus();
      }
    }
  });
  document.addEventListener('click', (event) => {
    const account = document.querySelector('.account-context[open]');
    if (account && !account.contains(event.target)) account.removeAttribute('open');
  });

  const closeAtBreakpoint = (event) => {
    const focusMovesOutside = Boolean(event.matches && sidebar?.contains(document.activeElement));
    syncSidebar(false, { restoreFocus: focusMovesOutside });
  };
  compactLayout.addEventListener?.('change', closeAtBreakpoint);
}

async function refreshConnection() {
  const conn = document.getElementById('conn');
  const text = document.getElementById('conn-text');
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), CONNECTION_TIMEOUT_MS);
  try {
    const settings = await api.getSettings({ signal: controller.signal });
    // Existing live Projects/Board/Business APIs remain Linear-backed. The
    // additional Jira/Asana connector choices are stored for planning-tool
    // routing, while local Agent/Calls/Traces never require any tracker key.
    state.hasKey = Boolean(settings.hasKey);
    state.planningConfigured = Boolean(settings.planningConfigured || settings.hasKey);
    state.planningProvider = settings.planningProvider || 'linear';
    state.connectionValid = true;
    if (!state.planningConfigured) {
      conn.className = 'conn';
      text.dataset.i18n = 'setupNeeded';
      text.textContent = t('setupNeeded');
      return;
    }
    // The legacy validation endpoint is Linear-specific. Other planning
    // providers are already represented by the normalized settings status.
    // validate() now returns 200 { ok:false } for a rejected key (not a 401),
    // so a bad key surfaces as "needs attention" without a console error.
    if (!settings.planningProvider || settings.planningProvider === 'linear') {
      const result = await api.validate({ signal: controller.signal });
      if (result && result.ok === false) {
        state.connectionValid = false;
        conn.className = 'conn bad';
        text.dataset.i18n = 'needsAttention';
        text.textContent = t('needsAttention');
        return;
      }
    }
    conn.className = 'conn ok';
    if (settings.planningProvider) {
      delete text.dataset.i18n;
      text.textContent = `${settings.planningProvider[0].toUpperCase()}${settings.planningProvider.slice(1)} ${settings.planningProvider === 'linear' ? 'connected' : 'configured'}`;
    } else {
      text.dataset.i18n = 'connected';
      text.textContent = t('connected');
    }
  } catch (err) {
    conn.className = 'conn bad';
    text.dataset.i18n = 'needsAttention';
    text.textContent = t('needsAttention');
  } finally {
    window.clearTimeout(timeout);
  }
}

// Show the currently assumed role in the top toolbar.
async function refreshRole() {
  const chip = document.getElementById('assumed-role');
  if (!chip) return;
  try {
    const { assumedRole } = await api.getAssumedRole();
    if (assumedRole) {
      chip.hidden = false;
      chip.replaceChildren(
        el('span', { class: 'avatar sm' }, (assumedRole.name || '?').slice(0, 2).toUpperCase()),
        el('span', { dataset: { userContent: 'true' } }, t('actingAs', 'Acting as {name}', { name: assumedRole.name }))
      );
    } else {
      chip.hidden = true;
      chip.replaceChildren();
    }
  } catch (err) {
    chip.hidden = true;
  }
}

let renderEpoch = 0;

function freshView({ reuseInitialAgent = false } = {}) {
  const previous = document.getElementById('view');
  if (reuseInitialAgent && previous?.hasAttribute('data-initial-agent-view')) return previous;
  // Every path that discards #view goes through here, so this is the one place a mounted app
  // can be released: the fleet microfrontend keeps streams and observers alive until it is
  // unmounted, and an orphaned root would keep them running against a pane nobody can see.
  for (const entry of Object.values(routes)) entry.dispose();
  const view = document.createElement('main');
  view.id = 'view';
  view.className = 'view';
  view.tabIndex = -1;
  previous.replaceWith(view);
  return view;
}

function setAuthenticationLocked(locked, { collapse = true } = {}) {
  // `collapse` is the geometry half — hide the rail, reflow the topbar. A gate that
  // only waits for the session to restore must not pay for it: the shell would move
  // twice (in, then back out) around a restore that takes most of the first paint
  // budget. Inert without the reflow keeps the visitor's place in the page.
  document.body.classList.toggle('auth-locked', locked && collapse);
  const sidebar = document.getElementById('app-sidebar');
  const toggle = document.getElementById('sidebar-toggle');
  if (sidebar) sidebar.inert = locked;
  if (toggle) toggle.disabled = locked;
  if (!locked) syncSidebar(false);
}

async function beginSignIn() {
  try {
    await signIn();
  } catch (error) {
    expireAuthentication(error.message);
    renderAuthControl();
    renderAuthenticationGate({ error: error.message });
  }
}

async function beginMicrosoftSignIn() {
  try {
    await signInWithMicrosoft();
  } catch (error) {
    expireAuthentication(error.message);
    renderAuthControl();
    renderAuthenticationGate({ error: error.message });
  }
}

// Ordered sign-in buttons for the signed-out surfaces. Google first when
// enabled, Microsoft second; if neither flag is on (config predating the
// flags) fall back to a single Google button so a card is never actionless.
// `primary` selects the full-page gate variant (labels + the leading button
// styled `primary`) vs the compact toolbar variant.
function authProviderButtons({ primary = false } = {}) {
  const providers = getAuthProviders();
  const entries = [];
  if (providers.google || !providers.microsoft) {
    entries.push({ provider: 'google', onclick: beginSignIn, i18n: primary ? 'continueWithGoogle' : 'signIn' });
  }
  if (providers.microsoft) {
    entries.push({ provider: 'microsoft', onclick: beginMicrosoftSignIn, i18n: primary ? 'continueWithMicrosoft' : 'signInWithMicrosoft' });
  }
  const base = primary ? 'auth-continue' : 'auth-sign-in';
  return entries.map((entry, index) => {
    const classes = [base];
    if (primary && index === 0) classes.unshift('primary'); // first provider is the primary CTA
    if (entry.provider === 'microsoft') classes.push('microsoft');
    return el('button', {
      class: classes.join(' '), type: 'button', onclick: entry.onclick, dataset: { i18n: entry.i18n },
    }, t(entry.i18n));
  });
}

async function beginSignOut() {
  try {
    await signOut();
  } catch (error) {
    expireAuthentication(error.message);
    renderAuthControl();
    renderAuthenticationGate({ error: error.message });
  }
}

function renderAuthControl() {
  // The topbar control and the guest banner answer the same question — what is
  // this session — and every caller of this function is a moment where that
  // changed. Painting them together is what keeps them from disagreeing.
  renderGuestBanner();
  const host = document.getElementById('auth-control');
  if (!host) return;
  const languageHost = document.getElementById('language-control');
  const topbarActions = document.querySelector('.topbar-actions');
  const theme = document.getElementById('theme-toggle');
  const session = getAuthenticationState();
  host.replaceChildren();
  host.hidden = !session.enabled;
  if (!session.enabled) {
    if (languageHost && topbarActions) topbarActions.insertBefore(languageHost, theme);
    renderLanguageControl();
    return;
  }

  if (!session.authenticated || !session.user) {
    host.append(...authProviderButtons({ primary: false }));
    if (languageHost && topbarActions) topbarActions.insertBefore(languageHost, theme);
    renderLanguageControl();
    return;
  }

  const context = getWorkspaceContext();
  const organization = activeWorkspaceOrganization(context);
  const project = activeWorkspaceProject(context);
  const label = context.user?.fullName || session.user.name || session.user.email || t('signedInUser');
  const email = context.user?.email || session.user.email || '';
  const contextLabel = [organization?.name, project?.name].filter(Boolean).join(' · ') || email;
  const account = el('details', { class: 'account-context' });
  const trigger = el('summary', {
    class: 'account-context-trigger auth-user',
    title: t('accountAndContext'),
    'aria-label': t('accountAndContext'),
  }, [
    el('span', { class: 'avatar sm', 'aria-hidden': 'true' }, initials(label)),
    el('span', { class: 'auth-user-copy' }, [
      el('strong', { dataset: { userContent: 'true' } }, label),
      el('small', { dataset: { userContent: 'true' } }, contextLabel || t('accountAndContext')),
    ]),
    el('span', { class: 'account-context-chevron', 'aria-hidden': 'true' }, '⌄'),
  ]);
  const persona = context.user?.persona || '';
  const personaBadge = persona
    ? el('span', { class: 'badge', title: 'Your self-declared role' },
        persona.charAt(0) + persona.slice(1).toLowerCase().replace('_', ' '))
    : null;
  const panel = el('div', { class: 'account-context-panel' });
  panel.append(el('div', { class: 'account-context-identity' }, [
    el('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(label)),
    el('span', { class: 'account-context-identity-copy' }, [
      el('strong', { dataset: { userContent: 'true' } }, label),
      email ? el('small', { dataset: { userContent: 'true' } }, email) : null,
      personaBadge,
    ]),
  ]));

  if (context.status === 'error') {
    panel.append(el('p', {
      class: 'account-context-note',
      role: 'status',
      dataset: { i18n: 'contextUnavailable' },
    }, t('contextUnavailable')));
  } else {
    const organizationSelect = el('select', {
      id: 'account-organization-select',
      disabled: context.organizations.length === 0,
      'aria-label': t('organization'),
    });
    if (!context.organizations.length) {
      organizationSelect.append(el('option', { value: '', selected: true }, t('noOrganization')));
    } else {
      // Sub-org awareness: when an org's parent is also one the user belongs to,
      // label it as a sub-org so the hierarchy is legible in the flat picker.
      const namesById = new Map(context.organizations.map((o) => [o.id, o.name]));
      for (const item of context.organizations) {
        const parentName = item.parentOrgId ? namesById.get(item.parentOrgId) : '';
        const optionLabel = parentName ? `${item.name} — sub-org of ${parentName}` : item.name;
        organizationSelect.append(el('option', {
          value: item.id,
          selected: item.id === context.organizationId,
          dataset: { userContent: 'true' },
        }, optionLabel));
      }
    }
    organizationSelect.addEventListener('change', () => {
      if (!changeWorkspaceOrganization(organizationSelect.value)) return;
      panel.setAttribute('aria-busy', 'true');
      organizationSelect.disabled = true;
      announceSwitch(panel, organizationSelect);
      // The request context is ALREADY the new organization's — every header from
      // here says so — while this page still holds the previous one's conversation,
      // jobs, stream and filter. Clear those before the reload so a timer or SSE
      // callback in that window cannot paint tenant A's data behind tenant B's
      // headers. The reload stays: a view without an invalidate() keeps state no
      // caller can reach, so in-place switching is not yet safe to rely on.
      reloadWorkspace();
    });

    const projects = organization?.projects || [];
    const projectSelect = el('select', {
      id: 'account-project-select',
      disabled: projects.length === 0,
      'aria-label': t('softwareFactoryProject'),
    });
    if (!projects.length) {
      projectSelect.append(el('option', { value: '', selected: true }, t('noSoftwareFactoryProject')));
    } else {
      for (const item of projects) {
        projectSelect.append(el('option', {
          value: item.id,
          selected: item.id === context.projectId,
          dataset: { userContent: 'true' },
        }, item.name));
      }
    }
    projectSelect.addEventListener('change', () => {
      const nextProjectId = projectSelect.value;
      const chosen = projects.find((p) => p.id === nextProjectId);
      if (nextProjectId) {
        setCurrentProject(nextProjectId, chosen?.name || '');
      }
      if (!changeWorkspaceProject(nextProjectId)) return;
      panel.setAttribute('aria-busy', 'true');
      projectSelect.disabled = true;
      announceSwitch(panel, projectSelect);
      // Same reason as the organization switch: the headers moved to the new
      // context first, so the caches have to go before the page does.
      reloadWorkspace();
    });

    const orgTags = (organization?.tags || []).map((tag) =>
      el('span', { class: 'badge sm', dataset: { userContent: 'true' } }, tag.name || tag)
    );
    const projectTags = (project?.tags || []).map((tag) =>
      el('span', { class: 'badge sm', dataset: { userContent: 'true' } }, tag.name || tag)
    );

    panel.append(
      el('label', { class: 'account-context-field', for: 'account-organization-select' }, [
        el('div', { class: 'account-context-field-header' }, [
          el('span', { dataset: { i18n: 'organization' } }, t('organization')),
          ...(orgTags.length ? [el('div', { class: 'account-context-tags' }, orgTags)] : []),
        ]),
        organizationSelect,
      ]),
      el('label', { class: 'account-context-field', for: 'account-project-select' }, [
        el('div', { class: 'account-context-field-header' }, [
          el('span', { dataset: { i18n: 'softwareFactoryProject' } }, t('softwareFactoryProject')),
          ...(projectTags.length ? [el('div', { class: 'account-context-tags' }, projectTags)] : []),
        ]),
        projectSelect,
      ]),
      // Which tenant a mutation lands in has to be readable, not inferred: the
      // selects show what is SELECTED, which after a rejected or half-applied
      // switch is not necessarily what the next request will carry.
      el('p', { class: 'account-context-note', role: 'status' },
        t('contextAppliesTo', 'New work is filed under')
        + ` ${organization?.name || t('contextNoOrganization', 'no organization')}`
        + (project?.name ? ` / ${project.name}` : '')),
    );
  }

  if (languageHost) {
    panel.append(el('label', { class: 'account-context-field', for: 'language-select' }, [
      el('span', { dataset: { i18n: 'language' } }, t('language')),
      languageHost,
    ]));
  }
  panel.append(el('button', {
    class: 'auth-sign-out account-context-sign-out',
    type: 'button',
    onclick: beginSignOut,
    dataset: { i18n: 'signOut' },
  }, t('signOut')));
  account.append(trigger, panel);
  host.append(account);
  renderLanguageControl();
}

function guestBannerStorage() {
  try {
    return window.sessionStorage;
  } catch (_) {
    // Private-mode storage cannot hold a dismissal, so the message stays up.
    return null;
  }
}

// The terms prompt, and the notice that outlives it.
//
// `eulaDeclined` is per-visit, not per-device: an explicit "not now" stops the
// modal reopening on every navigation, while the toolbar notice stays as long as
// the server keeps refusing the account. A mid-action 403 force-opens it again,
// because at that moment the refusal has an answer the user needs to see.
let eulaDeclined = false;
let eulaPrompt = null;

function closeEulaPrompt() {
  eulaPrompt?.close?.();
  eulaPrompt = null;
}

function promptEula({ force = false } = {}) {
  const session = getAuthenticationState();
  if (!isEulaBlocked(session)) {
    closeEulaPrompt();
    return false;
  }
  if (eulaPrompt) return true;
  if (!force && !shouldOpenEulaModal(session, { declined: eulaDeclined })) return false;
  eulaPrompt = openEulaModal({
    session,
    onAccept: async () => {
      try {
        await recordEulaChoice('accepted');
        // The accept path reloads; this is the only place the modal may close on
        // success, so a rejected write leaves it open and answerable.
        closeEulaPrompt();
      } catch (error) {
        eulaPrompt = null;
        toast(error?.message || 'Your acceptance could not be saved. Try again.', 'err');
      }
    },
    onDecline: async () => {
      eulaPrompt = null;
      eulaDeclined = true;
      renderGuestBanner();
      try {
        await recordEulaChoice('rejected');
      } catch (_) {
        /* the record is best-effort; the gate is the absence of an acceptance */
      }
    },
  });
  return true;
}

// A guest is already inside the workspace, not outside it: the gateway answers a
// missing or invalid token with the public permissions rather than a 401, so
// nothing refuses them and nothing tells them what they are missing. The toolbar
// buttons say "Sign in"; this says why anyone would want to.
//
// The same host carries the terms variant for a signed-in caller the gateway holds
// behind the agreement. There the message is not dismissible: the server keeps
// requiring acceptance, and a banner that could be hidden would advertise an out.
function renderGuestBanner() {
  const host = document.getElementById('guest-banner');
  if (!host) return;
  const session = getAuthenticationState();
  const variant = shellNoticeVariant(session);
  const storage = guestBannerStorage();
  if (!variant || (variant === 'guest' && guestBannerDismissed(storage))) {
    host.hidden = true;
    host.className = 'guest-banner';
    host.setAttribute('role', 'note');
    host.replaceChildren();
    return;
  }
  host.hidden = false;

  if (variant === 'terms') {
    host.className = 'guest-banner terms-banner';
    host.setAttribute('role', 'alert');
    host.replaceChildren(
      el('p', {
        class: 'guest-banner-copy',
        dataset: { i18n: 'eulaToolbarTitle', i18nAttr: 'title' },
        title: t('eulaToolbarTitle', 'Your account is signed in but held at read-only access until you accept the End User License Agreement.'),
      }, [
        el('span', { class: 'guest-banner-dot', 'aria-hidden': 'true' }),
        el('strong', { dataset: { i18n: 'eulaToolbarHeading' } }, t('eulaToolbarHeading', 'Accept the End User License Agreement')),
        el('span', { class: 'guest-banner-short', dataset: { i18n: 'eulaToolbarShort' } }, t('eulaToolbarShort', 'read-only until you accept')),
      ]),
      el('div', { class: 'guest-banner-actions' }, [
        el('button', {
          class: 'auth-continue primary eula-toolbar-accept',
          type: 'button',
          dataset: { i18n: 'eulaToolbarAction' },
          onclick: () => promptEula({ force: true }),
        }, t('eulaToolbarAction', 'Review and accept')),
        el('button', {
          class: 'guest-banner-dismiss',
          type: 'button',
          dataset: { i18n: 'signOut' },
          onclick: () => { void beginSignOut(); },
        }, t('signOut', 'Sign out')),
      ]),
    );
    return;
  }

  host.className = 'guest-banner';
  host.setAttribute('role', 'note');
  host.replaceChildren(
    el('p', {
      class: 'guest-banner-copy',
      dataset: { i18n: 'guestBannerBody', i18nAttr: 'title' },
      title: t('guestBannerBody', 'This workspace is read-only and nothing is saved: the Agent answers without an organization behind it. Sign in to run work in your own organizations and projects.'),
    }, [
      el('span', { class: 'guest-banner-dot', 'aria-hidden': 'true' }),
      el('strong', { dataset: { i18n: 'guestBannerTitle' } }, t('guestBannerTitle', "You're browsing as a guest")),
      el('span', { class: 'guest-banner-short', dataset: { i18n: 'guestBannerShort' } }, t('guestBannerShort', 'read-only, nothing is saved')),
    ]),
    el('div', { class: 'guest-banner-actions' }, [
      ...authProviderButtons({ primary: true }),
      el('button', {
        class: 'guest-banner-dismiss',
        type: 'button',
        dataset: { i18n: 'guestBannerDismiss' },
        onclick: () => {
          dismissGuestBanner(storage);
          renderGuestBanner();
        },
      }, t('guestBannerDismiss', 'Dismiss')),
    ]),
  );
}

function renderAuthenticationGate({ loading = false, error = '', collapse = true } = {}) {
  const session = getAuthenticationState();
  const view = freshView();
  setAuthenticationLocked(true, { collapse });
  document.body.dataset.route = 'authentication';
  document.title = `${t('authentication')} | ${ADLC_BRAND_TITLE}`;
  view.className = 'view view-standard auth-view';
  view.setAttribute('aria-label', t('authentication'));
  view.setAttribute('aria-busy', String(loading));

  const routeEyebrow = document.getElementById('route-eyebrow');
  const routeTitle = document.getElementById('route-title');
  routeEyebrow.dataset.i18n = 'security';
  routeTitle.dataset.i18n = 'authentication';
  routeEyebrow.textContent = t('security');
  routeTitle.textContent = t('authentication');

  const actions = [];
  if (loading) {
    actions.push(el('div', { class: 'auth-progress', role: 'status' }, [
      el('span', { class: 'auth-spinner', 'aria-hidden': 'true' }),
      el('span', { dataset: { i18n: 'authLoading' } }, t('authLoading')),
    ]));
  } else {
    const configurationFailed = Boolean(error && !session.enabled);
    if (configurationFailed) {
      actions.push(el('button', {
        class: 'primary auth-continue',
        type: 'button',
        onclick: () => window.location.reload(),
        dataset: { i18n: 'retry' },
      }, t('retry')));
    } else {
      actions.push(...authProviderButtons({ primary: true }));
    }
  }

  const details = el('details', { class: 'auth-details' }, [
    el('summary', { dataset: { i18n: 'whySignIn' } }, t('whySignIn')),
    el('p', { dataset: { i18n: 'authDetails' } }, t('authDetails')),
  ]);
  if (error) {
    details.append(
      el('p', { class: 'auth-technical-label', dataset: { i18n: 'details' } }, t('details')),
      el('code', { dataset: { i18nSkip: 'true', userContent: 'true' } }, error)
    );
  }

  view.append(el('section', { class: 'auth-card', 'aria-labelledby': 'auth-title' }, [
    el('span', { class: 'auth-badge', dataset: { i18n: 'protectedWorkspace' } }, t('protectedWorkspace')),
    el('h1', { id: 'auth-title', dataset: { i18n: loading ? 'authLoadingTitle' : 'authTitle' } },
      t(loading ? 'authLoadingTitle' : 'authTitle')),
    el('p', { class: 'auth-copy', dataset: { i18n: 'authDescription' } }, t('authDescription')),
    error ? el('div', { class: 'error-banner', role: 'alert', dataset: { i18n: 'authenticationFailed' } },
      t('authenticationFailed')) : null,
    el('div', { class: 'auth-actions' }, actions),
    details,
  ]));
  localize(view);
}

// A gated route reached without permission: prompt sign-in (public) or explain
// the missing role (signed in). The shell stays interactive so the visitor can
// navigate back to what they can access.
function renderSignInRequired(name) {
  const view = freshView();
  syncShell(name, view);
  syncSidebar(false);
  view.className = 'view view-standard';
  // When a session was dropped mid-use (token rejected → software-factory:auth-required),
  // expireAuthentication() records why, so the panel explains "session expired"
  // instead of the generic prompt an anonymous visitor sees.
  const { error: sessionError } = getAuthenticationState();
  const actions = [
    ...authProviderButtons({ primary: true }),
    // Honor "guide the user to Settings" — a secondary path to review
    // credentials once signed back in (matches the app-wide #/settings CTA).
    el('a', { class: 'btn', href: '#/settings' }, 'Open Settings'),
  ];
  view.append(el('section', { class: 'auth-card', 'aria-labelledby': 'auth-title' }, [
    el('span', { class: 'auth-badge' }, t('protectedWorkspace')),
    el('h1', { id: 'auth-title' }, t('signInRequiredTitle', 'Sign in to continue')),
    el('p', { class: 'auth-copy' }, sessionError || t('signInRequiredBody', 'Sign in to open this area.')),
    el('div', { class: 'auth-actions' }, actions),
  ]));
  localize(view);
}

function renderAccessDenied(name) {
  const view = freshView();
  syncShell(name, view);
  syncSidebar(false);
  view.className = 'view view-standard';
  view.append(el('div', { class: 'empty' }, [
    el('span', { class: 'empty-mark', 'aria-hidden': 'true' }, '⛔'),
    el('h2', {}, t('noAccessTitle', 'You do not have access')),
    el('p', { class: 'muted' }, t('noAccessBody', 'Your role does not permit this area. Ask an administrator for access.')),
    el('a', { class: 'btn primary', href: `#/${DEFAULT_PUBLIC_ROUTE}` }, t('backToWorkspace', 'Back to workspace')),
  ]));
  localize(view);
}

function renderComingSoon(name) {
  const view = freshView();
  syncShell(name, view);
  syncSidebar(false);
  view.className = 'view view-standard';
  view.append(el('div', { class: 'empty' }, [
    el('span', { class: 'empty-mark', 'aria-hidden': 'true' }, '🚧'),
    el('h2', {}, t('comingSoonTitle', 'Coming soon')),
    el('p', { class: 'muted' }, t('comingSoonBody', 'This area has not been released yet.')),
    el('a', { class: 'btn primary', href: `#/${DEFAULT_PUBLIC_ROUTE}` }, t('backToWorkspace', 'Back to workspace')),
  ]));
  localize(view);
}

async function render({ focus = false } = {}) {
  const session = getAuthenticationState();
  const permissions = session.permissions || {};
  applyMenuPermissions(session);
  setAuthenticationLocked(false);
  const epoch = ++renderEpoch;
  let name = currentRoute();

  // An authenticated account can exist before its first organization. Land it
  // directly on the real onboarding surface so no workspace renderer gets a
  // chance to issue organization-scoped REST or SSE requests. Invitation links
  // remain reachable because accepting one is the other way out of this state.
  // A terms-blocked caller is excluded: the gateway answers their /api/org/me/context
  // with 403 EULA_REQUIRED, so the org picker could only fail — the prompt is their
  // next step, not a workspace selection.
  if (organizationContextRequired(session) && !isEulaBlocked(session) && !ORGANIZATION_OPTIONAL_ROUTES.has(name)) {
    name = 'organization';
    window.history.replaceState(null, '', '#/organization');
  }

  // Per-route authorization (mirrors the gateway). No permission → sign-in
  // prompt for public visitors, access-denied for signed-in users.
  if (name === 'invite' && !session.authenticated) {
    renderSignInRequired(name);
    return;
  }
  if (!canAccessRoute(session, name)) {
    if (!session.authenticated) renderSignInRequired(name);
    else renderAccessDenied(name);
    return;
  }

  // Unreleased pages (permissions.js TO_BE_RELEASED_ROUTES) render a coming-soon
  // panel unless the request opted in with `x-ai-fleet-to-bereleased: true`.
  // Exception: the forced no-organization landing above must stay usable, or a
  // new user could never create or join an organization.
  if (toBeReleasedBlocked(session, name) && !(name === 'organization' && organizationContextRequired(session))) {
    renderComingSoon(name);
    return;
  }

  const view = freshView({ reuseInitialAgent: name === 'agent' });
  syncShell(name, view);
  syncSidebar(false);
  view.setAttribute('aria-busy', 'true');
  if (focus) view.focus({ preventScroll: true });

  // Keep connection-dependent routes useful by explaining the single next step.
  // Fires when no key is configured OR the configured Linear key was rejected —
  // both mean "no usable live connection", so guide to Settings rather than
  // firing project/board/issue calls that would 401 into the console.
  const keyRejected = state.hasKey && state.connectionValid === false;
  if (session.authenticated && connectionRoutes.has(name) && (!state.hasKey || keyRejected)) {
    const selectedElsewhere = state.planningConfigured && state.planningProvider !== 'linear';
    const heading = keyRejected
      ? 'Reconnect your planning workspace'
      : (selectedElsewhere ? `${capitalize(state.planningProvider)} is configured` : 'Connect your planning workspace');
    const body = keyRejected
      ? 'Linear rejected the saved API key. Update it in Settings, then come back here to load live projects and issues.'
      : (selectedElsewhere
        ? 'This live project and board view currently reads Linear. Add a Linear key as well, or use the local Agent, Call, and Trace workspaces.'
        : 'Add a Linear key in Settings, then come back here to load live projects and issues.');
    view.append(
      el('div', { class: 'empty connection-empty' }, [
        el('span', { class: 'empty-mark', 'aria-hidden': 'true' }, '✦'),
        el('h2', {}, heading),
        el('p', { class: 'muted' }, body),
        el('a', { class: 'btn primary', href: '#/settings' }, 'Open Settings'),
      ])
    );
    view.setAttribute('aria-busy', 'false');
    if (focus) view.focus({ preventScroll: true });
    return;
  }

  try {
    // Proactively mint a fresh token before an authenticated view fires its
    // initial data batch, so a token that expired while the tab sat idle does
    // not produce a burst of 401s. No-op for anonymous/disabled; fail-open.
    // A terms-blocked session is skipped too: the mint is tenant-scoped and would
    // answer 403 EULA_REQUIRED, which is the prompt re-opening itself.
    if (session.authenticated && !isEulaBlocked(session)) await ensureFreshToken();
    const renderer = await routes[name].load();
    if (epoch !== renderEpoch || !view.isConnected) return;
    await renderer(view);
  } catch (err) {
    if (epoch === renderEpoch && view.isConnected) {
      view.replaceChildren(el('div', { class: 'error-banner' }, err.message || 'This view could not be loaded.'));
    }
  } finally {
    if (epoch !== renderEpoch || !view.isConnected) return;
    view.removeAttribute('data-initial-agent-view');
    view.setAttribute('aria-busy', 'false');
    localize(view);
    if (focus) view.focus({ preventScroll: true });
  }
}

function capitalize(value) {
  const text = String(value || '');
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : '';
}

function scheduleOneTap() {
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    window.removeEventListener('pointerdown', start);
    window.removeEventListener('keydown', start);
    const prompt = () => promptOneTap().catch(() => {});
    if ('requestIdleCallback' in window) window.requestIdleCallback(prompt, { timeout: 2_000 });
    else prompt();
  };
  // Google Identity Services is large and optional. Wait for real visitor
  // intent so it cannot enter the initial network/CPU trace; the explicit
  // provider buttons remain available before any interaction.
  window.addEventListener('pointerdown', start, { passive: true });
  window.addEventListener('keydown', start);
}

window.addEventListener('hashchange', () => render({ focus: true }));
window.addEventListener('DOMContentLoaded', async () => {
  hydrateIcons();
  initThemeToggle(document.getElementById('theme-toggle'));
  initCookiePreferences();
  initShellInteractions();
  syncSidebarCollapsed();

  // Start the public Agent route while authentication restores. The server-
  // rendered scaffold remains the LCP candidate and is hydrated in place once
  // the session is known. Legal routes render independently; other non-Agent
  // routes retain the explicit authentication status.
  const initialRoute = currentRoute();
  const initialAuthenticationIndependent = AUTHENTICATION_INDEPENDENT_ROUTES.has(initialRoute);
  const hasInitialAgentView = initialRoute === 'agent'
    && document.getElementById('view')?.hasAttribute('data-initial-agent-view');
  if (initialRoute === 'agent') routes.agent.load().catch(() => {});
  if (initialAuthenticationIndependent) render().catch(() => {});
  // The restoring gate keeps the shell's geometry: a visitor who is about to be
  // allowed in (the read-only public session) must not watch the rail and topbar
  // collapse and then spring back open while the session is still being read.
  else if (!hasInitialAgentView) renderAuthenticationGate({ loading: true, collapse: false });

  // Apply the saved/default locale immediately. Network-backed locale discovery
  // is optional and starts only after the first useful route has completed.
  const initialI18n = initializeI18n({ discover: false }).catch(() => null);
  let session;
  try {
    session = await initializeAuthentication();
  } catch (error) {
    // Hard configuration failure (Firebase web config unreachable) — show the
    // retry gate for application routes. Public legal documents remain usable.
    await initialI18n;
    renderAuthControl();
    let failedRoute = currentRoute();
    if (AUTHENTICATION_INDEPENDENT_ROUTES.has(failedRoute)) {
      // Hash navigation can happen while configuration is pending. Mount the
      // current legal route if necessary, then retain that exact view and mark
      // its analytics identity anonymous now that restoration has failed.
      if (document.body.dataset.route !== failedRoute) await render();
      failedRoute = currentRoute();
      const view = document.getElementById('view');
      if (
        AUTHENTICATION_INDEPENDENT_ROUTES.has(failedRoute)
        && document.body.dataset.route === failedRoute
        && view
      ) {
        syncShell(failedRoute, view, { analyticsIdentity: { authenticated: false } });
        syncSidebar(false);
        return;
      }
    }
    renderAuthenticationGate({ error: error.message });
    return;
  }
  await initialI18n;
  renderAuthControl();

  // Public visitors AND signed-in users both get a first paint; render() applies
  // per-route authorization (public → read-only Agent workspace). Optional
  // connection/role discovery runs only when the session holds the permission.
  const readiness = Promise.allSettled([
    maybeRefreshConnection(session),
    maybeRefreshRole(session),
  ]);
  const activeRoute = currentRoute();
  const activeView = document.getElementById('view');
  if (
    AUTHENTICATION_INDEPENDENT_ROUTES.has(activeRoute)
    && document.body.dataset.route === activeRoute
    && activeView
  ) {
    // Legal content may already be painted (and scrolled/focused) while auth
    // restores. Preserve its DOM and fetch; only reconcile shell permissions
    // and emit the now-authoritative analytics identity.
    applyMenuPermissions(session);
    setAuthenticationLocked(false);
    syncShell(activeRoute, activeView);
    syncSidebar(false);
  } else {
    await render();
  }

  // The terms gate belongs to the session, so it is answered before anything else
  // on the page can be: opened right after the first real paint, while the
  // blocking dialog keeps the shell behind it unreachable. It is deliberately the
  // last step of the boot sequence so a configuration failure above still shows its
  // own retry gate, and no view renders underneath a modal nobody asked for.
  if (isEulaBlocked(session)) promptEula();

  // Suggestions can refine the already-usable language control in the
  // background when the i18n module provides the refresh hook.
  if (typeof i18n.refreshLocaleSuggestions === 'function') {
    i18n.refreshLocaleSuggestions().catch(() => {});
  }

  // One Tap is intentionally absent from the critical route and starts only
  // after visitor interaction, using an idle slice when the browser has one.
  if (session.enabled && !session.authenticated) scheduleOneTap();

  await readiness;
  if (session.authenticated && connectionRoutes.has(currentRoute())) await render();

  // Signed-in users get global notifications (e.g. billing threshold alerts) over
  // one workspace SSE stream, on any route. Best-effort; anonymous visitors have
  // no org to bill so it is skipped for them. Off unless the session opted in
  // (see request-context.js NOTIFICATIONS_HEADER) — an always-open stream keeps
  // the gateway's Cloud Run instance billed continuously even with no active work.
  if (session.authenticated && !isEulaBlocked(session) && !organizationContextRequired(session) && session.notificationsEnabled) initNotifications();

});

window.addEventListener('software-factory:locale-changed', async () => {
  const session = getAuthenticationState();
  renderAuthControl();
  applyMenuPermissions(session);
  const name = currentRoute();
  if (canAccessRoute(session, name)) {
    // Keep the in-view state; only refresh the shell chrome + labels.
    const view = document.getElementById('view');
    if (view) syncShell(name, view);
  } else {
    await render(); // re-render the sign-in / denied panel in the new locale
  }
  syncSidebarCollapsed();
  await Promise.all([maybeRefreshConnection(session), maybeRefreshRole(session)]);
  localize(document);
});

window.addEventListener('software-factory:auth-required', () => {
  const session = getAuthenticationState();
  // A connected tool can legitimately return 401 in local mode; only an
  // enabled application-auth session reacts to an app-auth failure.
  if (!session.enabled || !session.authenticated) return;
  // The session is gone, so the question the dialog asks no longer applies to it.
  closeEulaPrompt();
  // Every trigger of this event is an app-auth failure, so show the friendly,
  // localized "session expired" copy rather than the raw gateway string.
  expireAuthentication(t('sessionExpired'));
  renderAuthControl();
  // Drop back to the public surface: read-only Agent workspace, or a sign-in
  // prompt if the current route needs a role.
  render();
});

// A 403 EULA_REQUIRED from anywhere in the app means the action the caller just
// attempted is the one the agreement is holding. Re-open the prompt even after a
// declined one: here the refusal has a consequence the user needs to see, and the
// toolbar notice alone would not explain why their button did nothing.
window.addEventListener(EULA_REQUIRED_EVENT, () => {
  const session = getAuthenticationState();
  if (!isEulaBlocked(session)) return; // an older gateway: the 403 carries its own message
  eulaDeclined = false;
  renderGuestBanner();
  promptEula({ force: true });
});

// Allow views to request a connection re-check (e.g. after saving a key).
window.addEventListener('lm:connection-changed', async () => {
  const session = getAuthenticationState();
  await maybeRefreshConnection(session);
  await render();
});

// Update the toolbar when the assumed role changes (admin only).
window.addEventListener('lm:role-changed', () => {
  const session = getAuthenticationState();
  if (session.authenticated && permitted(session.permissions, 'settings', 'write')) refreshRole();
});
