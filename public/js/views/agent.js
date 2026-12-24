import { api, uploadToSignedUrl } from '../api.js';
import { el, clear, toast } from '../dom.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { agentPauseCopy, agentPauseInfo, agentPauseNotice, hasAgentPauseContract } from '../agent-pause.js';
import { state, setCurrentProject } from '../state.js';
import { getAuthenticationState, getFirebaseIdToken } from '../auth.js';
import { isEulaBlocked } from '../eula-gate.mjs';
import { activeWorkspaceOrganization, activeWorkspaceProject, getWorkspaceContext } from '../workspace-context.js';

/**
 * Whether this session is limited to the public surface. Two ways in: no identity,
 * or an identity the terms gate holds behind the agreement. The gateway answers both
 * with `PUBLIC_PERMISSIONS` (services/gateway/src/eula.js), so the view must treat
 * them the same way — otherwise a signed-in-but-unaccepted caller fires tenant reads
 * that each 403, and every one of those re-opens the prompt they just declined.
 */
function publicMode(session = getAuthenticationState()) {
  return !session.authenticated || isEulaBlocked(session);
}

let workspaceStream = null; // EventSource: global status/jobs/coder/gate feed (replaces polling)
let gateTimer = null; // display-only countdown tick for an awaiting approval gate (no fetch)
let activeGateId = null;
let gateHost = null; // rail host + result of the gate currently on screen (driven by SSE)
let gateResult = null;
let railState = { mode: 'setup', result: null };
let latestAgentStatus = null;
let latestJobs = [];
let latestCoderStatus = null;
// The durable pipeline run behind the OPEN conversation. Only its id is needed to
// read branch + pull request from GET /api/pipeline/runs/:runId, and the id comes
// from the start response or the conversation record — never from the model.
let pipelineRunId = null;
let pipelineRun = null; // last fetched { run, stages } for the Repository rail
let pipelineRunInFlight = null;
let pipelineRunError = null;
let pipelineRunRepoTabNew = false; // the rail badge, cleared when the tab is opened
let conversation = []; // in-memory entries for the ACTIVE thread (full routeResult fidelity)
let activeConversationId = null; // the open thread; null = unsaved "new" state (lazy-created on first send)
let bootstrapController = null; // aborts the one-shot route seed when navigation replaces this view
let renderGeneration = 0; // prevents a late response from painting into a newer Agent mount
let omniboxRouterPromise = null;
let secretScannerPromise = null;
const pauseSignatures = new WeakMap();
const CONVERSATION_ID = /^conv_[A-Za-z0-9_-]{1,64}$/;
const GATE_COUNTDOWN_TICK_MS = 1000; // refreshes only the countdown label; no network
const AGENT_BOOT_TIMEOUT_MS = 8000;

function loadOmniboxRouter() {
  if (!omniboxRouterPromise) omniboxRouterPromise = import('../omnibox-router.mjs');
  return omniboxRouterPromise;
}

function loadSecretScanner() {
  if (!secretScannerPromise) secretScannerPromise = import('../secret-scan.mjs');
  return secretScannerPromise;
}

function stopRefresh() {
  if (bootstrapController) {
    bootstrapController.abort();
    bootstrapController = null;
  }
  if (workspaceStream) {
    try { workspaceStream.close(); } catch (_) { /* already closed */ }
    workspaceStream = null;
  }
  stopGatePoll();
  stopLanePoll();
}

function stopGatePoll() {
  if (gateTimer) clearInterval(gateTimer);
  gateTimer = null;
  activeGateId = null;
  gateHost = null;
  gateResult = null;
}

/**
 * Drop every tenant-derived fact this view holds.
 *
 * The workspace stream is bound to the organization the token was minted for, and
 * the conversation, jobs and coverage rail are that organization's data; a switch
 * that does not reload the page must not repaint any of it from memory. Module-load
 * promises (omnibox router, secret scanner) stay: they are code, not tenant state.
 */
export function invalidate() {
  renderGeneration += 1;
  disposeChat();
  stopRefresh();
  latestAgentStatus = null;
  latestJobs = [];
  latestCoderStatus = null;
  conversation = [];
  activeConversationId = null;
  resetPipelineRun();
  resetLane();
  railState = { mode: 'setup', result: null };
  coverageCache = null;
  coverageInFlight = null;
  coverageFilter = 'all';
  // A workspace switch changes whose persona and which graphs the picker reads,
  // and a chosen agent from the previous tenant must not scope a message here.
  chatAgentsCache = null;
  chatAgentsInFlight = null;
  chatAgentsError = null;
  chosenChatAgent = null;
}

function agentRouteActive() {
  return location.hash === '#/agent' || location.hash.startsWith('#/agent/');
}

// ------------------------------------------------------------- fleet chat mount
//
// `#/agent/conv_…` can hand its conversation pane to the fleet app instead of painting this view's
// own omnibox transcript. The reason for a mount rather than a rewrite here: the transcript, the
// composer, the interrupt cards, the A2UI surfaces and the Context Inspector already exist ONCE in
// fleet-local/apps/spa, with the panel's guarantees asserted there (docs/CONTEXT_INSPECTOR.md). A
// second implementation on this side would be a second thing to keep honest about null-versus-zero
// tokens, and the whole point of the panel is that there is one read of those numbers.
//
// What stays the platform's: the thread rail, the toolbar, the pause notices, the workspace SSE feed
// and every rail in the details column. Those read the tenant's runs and its pipeline, not the
// transcript, and the Repository rail in particular is fed by the conversation record this view
// still loads (bindPipelineRun).
//
// The switch is `window.__FLEET_AGENT_CHAT__`, published by the same config.js block as
// __FLEET_BFF__ (.github/workflows/deploy.yml, cloudbuild.yaml, deploy/gcp/deploy.sh). It is dark by
// default because the two chats are not the same agent: the omnibox turn POSTs /api/agent/message
// and paints the intent rails from its routeResult, while the fleet chat runs the organisation's
// project agent through the control plane and journals turns the platform does not own. Unsetting
// the variable is the rollback; no data moves either way.

const EMBED_ENTRY = '/fleet-embed/fleet-embed.js';

let chatHandle = null;    // the fleet chat currently on screen, if any
let chatGeneration = 0;   // bumped by every teardown and every mount, so a stale one bows out

function configGlobal(name) {
  const value = typeof window !== 'undefined' ? window[name] : '';
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

/**
 * Whether this mount should use the fleet chat.
 *
 * Two conditions, not one: the flag is the operator's decision, and an empty __FLEET_BFF__ means
 * there is no control plane to mount against — the page would then be a pane of retry buttons.
 */
function fleetChatEnabled() {
  const switched = String(typeof window !== 'undefined' ? window.__FLEET_AGENT_CHAT__ : '').trim().toLowerCase();
  return switched === 'true' && configGlobal('__FLEET_BFF__') !== '';
}

/**
 * A handle for a conversation this page is starting.
 *
 * Same shape the platform mints server-side (`conv_` + a uuid, routes/agent.js:61), which is the
 * point: the value goes out as the fleet thread handle and comes back as the Langfuse `sessionId`,
 * so a person can paste the URL's `#/agent/conv_…` into the panel's thread filter. The fleet side
 * journals turns the platform record does not get, so a conversation begun in this mount is not
 * listed by /api/conversations — that is the mount's cost, stated rather than papered over.
 */
function mintFleetThread() {
  const raw = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `conv_${String(raw).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)}`;
}

/** The tenant this view is showing, in the two forms a fleet org can be matched by. */
function fleetOrgHint() {
  const context = getWorkspaceContext();
  const organization = activeWorkspaceOrganization(context);
  return { id: context.organizationId || organization?.id || '', name: organization?.name || '' };
}

/** Release the mounted app. Synchronous: app.js calls it from freshView() before #view is swapped,
 *  and a React root left behind keeps its streams and timers alive against a tenant that is gone. */
function disposeChat() {
  chatGeneration += 1;
  const handle = chatHandle;
  chatHandle = null;
  handle?.unmount();
}

export function dispose() {
  disposeChat();
}

/** The platform's own words for a pane the app could not take over. */
function fleetChatFallback(slot, message, detail = '') {
  slot.replaceChildren(
    el('div', { class: 'fleet-chat-note is-error' }, [
      el('strong', {}, message),
      detail ? el('span', { class: 'muted' }, ` ${detail}`) : null,
      el('p', {}, 'The workspace agent below is unaffected — this pane only lost the fleet conversation surface.'),
    ]),
  );
}

/**
 * Say so when the conversation predates the mount.
 *
 * The fleet transcript read can only replay turns the fleet agent journalled, so a thread with
 * platform history opens on an empty transcript. That is the truth, but a pane that is silently
 * empty next to a rail that lists the conversation reads as a lost conversation, so it is named.
 */
function fleetChatHistoryNote(historyLength) {
  if (!(historyLength > 0)) return null;
  return el('p', { class: 'fleet-chat-note', 'data-fleet-chat-note': '' }, [
    el('strong', {}, `${historyLength} earlier turn${historyLength === 1 ? '' : 's'} were recorded by the workspace agent.`),
    ' The fleet agent replays only its own journal, so this transcript starts from here. The conversation record is untouched and stays in the list on the left.',
    el('span', {}, ' '),
    el('a', { href: '#/fleet' }, 'Open the fleet app'),
    el('span', {}, ' for conversations started there.'),
  ]);
}

/**
 * Hand the conversation pane to the fleet app.
 *
 * `slot` is the element ensureAgentScaffold put in place of the transcript and the composer. Each
 * await is followed by a generation check because the person may have clicked another thread (or
 * left the route) while the bundle imported — the same rule views/fleet.js:24-37 exists for.
 */
async function mountFleetChat(slot, { threadId, historyLength, orgHint }) {
  disposeChat();
  const mine = chatGeneration;
  const note = fleetChatHistoryNote(historyLength);
  if (note) slot.append(note);
  const mount = el('div', { class: 'fleet-chat-mount', 'aria-live': 'polite' });
  slot.append(mount);
  const bffBase = configGlobal('__FLEET_BFF__');
  if (!bffBase) {
    fleetChatFallback(slot, 'This deployment has no fleet control plane configured.');
    return;
  }

  let module;
  try {
    module = await import(EMBED_ENTRY);
  } catch (err) {
    if (mine !== chatGeneration) return;
    fleetChatFallback(slot, 'The fleet app could not be loaded.', (err && err.message) || String(err));
    return;
  }
  if (mine !== chatGeneration) return;
  if (typeof module?.mountFleetChat !== 'function') {
    // A stale cached entry exports mountFleet only, and the failure would otherwise be a blank pane.
    fleetChatFallback(slot, 'The fleet app is too old to mount a single conversation.');
    return;
  }
  // Two things can retire this mount before it is ever on screen: the person moved to another thread
  // while the bundle imported, and the app reporting that it has nothing to show — which replaces
  // this slot's contents with the platform's own message. Either way the root has to be released, not
  // merely dropped: one rendering into a detached node keeps its token provider, its theme observer
  // and its stylesheet in <head> alive until the next teardown, and there may not be one.
  let mounted = null;
  let refused = false;
  const release = () => {
    const handle = mounted;
    if (!handle) return;
    mounted = null;
    if (chatHandle === handle) chatHandle = null;
    try {
      handle.unmount();
    } catch (_) {
      /* already released */
    }
  };
  try {
    const handle = await module.mountFleetChat(mount, {
      // Never rejects: a throwing token source aborts every request the app makes
      // (header_resolution_failed) instead of letting the BFF answer 401 like any other call.
      getToken: (force) => getFirebaseIdToken(force),
      bffBase,
      apiBase: configGlobal('__API_BASE__'),
      langfuseUi: configGlobal('__FLEET_LANGFUSE_UI__'),
      threadId,
      // No project pin: see the caller. The mount resolves the fleet project itself.
      orgHint,
      onUnavailable: (reason, detail) => {
        if (mine !== chatGeneration) return;
        refused = true;
        release();
        fleetChatFallback(slot, 'This workspace has no fleet conversation to show.', detail);
      },
    });
    mounted = handle;
    if (mine !== chatGeneration || refused) {
      release();
      return;
    }
    chatHandle = handle;
  } catch (err) {
    if (mine !== chatGeneration) return;
    fleetChatFallback(slot, 'The fleet conversation could not be mounted.', (err && err.message) || String(err));
  }
}

window.addEventListener('hashchange', () => {
  if (!agentRouteActive()) {
    renderGeneration += 1;
    stopRefresh();
  }
});

// Pin the view to the newest message (composer is sticky at the bottom).
function scrollConversationToEnd() {
  const lastMessage = document.querySelector('.agent-reader .conversation-stream')?.lastElementChild;
  lastMessage?.scrollIntoView({ block: 'end' });
}

export async function renderAgent(view) {
  stopRefresh();
  const generation = ++renderGeneration;
  railState = { mode: 'setup', result: null };
  latestAgentStatus = null;
  latestJobs = [];
  latestCoderStatus = null;
  conversation = [];
  // The run belongs to whichever thread this mount opens, so it is (re)bound from
  // the conversation record below rather than surviving from the previous one.
  pipelineRunId = null;
  pipelineRun = null;
  pipelineRunInFlight = null;
  pipelineRunError = null;
  pipelineRunRepoTabNew = false;
  // Same rule for a lane: it belongs to the thread this mount opens, never to the one the
  // previous mount was watching.
  resetLane();

  // The document contains this scaffold on the default route, so the composer can
  // paint before JavaScript, auth, or API data. Deep links use the same shape.
  const session = getAuthenticationState();
  // Public / EULA-blocked stays vanilla: hydratePublicAgent is a docs read surface with no fleet
  // organisation, project or session behind it, so a mount would have nothing to pin.
  const useFleetChat = session.enabled && !publicMode(session) && fleetChatEnabled();
  const scaffold = ensureAgentScaffold(view, generation, { chat: useFleetChat });
  const { pauseHost, stream, railBody } = scaffold;
  if (session.enabled && publicMode(session)) {
    activeConversationId = null;
    hydratePublicAgent(scaffold, { blocked: isEulaBlocked(session) });
    return;
  }

  const controller = new AbortController();
  bootstrapController = controller;
  const timedRequest = () => {
    const requestController = new AbortController();
    const abortRequest = () => requestController.abort();
    const timeout = setTimeout(abortRequest, AGENT_BOOT_TIMEOUT_MS);
    if (controller.signal.aborted) abortRequest();
    else controller.signal.addEventListener('abort', abortRequest, { once: true });
    return {
      options: { signal: requestController.signal },
      dispose() {
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', abortRequest);
      },
    };
  };
  const seedRequest = timedRequest();
  const requestOptions = seedRequest.options;
  let toolbar = scaffold.toolbar;
  let toolbarSignature = '';
  const requestedWorkspaceId = parseWorkspaceId();
  activeConversationId = requestedWorkspaceId && CONVERSATION_ID.test(requestedWorkspaceId)
    ? requestedWorkspaceId
    : null;

  const isCurrentMount = () => generation === renderGeneration
    && view.isConnected
    && agentRouteActive();

  const replaceToolbar = () => {
    if (!latestAgentStatus || !isCurrentMount()) return;
    const nextSignature = agentToolbarSignature(latestAgentStatus);
    if (nextSignature === toolbarSignature) return;
    const replacement = agentToolbar(latestAgentStatus, view, railBody, isCurrentMount);
    replacement.dataset.agentToolbar = '';
    toolbar.replaceWith(replacement);
    toolbar = replacement;
    toolbarSignature = nextSignature;
  };

  const refreshSeedChrome = () => {
    if (!isCurrentMount()) return;
    renderPauseNotices(pauseHost, ...pauseSources(latestAgentStatus, latestCoderStatus, latestJobs));
    replaceToolbar();
    if (railState.mode !== 'result') renderCurrentRail(railBody);
  };

  // Re-render the pause notices, toolbar, and rail from the latest state after
  // an SSE update. Signatures keep stable controls out of the mutation path.
  const applyWorkspaceUpdate = () => {
    if (!isCurrentMount()) return;
    renderPauseNotices(pauseHost, ...pauseSources(latestAgentStatus, latestCoderStatus, latestJobs));
    replaceToolbar();
    if (railState.mode !== 'result') renderCurrentRail(railBody);
  };

  // Start independent requests together. Each result patches only its own
  // region so a slow conversations request never holds back status controls.
  const statusPromise = api.getAgentStatus(requestOptions)
    .catch((error) => ({ unavailable: true, error: error.message, counts: {} }))
    .then((status) => {
      if (isCurrentMount()) {
        latestAgentStatus = status;
        refreshSeedChrome();
      }
      return status;
    });
  const jobsPromise = api.getJobs(requestOptions)
    .catch(() => ({ jobs: [] }))
    .then((response) => {
      if (isCurrentMount()) {
        latestJobs = response.jobs || [];
        refreshSeedChrome();
      }
      return response;
    });
  const coderPromise = api.getCoderStatus(requestOptions)
    .catch(() => null)
    .then((status) => {
      if (isCurrentMount()) {
        latestCoderStatus = status;
        refreshSeedChrome();
      }
      return status;
    });
  const threadsPromise = api.listConversations(requestOptions)
    .catch(() => ({ conversations: [] }))
    .then((response) => {
      if (isCurrentMount()) replaceThreadRail(scaffold, response.conversations || []);
      return response;
    });
  const loadConversation = (id) => {
    const detailRequest = timedRequest();
    return api.getConversation(id, detailRequest.options)
      .then((response) => response.conversation)
      .catch(() => null)
      .finally(detailRequest.dispose);
  };
  const activeConversationPromise = requestedWorkspaceId && CONVERSATION_ID.test(requestedWorkspaceId)
    ? loadConversation(requestedWorkspaceId)
    : !requestedWorkspaceId
      ? threadsPromise.then((response) => {
        const recentId = response.conversations?.[0]?.id;
        return recentId ? loadConversation(recentId) : null;
      })
      : Promise.resolve(null);

  try {
    const [status, , , threadsResponse, active] = await Promise.all([
      statusPromise,
      jobsPromise,
      coderPromise,
      threadsPromise,
      activeConversationPromise,
    ]);
    if (!isCurrentMount()) return;

    const summaries = threadsResponse.conversations || [];
    if (!requestedWorkspaceId && active) {
      try { window.history.replaceState(null, '', `#/agent/${active.id}`); } catch (_) { /* ignore */ }
    }

    activeConversationId = active ? active.id : null;
    conversation = active ? hydrateMessages(active.messages) : [];
    bindPipelineRun(active && active.pipelineRunId);
    replaceThreadRail(scaffold, summaries);
    scaffold.root.removeAttribute('data-i18n-skip');
    scaffold.root.dataset.agentScaffold = useFleetChat ? 'fleet-chat' : 'hydrated';

    if (useFleetChat) {
      // The mount owns the transcript: no welcome card and no replay of the platform's stored turns
      // here, because the fleet app reads its own journal for the same handle. Fired, not awaited:
      // the bundle import must not hold the SSE feed (and therefore the rails) open.
      const pinned = activeConversationId || (CONVERSATION_ID.test(requestedWorkspaceId || '') ? requestedWorkspaceId : '');
      const threadId = pinned || mintFleetThread();
      if (!activeConversationId) {
        try { window.history.replaceState(null, '', `#/agent/${threadId}`); } catch (_) { /* ignore */ }
      }
      void mountFleetChat(scaffold.chatSlot, {
        threadId,
        historyLength: conversation.length,
        // The platform's project id is a different namespace from the fleet's, so it is NOT sent:
        // useWorkspace would only honour a pin it found in the org's own list, and matching on luck
        // is how a conversation ends up filed under the wrong project.
        orgHint: fleetOrgHint(),
      });
    } else {
      // Build the transcript off-DOM, then publish it in one mutation. This keeps
      // large restored threads from repeatedly invalidating the reader layout.
      const transcript = document.createDocumentFragment();
      renderWelcome(transcript, status);
      for (const entry of conversation) transcript.append(renderConversationEntry(entry, railBody));
      stream.replaceChildren(transcript);
      setComposerReady(scaffold.root, true);
      void refreshAttachmentChips(activeConversationId);
      requestAnimationFrame(scrollConversationToEnd);
    }

    // Live updates over SSE replace the old 5s polling of /status + /jobs + /coder.
    // Initial state above is the one-shot seed; typed events keep it current.
    void openWorkspaceStream((event) => {
      if (!isCurrentMount()) return;
      applyWorkspaceEvent(event, applyWorkspaceUpdate);
    }, isCurrentMount);
  } finally {
    seedRequest.dispose();
    if (bootstrapController === controller) bootstrapController = null;
    // Whatever happened above — success, the early "superseded" return, or an
    // unexpected exception — this generation's composer must not stay
    // disabled once it is (still) the active mount. A stale generation's own
    // isCurrentMount() check stays false here too, so it never touches a
    // newer mount's DOM.
    if (isCurrentMount()) setComposerReady(scaffold.root, true);
  }
}

// Anonymous visitors intentionally receive the public ADLC/documentation
// experience, but none of the tenant hydration used by an authenticated Agent
// mount. Keeping this as an early, complete render path prevents future seed or
// stream additions from silently becoming public network calls.
//
// A signed-in caller who has not accepted the agreement lands here too: the gateway
// grants them exactly the public permission set, so this mount is the truth about
// what they can do. Only the wording differs — they are not being asked to sign in,
// they are being told to answer the prompt the toolbar carries.
function hydratePublicAgent(scaffold, { blocked = false } = {}) {
  const publicThreads = el('aside', {
    class: 'conversation-rail',
    'aria-label': 'Public Agent access',
    dataset: { agentThreads: '' },
  }, [
    el('div', { class: 'conversation-rail-head' }, [
      el('strong', {}, blocked ? 'Signed in · read only' : 'Public Agent'),
      el('span', {}, blocked ? 'Terms pending' : 'Read only'),
    ]),
    el('p', { class: 'rail-copy' }, blocked
      ? 'Your account is signed in. Use Review and accept in the notice above to unlock tasks, runs, settings and saved work.'
      : 'Search the reviewed ADLC documentation. Sign in for private history and workspace activity.'),
    blocked
      ? el('p', { class: 'rail-copy muted' }, 'Until then this workspace answers read-only.')
      : el('a', { class: 'btn', href: '#/settings' }, 'Sign in for workspace access'),
  ]);
  scaffold.threadRail.replaceWith(publicThreads);
  scaffold.threadRail = publicThreads;

  const publicToolbar = el('div', { class: 'reader-toolbar agent-toolbar', dataset: { agentToolbar: '' } }, [
    el('div', { class: 'breadcrumbs' }, [
      el('span', {}, 'Workspace'),
      el('span', {}, '›'),
      el('strong', {}, blocked ? 'Read-only Agent' : 'Public Agent'),
    ]),
    el('div', { class: 'reader-actions' }, [
      el('span', { class: 'privacy-chip' }, 'Reviewed docs only'),
      railToggle(scaffold.root),
    ]),
  ]);
  scaffold.toolbar.replaceWith(publicToolbar);

  const publicTabs = el('div', {
    class: 'rail-tabs agent-rail-tabs',
    id: 'agent-public-tab',
    dataset: { agentRailTabs: '' },
  }, blocked ? 'Read-only access' : 'Public access');
  scaffold.root.querySelector('[data-agent-rail-tabs]')?.replaceWith(publicTabs);
  scaffold.railBody.setAttribute('aria-labelledby', 'agent-public-tab');
  clear(scaffold.railBody).append(
    railIntro('Read-only Agent', 'Public access is isolated from private organizations, projects, conversations, and run activity.'),
    el('section', { class: 'route-policy-card', dataset: { panelSection: 'public-access' } }, [
      el('span', { class: 'route-policy-icon', 'aria-hidden': 'true' }, '✳'),
      el('strong', {}, 'Reviewed ADLC documentation'),
      el('p', {}, blocked
        ? 'Ask a documentation question here. Accept the End User License Agreement to reach tenant data or start work.'
        : 'Ask a documentation question here. Sign in before accessing tenant data or starting work.'),
    ]),
    blocked
      ? el('p', { class: 'rail-copy muted' }, 'The notice above holds the way to accept.')
      : el('a', { class: 'rail-action-link', href: '#/settings' }, 'Sign in to continue'),
  );

  scaffold.stream.replaceChildren(
    assistantMessage(
      blocked ? 'Read-only until you accept.' : 'Public knowledge is ready.',
      blocked
        ? 'Your identity is signed in and held at the read-only surface. Accept the End User License Agreement from the notice above to open private memory, conversations, projects, jobs, and agent actions.'
        : 'Ask about ADLC or search the reviewed documentation. Private memory, conversations, projects, jobs, and agent actions stay unavailable until you sign in.',
      blocked ? [] : [{ label: 'Sign in for private workspace access', href: '#/settings' }],
      'notice'
    )
  );
  // The guest demo (Games Archagentix): one card, fixed choices, anonymous run.
  // Rendered only when the gateway advertises publicDemo.run — the flag decides
  // what is shown; the POST /api/demo/run handler is the real boundary.
  if (getAuthenticationState().publicDemo && getAuthenticationState().publicDemo.run) mountGuestDemoChoices(scaffold.stream);
  scaffold.root.removeAttribute('data-i18n-skip');
  scaffold.root.dataset.agentScaffold = 'public';
  setComposerReady(scaffold.root, true);
}

// ------------------------------------------------------------------ guest demo
//
// The view half of routes/demo.js: the card lists exactly the server-side
// choice table (demoSurface.demoChoices, fetched from the anonymous
// /api/workflows surface), one click appends exactly one deterministic
// `[a2ui-action]` message (demo-choice-router.mjs) and fires exactly one
// POST /api/demo/run. The agent itself builds and deploys; this only shows
// the question and the playable result.

let demoChoiceRouterPromise = null;
let guestDemoRunning = false;

function loadDemoChoiceRouter() {
  if (!demoChoiceRouterPromise) demoChoiceRouterPromise = import('../demo-choice-router.mjs');
  return demoChoiceRouterPromise;
}

function guestDemoChoiceCard(choices, onPick) {
  const card = el('section', { class: 'route-policy-card guest-demo-card', dataset: { panelSection: 'guest-demo' } }, [
    el('span', { class: 'route-policy-icon', 'aria-hidden': 'true' }, '▶'),
    el('strong', {}, 'Games Archagentix — watch an agent ship a playable game'),
    el('p', {}, 'Pick one game. The demo agent builds it in the demo repository, pushes a demo branch, and deploys a live preview you can play — no sign-in. One run at a time, rate-limited per visitor.'),
    el('div', { class: 'guest-demo-choices' }, choices.map((choice) => {
      const button = el('button', { type: 'button', class: 'btn guest-demo-choice', dataset: { demoChoice: choice.id } }, [
        el('strong', {}, choice.label),
        choice.description ? el('small', {}, choice.description) : null,
      ]);
      button.addEventListener('click', () => onPick(choice, card));
      return button;
    })),
  ]);
  return card;
}

function guestDemoResultCard(result) {
  const previewUrl = String((result && result.previewUrl) || '');
  const summary = String((result && result.finalText) || '').slice(0, 1400)
    || 'The agent finished, but no preview URL came back. Sign in to inspect the run.';
  return el('article', { class: 'conversation-message assistant guest-demo-result' }, [
    el('div', { class: 'message-avatar' }, 'S'),
    el('div', { class: 'message-copy' }, [
      el('strong', { class: 'message-title' }, previewUrl ? 'Preview is live' : 'Demo run finished'),
      el('p', { dataset: { userContent: 'true' } }, summary),
      previewUrl ? el('div', { class: 'message-links' }, [
        el('a', { class: 'btn primary', href: previewUrl, target: '_blank', rel: 'noreferrer' }, 'Open preview'),
        el('details', { class: 'guest-demo-play' }, [
          el('summary', {}, 'Play here'),
          el('iframe', {
            title: 'Demo game preview',
            src: previewUrl,
            loading: 'lazy',
            // Model-generated code, contained: scripts run, but the frame never
            // gets same-origin or top-navigation rights.
            sandbox: 'allow-scripts',
            class: 'guest-demo-frame',
          }),
        ]),
      ]) : null,
    ]),
  ]);
}

async function runGuestDemoChoice(stream, choice, { appendUserMessage = true } = {}) {
  if (guestDemoRunning) {
    toast('The guest demo runs one build at a time — wait for the current one.', 'err');
    return;
  }
  guestDemoRunning = true;
  const router = await loadDemoChoiceRouter();
  if (appendUserMessage) stream.append(userMessage(router.formatChoiceAction(choice.id)));
  const pending = assistantMessage(
    'Games Archagentix is building…',
    `Scaffolding ${choice.label || 'the picked game'} in the demo repository, pushing the demo branch, and deploying the preview. This takes a minute or two.`,
  );
  pending.classList.add('is-pending');
  stream.append(pending);
  scrollConversationToEnd();
  try {
    const result = await api.runDemoChoice(choice.id);
    if (!stream.isConnected) return;
    pending.replaceWith(guestDemoResultCard(result));
  } catch (error) {
    if (!stream.isConnected) return;
    const payloadCode = error && error.payload && error.payload.code;
    const copy = payloadCode === 'demo_budget_exhausted'
      ? 'The guest demo budget is spent for this window. Sign in to run your own agents.'
      : (error && error.message) || 'The demo service did not respond. Your run did not start.';
    pending.replaceWith(assistantMessage('The demo run did not finish.', copy, [{ label: 'Sign in for the full workspace', href: '#/settings' }], 'error'));
  } finally {
    guestDemoRunning = false;
    scrollConversationToEnd();
  }
}

function mountGuestDemoChoices(stream) {
  api.getWorkflows().then((surface) => {
    const choices = Array.isArray(surface && surface.demoChoices) ? surface.demoChoices : [];
    if (!choices.length || !stream.isConnected) return;
    const card = guestDemoChoiceCard(choices, (choice, cardEl) => {
      cardEl.remove();
      void runGuestDemoChoice(stream, choice);
    });
    stream.append(card);
  }).catch(() => { /* the card is an enhancement; documentation search still stands alone */ });
}

/** Return the pre-rendered Agent shell, or create the same shell for a deep link. */
function ensureAgentScaffold(view, generation, { chat = false } = {}) {
  let root = view.querySelector('[data-agent-scaffold]');
  const requiredSlots = [
    '[data-agent-threads]',
    '.agent-reader',
    '[data-agent-toolbar]',
    '.agent-pause-host',
    '.conversation-stream',
    '[data-agent-composer]',
    '.scenario-rail',
    '[data-agent-rail-tabs]',
    '#agent-details-panel',
  ];
  if (root && !requiredSlots.every((selector) => root.querySelector(selector))) root = null;
  if (!root) {
    root = el('section', { class: 'agent-workspace', dataset: { agentScaffold: 'initial' } }, [
      el('aside', { class: 'conversation-rail', 'aria-label': 'Conversations', dataset: { agentThreads: '' } }),
      el('div', { class: 'scenario-reader agent-reader' }, [
        el('div', { class: 'reader-toolbar agent-toolbar agent-toolbar-loading', dataset: { agentToolbar: '' }, 'aria-hidden': 'true' }),
        el('div', { class: 'conversation-wrap agent-omnibox-wrap' }, [
          el('div', { class: 'agent-pause-host', hidden: true }),
          el('div', { class: 'conversation-stream', 'aria-live': 'polite' }, [
            el('p', { class: 'agent-loading-copy' }, 'Loading recent workspace activity…'),
          ]),
          el('div', { class: 'chat-composer omnibox-composer agent-composer-loading', dataset: { agentComposer: '' }, 'aria-hidden': 'true' }),
        ]),
      ]),
      el('aside', { class: 'evidence-rail scenario-rail', 'aria-label': 'Agent details' }, [
        el('div', { class: 'rail-tabs agent-rail-tabs', dataset: { agentRailTabs: '' }, 'aria-hidden': 'true' }),
        el('div', {
          id: 'agent-details-panel',
          class: 'rail-content',
          role: 'tabpanel',
          'aria-labelledby': 'agent-setup-tab',
        }),
      ]),
    ]);
    clear(view).append(root);
  }

  const pauseHost = root.querySelector('.agent-pause-host');
  let stream = root.querySelector('.conversation-stream');
  const railBody = root.querySelector('#agent-details-panel');
  let toolbar = root.querySelector('[data-agent-toolbar]');
  const composerSlot = root.querySelector('[data-agent-composer]');
  const tabsSlot = root.querySelector('[data-agent-rail-tabs]');
  let chatSlot = null;

  // Chat mode hands the transcript and the composer over to the mount. Building this view's
  // composer there would leave a textarea, its listeners and its attachment row under a pane
  // nothing renders into, and setComposerReady would then be enabling controls no person can see.
  if (chat) {
    const wrap = root.querySelector('.conversation-wrap');
    chatSlot = el('div', { class: 'fleet-chat-slot', dataset: { fleetChatSlot: '' } });
    wrap.replaceChildren(pauseHost, chatSlot);
    stream = null;
  } else {
    const composer = buildComposer(stream, railBody, generation);
    composer.dataset.agentComposer = '';
    composerSlot.replaceWith(composer);
    setComposerReady(root, false);
  }

  const tabs = buildRailTabs(railBody);
  tabs.dataset.agentRailTabs = '';
  tabsSlot.replaceWith(tabs);

  if (!toolbar) {
    toolbar = el('div', { class: 'reader-toolbar agent-toolbar agent-toolbar-loading', dataset: { agentToolbar: '' }, 'aria-hidden': 'true' });
    root.querySelector('.agent-reader').prepend(toolbar);
  }
  return { root, pauseHost, stream, railBody, toolbar, chatSlot, threadRail: root.querySelector('[data-agent-threads]') };
}

function setComposerReady(root, ready) {
  const composer = root.querySelector('[data-agent-composer]');
  if (!composer) return;
  composer.toggleAttribute('aria-busy', !ready);
  for (const control of composer.querySelectorAll('button, textarea')) {
    control.disabled = control.dataset.forceDisabled ? true : !ready;
  }
}

function replaceThreadRail(scaffold, summaries) {
  if (!scaffold.threadRail?.isConnected) scaffold.threadRail = scaffold.root.querySelector('[data-agent-threads]');
  const replacement = buildThreadRail(summaries);
  replacement.dataset.agentThreads = '';
  scaffold.threadRail.replaceWith(replacement);
  scaffold.threadRail = replacement;
}

/** Apply one typed workspace event onto the module state, then refresh the UI. */
function applyWorkspaceEvent(event, applyWorkspaceUpdate) {
  if (!event || !event.type) return;
  if (event.type === 'agent-status' && event.status) {
    // MERGE so the model/provider fields from the seed load survive a partial
    // transition snapshot (counts + pause + schedule).
    latestAgentStatus = { ...latestAgentStatus, ...event.status };
    applyWorkspaceUpdate();
  } else if (event.type === 'jobs' && Array.isArray(event.jobs)) {
    latestJobs = event.jobs;
    applyWorkspaceUpdate();
  } else if (event.type === 'coder') {
    latestCoderStatus = event.coder || null;
    applyWorkspaceUpdate();
  } else if (event.type === 'gate') {
    invalidateChatAgents();
    void handleGateEvent(event);
  }
}

/**
 * Open the workspace SSE stream, closing any prior one and guarding against a
 * navigation that happened while the token request was in flight.
 */
async function openWorkspaceStream(onEvent, isCurrent = agentRouteActive) {
  stopStreamOnly();
  let source;
  try {
    source = await api.openWorkspaceStream(onEvent);
  } catch (_) {
    return; // best-effort; the initial seed load still populated the view
  }
  if (!isCurrent()) {
    try { source.close(); } catch (_) { /* ignore */ }
    return;
  }
  workspaceStream = source;
}

/** Close just the stream (used before reopening) without disturbing the gate timer. */
function stopStreamOnly() {
  if (workspaceStream) {
    try { workspaceStream.close(); } catch (_) { /* already closed */ }
    workspaceStream = null;
  }
}

/**
 * Drive an on-screen approval gate to its terminal state from an SSE `gate`
 * event (server auto-approve after the deadline, or an approve/supersede in
 * another tab). The local timer is now display-only, so this is what advances
 * the pipeline — no polling.
 */
async function handleGateEvent(event) {
  if (!activeGateId || event.gateId !== activeGateId) return;
  const host = gateHost;
  const result = gateResult;
  if (event.status === 'proceeded') {
    stopGatePoll();
    if (host && result) {
      result.gate = { ...(result.gate || {}), status: 'proceeded' };
      try {
        await proceedToPipeline(host, result);
      } catch (_) {
        // A transient prepare failure leaves the gate view as-is; the operator
        // can retry via the on-screen controls.
      }
    }
  } else if (event.status !== 'awaiting-approval') {
    stopGatePoll(); // superseded or otherwise terminal
  }
}

function buildRailTabs(railBody) {
  const tabs = [
    ['result', 'Result'],
    ['repo', 'Repository'],
    ['lane', 'Lane'],
    ['activity', 'Activity'],
    ['setup', 'Setup'],
    ['coverage', 'Coverage'],
  ];
  return el('div', { class: 'rail-tabs agent-rail-tabs', role: 'tablist', 'aria-label': 'Agent side panel' }, tabs.map(([mode, label]) => {
    const active = railState.mode === mode;
    const button = el('button', {
      id: `agent-${mode}-tab`,
      class: active ? 'active' : '',
      type: 'button',
      role: 'tab',
      'aria-selected': String(active),
      'aria-controls': 'agent-details-panel',
      tabindex: active ? '0' : '-1',
      dataset: { railTab: mode },
    }, label);
    // A run that was started in this session but never opened is worth marking;
    // the mark clears as soon as the tab is rendered.
    if (mode === 'repo' && pipelineRunRepoTabNew) {
      button.append(el('span', { class: 'rail-count' }, 'new'));
    }
    button.addEventListener('click', () => selectRailMode(railBody, mode));
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const buttons = [...button.parentElement.querySelectorAll('[role="tab"]')];
      const current = buttons.indexOf(button);
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? buttons.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].click();
      buttons[next].focus();
    });
    return button;
  }));
}

/** Rebuild the tab strip in place: it is built once per mount, so a state change
 * such as a newly attached pipeline run needs the buttons re-created, not retoggled. */
function refreshRailTabs(host) {
  const current = host.closest('.agent-workspace')?.querySelector('[data-agent-rail-tabs]');
  if (!current) return;
  const tabs = buildRailTabs(host);
  tabs.dataset.agentRailTabs = '';
  current.replaceWith(tabs);
}

function syncRailTabs(host) {
  const tabs = host.closest('.scenario-rail')?.querySelectorAll('[data-rail-tab]') || [];
  for (const tab of tabs) {
    const active = tab.dataset.railTab === railState.mode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.setAttribute('tabindex', active ? '0' : '-1');
  }
  host.setAttribute('aria-labelledby', `agent-${railState.mode}-tab`);
}

/** The details rail is opt-in: closed is the CSS default, so the attribute appears
 * only while the panel has something to show. */
function setRailOpen(root, open) {
  if (!root) return;
  if (open) root.dataset.railOpen = 'true';
  else delete root.dataset.railOpen;
  const toggle = root.querySelector('[data-rail-toggle]');
  if (toggle) syncRailToggle(toggle, open);
}

function syncRailToggle(button, open) {
  const label = open ? t('hideWorkflow', 'Hide workflow') : t('showWorkflow', 'Show workflow');
  button.dataset.i18n = open ? 'hideWorkflow' : 'showWorkflow';
  button.textContent = label;
  button.title = label;
  button.setAttribute('aria-expanded', String(open));
  button.setAttribute('aria-pressed', String(open));
}

function railToggle(root) {
  const button = el('button', {
    class: 'tiny-link rail-toggle',
    type: 'button',
    dataset: { railToggle: '' },
    'aria-controls': 'agent-details-panel',
  });
  syncRailToggle(button, root?.dataset.railOpen === 'true');
  button.addEventListener('click', () => setRailOpen(root, root?.dataset.railOpen !== 'true'));
  return button;
}

function selectRailMode(host, mode) {
  railState.mode = mode;
  setRailOpen(host.closest('.agent-workspace'), true);
  syncRailTabs(host);
  renderCurrentRail(host);
}

function showRailResult(host, result) {
  railState = { mode: 'result', result };
  setRailOpen(host.closest('.agent-workspace'), true);
  syncRailTabs(host);
  renderCurrentRail(host);
}

function renderCurrentRail(host) {
  syncRailTabs(host);
  // A lane nobody is looking at does not need a reader: the poll belongs to the tab.
  if (railState.mode !== 'lane') stopLanePoll();
  if (railState.mode === 'result') {
    if (railState.result) renderIntentRail(host, railState.result);
    else clear(host).append(emptyRail('No routed result yet', 'Use the omnibox and the result will open here.'));
    return;
  }
  if (railState.mode === 'activity') {
    renderActivityRail(host, latestJobs);
    return;
  }
  if (railState.mode === 'repo') {
    renderRepoRail(host);
    return;
  }
  if (railState.mode === 'lane') {
    renderLaneRail(host);
    return;
  }
  if (railState.mode === 'coverage') {
    renderCoverageRail(host);
    return;
  }
  renderAgentRail(host, latestAgentStatus, null);
}

/* --------------------------- question coverage rail --------------------------- */

const COVERAGE_CATEGORY_LABELS = {
  organisation: 'Organisation',
  person: 'Person',
  project_business: 'Project & business',
};

const COVERAGE_STATUS_LABELS = {
  covered: 'Answered',
  partial: 'Partly answered',
  gap: 'Thin evidence',
  unanswered: 'Nothing stored',
  not_assessed: 'Not assessed',
  not_evaluated: 'Skipped this run',
};

// The report is heavy on the server (one recall pass over every question), so it
// lives in a module-level cache and only the first tab click pays for it.
let coverageCache = null;
let coverageInFlight = null;
let coverageFilter = 'all';
let coverageRenderSeq = 0;

function fetchCoverageReport({ refresh = false } = {}) {
  if (coverageCache && !refresh) return Promise.resolve(coverageCache);
  if (!coverageInFlight) {
    coverageInFlight = api.getQuestionCoverage({ refresh })
      .then((report) => { coverageCache = report; return report; })
      .finally(() => { coverageInFlight = null; });
  }
  return coverageInFlight;
}

function coverageScoreText(value) {
  return Number.isFinite(value) ? `${value}%` : '—';
}

function coverageMemoryNote(report) {
  if (report.memoryState === 'disabled') return 'Agent memory is off for this organisation, so nothing was assessed.';
  if (report.memoryState === 'unconfigured') return 'Memory storage could not be read, so nothing was assessed.';
  if (report.memoryState === 'lexical') return 'Matched on keywords only — enable Postgres memory for semantic scoring.';
  return `Matched against ${Number.isFinite(report.memoryCount) ? report.memoryCount : 0} stored memories.`;
}

function coverageLayaNote(report) {
  // Surfaced because a coverage number the model did not contribute to must not
  // imply that it did: on a stack without LAYA_INFERENCE_URL this reads as absent.
  if (report.layaApplied) return 'Laya ordered the matched memory scopes.';
  return `Laya did not take part (${report.layaReason || 'not attempted'}).`;
}

function coverageRows(report) {
  const rows = Array.isArray(report.results) ? report.results : [];
  return coverageFilter === 'all' ? rows : rows.filter((row) => row.category === coverageFilter);
}

function buildCoverageRow(row) {
  const status = row.status || 'not_assessed';
  const evidence = Array.isArray(row.evidence) ? row.evidence : [];
  const item = el('li', { class: `coverage-row coverage-${status}` }, [
    el('div', { class: 'coverage-row-head' }, [
      el('span', { class: 'coverage-badge' }, coverageScoreText(row.score)),
      el('span', { class: 'coverage-question' }, row.question || row.id),
    ]),
    el('div', { class: 'coverage-row-meta' }, [
      el('span', {}, COVERAGE_STATUS_LABELS[status] || status),
      el('span', {}, row.subDimension || ''),
      el('span', {}, `${row.hitCount || 0} match${row.hitCount === 1 ? '' : 'es'}`),
    ]),
  ]);
  if (evidence.length) {
    item.append(el('details', { class: 'coverage-evidence' }, [
      el('summary', {}, 'What memory holds'),
      el('ul', {}, evidence.map((entry) => el('li', {}, `${entry.title || 'Memory'} — ${entry.text || ''}`))),
    ]));
  }
  return item;
}

function paintCoverageRail(host, report) {
  clear(host);
  const overall = report.overall || {};
  host.append(railIntro(
    'Discovery coverage',
    'How much of the global question bank our agent memory can already answer for this organisation.'
  ));

  const scoreValue = Number.isFinite(overall.score) ? overall.score : null;
  const status = overall.status || 'not_assessed';
  host.append(el('section', { class: `coverage-summary coverage-${status}`, dataset: { panelSection: 'coverage-summary' } }, [
    el('div', { class: 'coverage-score', role: 'status', 'aria-live': 'polite' }, coverageScoreText(scoreValue)),
    el('div', { class: 'coverage-summary-copy' }, [
      el('strong', {}, COVERAGE_STATUS_LABELS[status] || status),
      el('p', {}, coverageMemoryNote(report)),
      el('p', { class: 'coverage-laya-note' }, coverageLayaNote(report)),
      report.status === 'partial'
        ? el('p', { class: 'coverage-partial-note' }, `This pass ran out of time: ${overall.assessedCount || 0} of ${overall.questionCount || 0} questions were checked. The rest are skipped, not scored as gaps.`)
        : null,
    ]),
  ]));

  const refresh = el('button', { type: 'button', class: 'coverage-refresh' }, 'Re-check memory');
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    try {
      const latest = await fetchCoverageReport({ refresh: true });
      if (railState.mode === 'coverage') renderCoverageRail(host, latest);
    } catch (_) {
      refresh.disabled = false;
    }
  });
  host.append(el('div', { class: 'coverage-controls' }, [
    refresh,
    el('label', { class: 'coverage-filter' }, [
      el('span', {}, 'Category'),
      (() => {
        const select = el('select', { name: 'coverage-category-filter', 'aria-label': 'Filter coverage by category' }, [
          el('option', { value: 'all' }, 'All categories'),
          ...Object.entries(COVERAGE_CATEGORY_LABELS).map(([value, label]) =>
            el('option', { value, selected: value === coverageFilter ? 'selected' : null }, label)),
        ]);
        select.addEventListener('change', () => {
          coverageFilter = select.value;
          if (coverageCache) paintCoverageRail(host, coverageCache);
        });
        return select;
      })(),
    ]),
  ]));

  const rows = coverageRows(report);
  const groups = Object.keys(COVERAGE_CATEGORY_LABELS)
    .map((category) => [category, rows.filter((row) => row.category === category)])
    .filter(([, items]) => items.length);

  if (!groups.length) {
    host.append(emptyRail('Nothing to show', 'The bank has no active questions for this filter.'));
    return;
  }
  for (const [category, items] of groups) {
    host.append(el('section', { dataset: { panelSection: `coverage-${category}` } }, [
      el('div', { class: 'rail-section-label' }, COVERAGE_CATEGORY_LABELS[category]),
      el('ol', { class: 'coverage-list' }, items.map(buildCoverageRow)),
    ]));
  }
}

async function renderCoverageRail(host, preloaded) {
  const sequence = ++coverageRenderSeq;
  if (preloaded || !coverageCache) {
    clear(host);
    host.append(railIntro('Discovery coverage', 'Checking what our memory can already answer.'));
    if (!preloaded) {
      try {
        preloaded = await fetchCoverageReport();
      } catch (error) {
        // A coverage failure is never a chat failure: say so and stop.
        clear(host);
        host.append(emptyRail('Coverage unavailable', `${error && error.message ? error.message : 'The memory check could not run.'}`));
        return;
      }
    }
  }
  // A tab switch or a newer render owns the panel by now; painting anyway would
  // replace another mode's content with a stale report.
  if (sequence !== coverageRenderSeq || railState.mode !== 'coverage') return;
  paintCoverageRail(host, preloaded || coverageCache);
}

function pauseSources(plannerStatus, coderStatus, jobs) {
  const plannerOwnsState = hasAgentPauseContract(plannerStatus);
  const coderOwnsState = hasAgentPauseContract(coderStatus);
  const legacy = jobs.filter((job) => {
    if (job.status !== 'paused') return false;
    const coding = job.kind === 'coding' || job.summary?.coding === true;
    return coding ? !coderOwnsState : !plannerOwnsState;
  });
  return [plannerStatus, coderStatus, ...legacy];
}

function renderPauseNotices(host, ...statuses) {
  const seen = new Set();
  const pauses = statuses
    .map((status) => agentPauseInfo(status))
    .filter((pause) => pause && !seen.has(pause.code) && seen.add(pause.code));
  const signature = JSON.stringify(pauses.map((pause) => [
    pause.code,
    pause.pausedAt,
    pause.retryable,
  ]));
  // Avoid rebuilding an unchanged aria-live region on every poll. Replacing
  // identical notices would make screen readers announce the same pause every
  // five seconds even though nothing changed.
  if (pauseSignatures.get(host) === signature) return;
  pauseSignatures.set(host, signature);
  clear(host).append(...pauses.map((pause) => agentPauseNotice(pause, { className: 'agent-conversation-pause' })));
  host.hidden = pauses.length === 0;
}

function agentToolbarSignature(status) {
  const pause = agentPauseInfo(status);
  return JSON.stringify([
    Boolean(status && status.scheduleEnabled),
    Boolean(status && status.assumedRole),
    pause && pause.code,
    pause && pause.pausedAt,
  ]);
}

function resolveActiveProject() {
  const wsProject = activeWorkspaceProject(getWorkspaceContext());
  const projectId = state.currentProjectId || wsProject?.id || 'default';
  const projectName = state.currentProjectName || wsProject?.name || projectId || 'default';
  return { projectId, projectName };
}

function agentToolbar(status, view, railBody, isCurrentMount = () => view.isConnected && agentRouteActive()) {
  const configured = Boolean(status.scheduleEnabled);
  const pause = agentPauseInfo(status);
  const pauseCopy = agentPauseCopy(pause);
  const active = configured && !pause;
  const stateLabel = pause
    ? el('span', { dataset: { i18n: 'agentPlanningPaused' } }, 'Planning is paused')
    : active ? 'Planning is on' : 'Planning is paused';
  const toggle = el('button', {
    class: `agent-state-toggle ${active ? 'is-active' : ''}`,
    type: 'button',
    title: pause ? t(pauseCopy.titleKey, pauseCopy.title) : active ? 'Pause automatic planning' : 'Resume automatic planning',
  }, [el('span', { class: 'status-dot' }), stateLabel]);
  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    try {
      await api.saveAgentConfig({ scheduleEnabled: !configured });
      toast(configured ? 'Automatic planning paused.' : 'Automatic planning resumed.', 'ok');
      if (isCurrentMount()) await renderAgent(clear(view));
    } catch (error) {
      toast(error.message, 'err');
      toggle.disabled = false;
    }
  });

  const runNow = el('button', {
    class: 'agent-run-now',
    type: 'button',
    disabled: !status.assumedRole || Boolean(pause),
    title: pause
      ? t(pauseCopy.bodyKey, pauseCopy.body)
      : status.assumedRole ? 'Plan matching projects now' : 'Choose a role in Settings first',
  }, 'Plan projects now');
  runNow.addEventListener('click', async () => {
    runNow.disabled = true;
    runNow.textContent = 'Starting…';
    try {
      const response = await api.runAgentNow();
      const result = response.result || {};
      toast(result.error || `Found ${result.discovered || 0}; started ${result.processed || 0}.`, result.error ? 'err' : 'ok');
      if (isCurrentMount()) await renderAgent(clear(view));
    } catch (error) {
      toast(error.message, 'err');
      runNow.disabled = false;
      runNow.textContent = 'Plan projects now';
    }
  });

  return el('div', { class: 'reader-toolbar agent-toolbar' }, [
    el('div', { class: 'breadcrumbs' }, [
      el('span', {}, 'Workspace'),
      el('span', {}, '›'),
      el('strong', {}, 'Activity omnibox'),
    ]),
    el('div', { class: 'reader-actions' }, [
      railToggle(railBody.closest('.agent-workspace')),
      toggle,
      runNow,
      el('a', { class: 'tiny-link agent-jobs-link', href: '#/agent-jobs' }, 'View all jobs'),
      el('button', {
        class: 'tiny-link toolbar-details',
        type: 'button',
        onclick: () => {
          latestAgentStatus = status;
          selectRailMode(railBody, 'setup');
        },
      }, 'View setup'),
    ]),
  ]);
}

function renderWelcome(stream, status) {
  stream.append(
    assistantMessage(
      'The activity router is ready.',
      'Use the omnibox for any workspace activity. I’ll identify what you need, choose the right path, and keep the working details in the side panel.'
    )
  );

  if (!status.assumedRole) {
    stream.append(
      assistantMessage(
        'One small setup item',
        'You can explore ideas here now. To let me create project work automatically, choose who I should act as in Settings.',
        [{ label: 'Choose a role', href: '#/settings' }],
        'notice'
      )
    );
  }
}

function buildComposer(stream, railBody, generation = renderGeneration) {
  const input = el('textarea', {
    name: 'agent-message',
    rows: '3',
    maxlength: '8000',
    placeholder: 'Ask anything or describe what you want done…',
    'aria-label': 'Ask or act from the Agent omnibox',
  });
  const count = el('span', { class: 'composer-count' }, '0 / 8,000');
  const send = el('button', { class: 'primary scenario-submit', type: 'button' }, 'Send');

  const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
  const speechSupported = typeof SpeechRecognitionCtor !== 'undefined';
  const mic = el('button', {
    class: 'composer-mic icon-button',
    type: 'button',
    'aria-label': 'Dictate message',
    title: speechSupported ? 'Dictate message' : 'Speech input is not supported in this browser',
    disabled: !speechSupported,
    dataset: speechSupported ? undefined : { forceDisabled: 'true' },
  }, icon('microphone', { size: 16 }));
  let recognition = null;
  let listening = false;
  const stopListening = () => {
    listening = false;
    mic.classList.remove('is-listening');
  };
  mic.addEventListener('click', () => {
    if (listening) {
      recognition?.stop();
      return;
    }
    try {
      recognition = new SpeechRecognitionCtor();
      recognition.lang = document.documentElement.lang || 'en-US';
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        if (!isCurrentComposer()) return;
        const transcript = Array.from(event.results).map((r) => r[0].transcript).join(' ').trim();
        if (!transcript) return;
        const sep = input.value && !/\s$/.test(input.value) ? ' ' : '';
        input.value = `${input.value}${sep}${transcript}`;
        input.dispatchEvent(new Event('input'));
        input.focus();
      };
      recognition.onerror = (event) => {
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          toast('Microphone access was not granted.', 'err');
        } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
          toast('Dictation failed. You can type your message instead.', 'err');
        }
      };
      recognition.onend = () => {
        stopListening();
        recognition = null;
      };
      recognition.start();
      listening = true;
      mic.classList.add('is-listening');
    } catch (_) {
      stopListening();
      toast('Dictation could not start in this browser.', 'err');
    }
  });

  let persistenceQueue = Promise.resolve();
  let persistedConversationId = null;
  let submitting = false;
  const isCurrentComposer = () => generation === renderGeneration
    && agentRouteActive()
    && stream.isConnected;

  const submit = async () => {
    if (!isCurrentComposer() || submitting) return;
    const text = input.value.trim();
    if (!text) return;
    submitting = true;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    send.disabled = true;
    send.textContent = 'Checking…';

    // Best-effort client-side guard: strip anything that looks like a secret
    // BEFORE it leaves the browser. `outgoing` is used for every downstream
    // path (local echo, routing, search, persistence) so no channel leaks the
    // original. The server redacts again — this is convenience, not a control.
    let scan;
    try {
      const { scanSecrets } = await loadSecretScanner();
      scan = scanSecrets(text);
    } catch (_) {
      submitting = false;
      if (isCurrentComposer()) {
        input.value = text;
        input.dispatchEvent(new Event('input'));
        send.disabled = false;
        send.textContent = 'Send';
        toast('The browser safety check could not load. Your message was not sent.', 'err');
      }
      return;
    }
    if (!isCurrentComposer()) {
      submitting = false;
      return;
    }
    const outgoing = scan.found ? scan.redacted : text;
    const targetConversationId = activeConversationId || persistedConversationId;

    const user = { role: 'user', text: outgoing };
    conversation.push(user);
    stream.append(renderConversationEntry(user, railBody));

    if (scan.found) {
      const types = scan.types.join(', ');
      toast(`Removed secrets before sending: ${types}.`, 'err');
      stream.append(
        assistantMessage(
          'Secrets removed before sending',
          `Your message looked like it contained secrets (${types}). They were replaced with «redacted» before it left this browser and before anything was saved. Please rotate anything that was already exposed elsewhere.`,
          [],
          'notice'
        )
      );
    }

    // Guest demo replay: the deterministic choice action — typed or restored
    // from a public (browser-local) transcript — runs the demo instead of the
    // documentation router. The card click lands here too on re-entry.
    if (!getAuthenticationState().authenticated && Boolean(getAuthenticationState().publicDemo && getAuthenticationState().publicDemo.run)) {
      const choiceRouter = await loadDemoChoiceRouter();
      const action = choiceRouter.parseChoiceAction(outgoing);
      if (action) {
        send.textContent = 'Building…';
        try {
          await runGuestDemoChoice(stream, { id: action.choiceId }, { appendUserMessage: false });
        } finally {
          submitting = false;
          if (isCurrentComposer()) {
            send.disabled = false;
            send.textContent = 'Send';
          }
        }
        return;
      }
    }

    const pending = assistantMessage('Routing your request…', 'Identifying the safest, most useful workspace path and gathering only the details it needs.');
    pending.classList.add('is-pending');
    pending.dataset.agentIntent = 'routing';
    stream.append(pending);
    scrollConversationToEnd();
    send.textContent = 'Thinking…';

    try {
      const result = await resolveOmniboxRequest(outgoing);
      if (!isCurrentComposer()) return;
      const entry = { role: 'assistant', routeResult: result };
      conversation.push(entry);
      pending.replaceWith(renderConversationEntry(entry, railBody));
      scrollConversationToEnd();
      showRailResult(railBody, result);
      // Public conversations stay browser-local: persisting is a tenant write, so
      // it waits for an identity the gateway has released past the terms gate.
      if (!publicMode()) {
        const attemptPersist = () => persistTurn(
          outgoing,
          result,
          generation,
          targetConversationId || persistedConversationId
        );
        persistenceQueue = persistenceQueue.then(async () => {
          const outcome = await attemptPersist();
          if (outcome.conversationId) persistedConversationId = outcome.conversationId;
          if (outcome.ok) return;
          toast('Couldn’t save this message — it’s shown here but not saved yet.', 'err');
          if (isCurrentComposer()) {
            stream.append(renderPersistFailureNotice(async () => {
              const retry = await attemptPersist();
              if (retry.conversationId) persistedConversationId = retry.conversationId;
              return retry.ok;
            }));
            scrollConversationToEnd();
          }
        });
      }
      // A build request runs a guided, human-in-the-loop flow inline in the chat.
      if (result.route && result.route.intent === 'build' && !result.requiresAuthentication) {
        void startBuildFlow(result.route, stream, railBody);
      }
    } catch (error) {
      if (!isCurrentComposer()) return;
      pending.replaceWith(
        assistantMessage(
          'I couldn’t route that request.',
          error.message || 'The workspace service did not respond. Your request was not applied or scheduled.',
          [{ label: 'Check workspace health', href: '#/troubleshooting' }],
          'error'
        )
      );
    } finally {
      submitting = false;
      if (isCurrentComposer()) {
        send.disabled = false;
        send.textContent = 'Send';
      }
    }
  };

  input.addEventListener('input', () => {
    count.textContent = `${input.value.length.toLocaleString()} / 8,000`;
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  });
  send.addEventListener('click', submit);

  // Attachments: mint -> PUT direct to GCS -> complete. Requires an already-
  // active conversation (mirrors targetConversationId's own resolution in
  // submit() above) — a brand-new, never-sent thread has nowhere server-side
  // to scope an attachment to yet.
  const chipRow = el('div', { class: 'attachment-chip-row' });
  const fileInput = el('input', { type: 'file', name: 'agent-attachment', multiple: true, class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true' });
  // Lazy, not fetched at mount: the public/anonymous Agent view reuses this
  // same buildComposer (hydratePublicAgent), which must never fire a tenant
  // network call just from rendering — only from an actual attach attempt.
  let attachmentTypesCache = null;
  const loadAttachmentTypes = async () => {
    if (attachmentTypesCache) return attachmentTypesCache;
    attachmentTypesCache = await api.getAttachmentTypes().catch(() => ({ types: {}, maxBytes: 20 * 1024 * 1024 }));
    const accept = Object.values(attachmentTypesCache.types).flatMap((t) => t.extensions).join(',');
    if (accept) fileInput.setAttribute('accept', accept);
    return attachmentTypesCache;
  };

  const handleFiles = async (files) => {
    if (!files.length || !isCurrentComposer()) return;
    const conversationId = activeConversationId || persistedConversationId;
    if (!conversationId) {
      toast('Send a message first, then you can attach files.', 'err');
      return;
    }
    const { maxBytes } = await loadAttachmentTypes();
    for (const file of files) {
      if (file.size > maxBytes) {
        toast(`"${file.name}" is larger than the ${Math.round(maxBytes / (1024 * 1024))}MB limit.`, 'err');
        continue;
      }
      void uploadAttachmentFile(conversationId, chipRow, file);
    }
  };

  const attach = el('button', {
    class: 'composer-attach icon-button',
    type: 'button',
    'aria-label': 'Attach files',
    title: 'Attach files',
  }, icon('paperclip', { size: 16 }));
  attach.addEventListener('click', () => {
    // Fire-and-forget: fileInput.click() must stay in the same synchronous
    // gesture-handling task to reliably open the native picker in all
    // browsers, so this can't be awaited first. Sets `accept` for next time
    // if this is the first attach attempt in this mount.
    void loadAttachmentTypes();
    fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    void handleFiles(files);
  });

  const askAttachments = el('button', {
    class: 'composer-ask-attachments',
    type: 'button',
    hidden: true,
    dataset: { forceDisabled: 'true' }, // enabled only once refreshAttachmentChips finds a ready attachment
  }, 'Ask about files');
  askAttachments.addEventListener('click', async () => {
    const conversationId = activeConversationId || persistedConversationId;
    const question = input.value.trim();
    if (!conversationId || !question) {
      toast('Type your question above, then click "Ask about files."', 'err');
      return;
    }
    input.value = '';
    input.dispatchEvent(new Event('input'));
    askAttachments.disabled = true;
    const pending = assistantMessage('Reading your attachments…', 'Searching the files attached to this conversation for an answer.');
    pending.classList.add('is-pending');
    stream.append(pending);
    scrollConversationToEnd();
    try {
      const { answer, citations = [] } = await api.askAboutAttachments(conversationId, question);
      if (!isCurrentComposer()) return;
      const sources = citations.length ? `\n\nSources: ${citations.map((c) => c.filename).join(', ')}` : '';
      pending.replaceWith(assistantMessage('Answer from your attachments', `${answer}${sources}`, [], 'notice'));
    } catch (error) {
      if (!isCurrentComposer()) return;
      pending.replaceWith(assistantMessage(
        'Could not answer from your attachments',
        error && error.message ? error.message : 'The request failed.',
        [],
        'error'
      ));
    } finally {
      if (isCurrentComposer()) setAskButtonEnabled(askAttachments, chipRow);
    }
  });

  const surface = el('div', { class: 'composer-surface' }, [
    input,
    chipRow,
    el('div', { class: 'composer-actions' }, [
      el('span', { class: 'privacy-chip' }, 'Intent-aware route'),
      count,
      el('span', { class: 'spacer' }),
      el('span', { class: 'composer-hint' }, 'Enter to send · Shift+Enter for a new line'),
      askAttachments,
      attach,
      fileInput,
      mic,
      send,
    ]),
  ]);
  surface.addEventListener('dragover', (event) => { event.preventDefault(); surface.classList.add('is-dragover'); });
  surface.addEventListener('dragleave', () => surface.classList.remove('is-dragover'));
  surface.addEventListener('drop', (event) => {
    event.preventDefault();
    surface.classList.remove('is-dragover');
    void handleFiles(Array.from((event.dataTransfer && event.dataTransfer.files) || []));
  });

  const suggestionRow = el('div', { class: 'suggestion-row' });
  const paintSuggestions = (payload) => {
    if (!isCurrentComposer()) return;
    const states = deriveSuggestionStates(payload);
    const ordered = SUGGESTION_CATALOG
      .map((item, index) => ({ item, index, verdict: states.get(item.intent) }))
      .sort((a, b) => (((a.verdict.sequence ?? a.index) - (b.verdict.sequence ?? b.index)) || (a.index - b.index)));
    clear(suggestionRow).append(...ordered.map(({ item, verdict }) => {
      const button = el('button', { type: 'button' }, item.label);
      if (verdict.state === 'disabled') {
        button.disabled = true;
        button.classList.add('is-disabled');
        // setComposerReady re-enables every composer button on ready; a denied
        // intent must survive that sweep until the server says otherwise.
        button.dataset.forceDisabled = 'true';
        button.title = suggestionTitle(verdict);
        return button;
      }
      if (verdict.state === 'active') {
        button.classList.add('is-active-intent');
        button.title = verdict.target
          ? `Sends to ${verdict.target.name} — the workflow step your role and gates allow.`
          : 'Routes to the workflow step that serves this intent.';
      }
      button.addEventListener('click', () => {
        input.value = item.prompt;
        input.dispatchEvent(new Event('input'));
        input.focus();
        if (verdict.state === 'active' && verdict.target) {
          chosenChatAgent = verdict.target;
          renderCurrentRail(railBody);
          paintSuggestions(chatAgentsCache);
        }
      });
      return button;
    }));
  };
  repaintSuggestions = paintSuggestions;
  // First paint is the static list; the gated states arrive with the same
  // server-decided payload the chat rail uses. Anonymous users never fetch it.
  paintSuggestions(chatAgentsCache);
  if (getAuthenticationState().authenticated) fetchChatAgents().then(paintSuggestions);
  return el('div', { class: 'chat-composer omnibox-composer' }, [
    suggestionRow,
    surface,
  ]);
}

// Intents whose previews read tenant state, so they are documentation-only for a
// public session. "Actual work" is gated server-side by EULA acceptance
// (services/gateway/src/eula.js), which the SPA no longer pre-checks: a blocked
// caller's mutation answers 403 EULA_REQUIRED and app.js opens the prompt from that.
const AUTHENTICATED_AGENT_INTENTS = new Set(['business', 'build', 'implementation', 'troubleshooting']);

async function resolveOmniboxRequest(text, agentOverride = null) {
  const router = await loadOmniboxRouter();
  let routed;
  let agentRefusal = null;
  const activeProj = resolveActiveProject();
  // Whichever agent the person is standing on: the live picker, or the step a
  // stored message was originally addressed to.
  const target = agentOverride && agentOverride.nodeId ? agentOverride : chosenChatAgent;
  // A public session gets BASIC RAG: the server router (POST /agent/message) needs
  // workspace:write, so here we classify in the browser and use only the public
  // reviewed-documentation search endpoint. This also avoids the refusal a tenant
  // call would answer mid-search (401 for a visitor, 403 EULA_REQUIRED for a caller
  // the terms gate holds), which would re-open a prompt they did not ask for.
  const session = getAuthenticationState();
  if (publicMode(session)) {
    routed = { route: router.classifyOmniboxIntent(text), enrichment: null, offline: true };
  } else {
    try {
      routed = await api.routeAgentMessage({
        input: text,
        projectId: activeProj.projectId,
        projectName: activeProj.projectName,
        ...(target ? { workflowId: target.workflowId, agentId: target.nodeId } : {}),
      });
    } catch (error) {
      // A refusal against the chosen agent is an answer, not a network blip: it
      // means a gate moved, a grant changed, or that step has no runtime bound.
      // Downgrading it to unscoped routing would run the message somewhere the
      // person did not ask, so the choice is dropped and the reason is shown.
      if (target && error && error.payload && error.payload.code) {
        agentRefusal = {
          code: error.payload.code,
          detail: error.payload.detail || error.message || 'That workflow agent cannot take this message.',
        };
        chosenChatAgent = null;
        chatAgentsCache = null;
        routed = { route: { intent: 'general', input: text, answer: agentRefusal.detail }, enrichment: null };
      } else {
        // Keep the workspace useful during a planner restart. The same deterministic
        // classifier runs in the browser as a no-mutation fallback; server routing
        // remains the authoritative pre-model safety gate during normal operation.
        routed = {
          route: router.classifyOmniboxIntent(text),
          enrichment: null,
          offline: true,
          warning: error.message || 'The server router was unavailable, so a local no-action route was used.',
        };
      }
    }
  }
  const route = routed.route || router.classifyOmniboxIntent(text);
  const base = {
    route,
    warning: routed.warning || null,
  };

  // The named agent said no. Nothing downstream may run: not a classifier-chosen
  // intent, because the person asked a specific step and the only honest answer is
  // the refusal.
  if (agentRefusal) return { ...base, agentRefused: agentRefusal, payload: {} };

  // Public mode is deliberately documentation-only. These intent previews are
  // useful for explaining what Agent can do, but must not query tenant state or
  // expose controls that can start work.
  if (publicMode(session) && AUTHENTICATED_AGENT_INTENTS.has(route.intent)) {
    return { ...base, requiresAuthentication: true, payload: {} };
  }

  if (route.intent === 'knowledge') {
    if (publicMode(session)) {
      const documentsResponse = await api.searchAgentKnowledge({ query: route.input })
        .catch((error) => ({ results: [], indexedFiles: 0, error: error.message }));
      const sources = {
        documents: documentsResponse.results || [],
        indexedFiles: documentsResponse.indexedFiles || 0,
        businesses: [],
        projects: [],
        jobs: [],
      };
      return {
        ...base,
        public: true,
        payload: {
          sources,
          scope: 'documentation',
          results: router.searchWorkspaceMemory(route.input, sources),
          unavailable: documentsResponse.error ? [documentsResponse.error] : [],
        },
      };
    }
    const [documentsResponse, memoryResponse, businessesResponse, projectsResponse, jobsResponse] = await Promise.all([
      api.searchAgentKnowledge({ query: route.input }).catch((error) => ({ results: [], indexedFiles: 0, error: error.message })),
      api.searchMemory({ query: route.input }).catch((error) => ({ results: [], scope: 'all', error: error.message })),
      api.getBusinesses().catch((error) => ({ businesses: [], error: error.message })),
      api.getProjects().catch((error) => ({ projects: [], error: error.message })),
      api.getJobs().catch((error) => ({ jobs: [], error: error.message })),
    ]);
    const sources = {
      documents: documentsResponse.results || [],
      indexedFiles: documentsResponse.indexedFiles || 0,
      businesses: businessesResponse.businesses || [],
      projects: projectsResponse.projects || [],
      jobs: jobsResponse.jobs || [],
    };
    // Server-side typed memory (scope-tagged) leads, then the live workspace blend.
    const memoryResults = (memoryResponse.results || []).map((record) => ({
      type: record.type || `Memory · ${record.scope}`,
      scope: record.scope,
      title: record.title,
      summary: record.summary,
      status: record.status || 'Saved',
      href: '#/agent',
    }));
    return {
      ...base,
      memoryDraft: routed.memoryDraft || null,
      payload: {
        sources,
        scope: memoryResponse.scope || 'all',
        results: [...memoryResults, ...router.searchWorkspaceMemory(route.input, sources)],
        unavailable: [documentsResponse.error, memoryResponse.error, businessesResponse.error, projectsResponse.error, jobsResponse.error].filter(Boolean),
      },
    };
  }

  if (route.intent === 'troubleshooting') {
    const [diagnostics, jobsResponse] = await Promise.all([
      api.getTroubleshooting().catch((error) => ({ checks: [], error: error.message })),
      api.getJobs().catch((error) => ({ jobs: [], error: error.message })),
    ]);
    return {
      ...base,
      payload: {
        ...router.summarizeTroubleshooting(diagnostics, jobsResponse.jobs || []),
        error: diagnostics.error || jobsResponse.error || null,
      },
    };
  }

  if (route.intent === 'business') {
    // The real 6-step pipeline runs on demand (the Prepare button in the rail).
    // When the server router was unreachable we fall back to the deterministic
    // client scaffold so the workspace still shows something offline.
    return {
      ...base,
      canPrepare: !routed.offline,
      payload: routed.offline ? router.buildBusinessWorkspace(route.input, {}) : null,
    };
  }

  if (route.intent === 'implementation') {
    const projectsResponse = await api.getProjects().catch((error) => ({ projects: [], error: error.message }));
    return {
      ...base,
      payload: {
        task: router.buildImplementationTask(route.input),
        projects: projectsResponse.projects || [],
        error: projectsResponse.error || null,
      },
    };
  }

  if (route.intent === 'general') {
    const analysis = routed.enrichment
      ? normalizeEnrichment({ enrichment: routed.enrichment })
      : {
          summary: route.answer,
          goal: route.input,
          audience: '',
          constraints: [],
          assumptions: [],
          questions: [],
          nextSteps: ['Clarify the intended outcome', 'Choose the workspace action that should happen next'],
          warnings: routed.warning ? [routed.warning] : [],
          provider: 'deterministic fallback',
          model: 'No model call',
        };
    return { ...base, analysis, payload: { analysis } };
  }

  return { ...base, payload: {} };
}

function normalizeEnrichment(response) {
  const source = response && (response.enrichment || response.enriched || response.result || response.analysis || response);
  if (typeof source === 'string') {
    return { summary: source, goal: '', audience: '', constraints: [], assumptions: [], questions: [], nextSteps: [], warnings: [], provider: response.provider, model: response.model };
  }
  return {
    summary: source.summary || source.message || source.enrichedContext || 'I organized the information you shared.',
    goal: source.goal || source.outcome || (Array.isArray(source.goals) ? source.goals.join(' · ') : ''),
    audience: source.audience || source.customer || source.targetUsers || '',
    constraints: textArray(source.constraints),
    assumptions: textArray(source.assumptions),
    questions: textArray(source.questions || source.openQuestions || source.missingInformation),
    nextSteps: textArray(source.nextSteps || source.recommendations || source.suggestedActions || source.suggestedNextSteps),
    details: source.details || source.enrichedContext || source.clarifiedBrief || '',
    warnings: textArray(source.warnings),
    usedFallback: Boolean(source.provenance && source.provenance.usedFallback),
    provider: response.provider || source.provider || source.provenance && source.provenance.provider || 'local',
    model: response.model || source.model || source.provenance && source.provenance.model || 'configured model',
  };
}

function textArray(value) {
  if (!Array.isArray(value)) return value ? [String(value)] : [];
  return value.map((item) => typeof item === 'string' ? item : item && (item.text || item.question || item.label) || JSON.stringify(item)).filter(Boolean);
}

function renderConversationEntry(entry, railBody) {
  if (entry.role === 'user') return userMessage(entry.text);
  if (entry.routeResult) return renderRoutedConversation(entry.routeResult, railBody);
  if (entry.stored) return renderStoredAssistant(entry.stored, railBody);
  const analysis = entry.analysis;
  const message = assistantMessage(
    analysis.goal ? 'Here’s what I heard.' : 'I’ve organized that.',
    analysis.summary,
    [{ label: 'View details', action: async () => {
      const router = await loadOmniboxRouter();
      showRailResult(railBody, { route: router.classifyOmniboxIntent(analysis.goal || analysis.summary), analysis, payload: { analysis } });
    } }]
  );
  const body = message.querySelector('.message-copy');
  if (analysis.goal) body.append(el('p', { class: 'friendly-highlight' }, [el('strong', {}, 'The outcome: '), analysis.goal]));
  if (analysis.audience) body.append(el('p', {}, [el('strong', {}, 'For: '), analysis.audience]));
  if (analysis.nextSteps.length) {
    body.append(el('div', { class: 'friendly-next-steps' }, [
      el('strong', {}, 'A good next move'),
      el('ol', {}, analysis.nextSteps.slice(0, 4).map((step) => el('li', {}, step))),
    ]));
  }
  if (analysis.questions.length) {
    body.append(el('div', { class: 'friendly-questions' }, [
      el('strong', {}, 'A few things worth deciding'),
      el('ul', {}, analysis.questions.slice(0, 4).map((question) => el('li', {}, question))),
    ]));
  }
  return message;
}

/** The dynamic assistant copy for a routed result (reused for stored transcripts). */
function routedCopy(result) {
  const { route = {}, payload = {} } = result || {};
  if (result.requiresAuthentication) {
    return 'Sign in to use private workspace data or start Agent work. Public access remains limited to reviewed ADLC documentation.';
  }
  if (result.agentRefused) return result.agentRefused.detail;
  if (route.intent === 'knowledge') {
    if (result.public) {
      return payload.results?.length
        ? `I found ${payload.results.length} relevant match${payload.results.length === 1 ? '' : 'es'} in the reviewed documentation.`
        : 'I searched the reviewed documentation but did not find a matching passage.';
    }
    return payload.results?.length
      ? `I found ${payload.results.length} relevant workspace ${payload.results.length === 1 ? 'record' : 'records'} across memory, projects, and recent activity.`
      : 'I checked the connected workspace sources but did not find a matching record. I won’t invent a document or memory that is not connected.';
  }
  if (route.intent === 'troubleshooting') {
    return payload.headline ? `${payload.headline}. I also checked ${payload.signals?.length || 0} recent warning or error log signals.` : route.answer;
  }
  if (route.intent === 'business') {
    return !payload || !payload.stages
      ? 'This looks like business work. Open the result and press “Prepare business plan” to run the fraud gate, revenue metrics, memory, spec breakdown, UI mockup, and scheduling.'
      : payload.blocked || payload.fraud?.level === 'high'
        ? 'The fraud gate found high-risk signals, so I stopped before scheduling work. Review the flagged claims in the side panel.'
        : 'I ran the full business pipeline. Review the fraud gate, revenue metrics, memory, segments, and UI mockup in the side panel.';
  }
  if (route.intent === 'implementation' && !payload.projects?.length) {
    return 'I drafted the implementation task. Connect or create a project before confirming the task in the side panel.';
  }
  if (route.intent === 'general' && result.analysis?.summary) {
    return result.analysis.summary;
  }
  return route.answer;
}

function chipTone(intent) {
  return intent === 'unsafe' ? 'red' : intent === 'business' ? 'green' : 'blue';
}

function renderRoutedConversation(result, railBody) {
  const { route } = result;
  const links = result.requiresAuthentication
    ? [{ label: 'Sign in to continue', href: '#/settings' }]
    : result.agentRefused || route.intent === 'build'
      ? []
      : [{ label: route.intent === 'implementation' ? 'Review task' : 'Open result', action: () => showRailResult(railBody, result) }];
  if (route.intent === 'troubleshooting' && !result.requiresAuthentication) {
    links.push({ label: 'Full diagnostics', href: '#/troubleshooting' });
  }
  if (route.intent === 'knowledge' && !result.public) links.push({ label: 'Browse projects', href: '#/projects' });
  const message = assistantMessage(route.title, routedCopy(result), links, `intent-message intent-${route.intent}`);
  message.dataset.agentIntent = route.intent;
  const body = message.querySelector('.message-copy');
  body.prepend(el('span', { class: `intent-route-chip tone-${chipTone(route.intent)}` }, route.label));
  if (result.warning) body.append(el('p', { class: 'intent-warning' }, result.warning));
  return message;
}

/** Re-render a persisted assistant turn. "Open result" re-routes the original input live (read-only, no mutation). */
function renderStoredAssistant(stored, railBody) {
  const intent = stored.intent || 'general';
  const links = (stored.input && intent !== 'build') ? [{ label: 'Open result', action: async () => {
    try {
      // Re-run against the step that answered originally, not whatever the
      // picker happens to hold now: a historical "Open result" re-asks the same
      // agent, and the gateway re-authorizes it (the gate may have moved).
      showRailResult(railBody, await resolveOmniboxRequest(stored.input, stored.agent));
    } catch (error) {
      toast(error.message, 'err');
    }
  } }] : [];
  const message = assistantMessage(stored.title || 'Result', stored.copy || '', links, `intent-message intent-${intent}`);
  message.dataset.agentIntent = intent;
  const body = message.querySelector('.message-copy');
  if (stored.label) body.prepend(el('span', { class: `intent-route-chip tone-${chipTone(intent)}` }, stored.label));
  if (stored.agent && stored.agent.name) {
    body.prepend(el('span', { class: 'intent-route-chip tone-blue' }, stored.agent.name));
  }
  if (stored.warning) body.append(el('p', { class: 'intent-warning' }, stored.warning));
  return message;
}

/* --------------------------- Conversation threads ----------------------- */

/** The `<id>` from `#/agent/<id>` ('new' = explicit fresh thread; null = bare #/agent). */
function parseWorkspaceId() {
  const parts = window.location.hash.replace(/^#\/?/, '').split('/');
  return parts[0] === 'agent' && parts[1] ? parts[1] : null;
}

function hydrateMessages(messages) {
  return (messages || []).map((message) => (message.role === 'user'
    ? { role: 'user', text: message.text }
    : { role: 'assistant', stored: message }));
}

function compactAssistant(userText, result) {
  const route = result.route || {};
  return {
    role: 'assistant',
    intent: route.intent || 'general',
    title: route.title || 'Result',
    copy: routedCopy(result),
    label: route.label || '',
    warning: result.warning || '',
    input: userText,
    ...(chatAgentRef(result) ? { agent: chatAgentRef(result) } : {}),
  };
}

/**
 * The identity the gateway resolved for this turn. Stored on both messages so a
 * re-opened thread says which workflow step answered, rather than reading as a
 * general-router reply. Taken from the response and never from the picker: the
 * server is what decided the agent was reachable.
 */
function chatAgentRef(result) {
  const agent = result && result.agent;
  if (!agent || !agent.workflowId || !agent.nodeId) return null;
  return { workflowId: agent.workflowId, nodeId: agent.nodeId, name: agent.name };
}

async function persistTurn(userText, result, generation, conversationId) {
  if (publicMode()) return { ok: true, conversationId: null };
  let targetConversationId = conversationId;
  try {
    if (!targetConversationId && generation === renderGeneration && agentRouteActive()) {
      targetConversationId = activeConversationId;
    }
    if (!targetConversationId) {
      const created = await api.createConversation({});
      targetConversationId = created.conversation.id;
      if (generation === renderGeneration && agentRouteActive()) {
        activeConversationId = targetConversationId;
        try { window.history.replaceState(null, '', `#/agent/${targetConversationId}`); } catch (_) { /* ignore */ }
      }
    }
    await api.appendConversationMessages(targetConversationId, [
      { role: 'user', text: userText, ...(chatAgentRef(result) ? { agent: chatAgentRef(result) } : {}) },
      compactAssistant(userText, result),
    ]);
    if (agentRouteActive()) void refreshThreadRail();
    return { ok: true, conversationId: targetConversationId };
  } catch (error) {
    // A persistence failure should never break the live conversation — the
    // caller decides how to surface it and offers a retry.
    return { ok: false, conversationId: targetConversationId, error };
  }
}

/** Non-blocking notice appended when persistTurn() fails. Never touches the
 * already-rendered optimistic bubbles — only offers a way to retry the save,
 * and removes itself once a retry succeeds. */
function renderPersistFailureNotice(onRetry) {
  const notice = assistantMessage(
    'Not saved yet',
    'This exchange is shown here, but the last message wasn’t saved to your conversation history.',
    [{ label: 'Retry save', action: () => { void attempt(); } }],
    'notice message-persist-error'
  );
  const button = notice.querySelector('.message-links button');
  async function attempt() {
    button.disabled = true;
    button.textContent = 'Retrying…';
    const ok = await onRetry();
    if (ok) { notice.remove(); return; }
    button.disabled = false;
    button.textContent = 'Retry save';
    toast('Still couldn’t save this message. You can try again.', 'err');
  }
  return notice;
}

async function refreshThreadRail() {
  if (publicMode()) return;
  const host = document.querySelector('.conversation-thread-list');
  if (!host) return;
  const { conversations = [] } = await api.listConversations().catch(() => ({ conversations: [] }));
  clear(host);
  if (!conversations.length) {
    host.append(el('p', { class: 'rail-copy' }, 'No conversations yet. Start one below.'));
    return;
  }
  for (const summary of conversations) host.append(threadItem(summary));
}

// Attachments belong to the conversation record on the server, not to any one
// composer instance, so — like refreshThreadRail above — these live at module
// scope and re-query the live DOM rather than closing over buildComposer state.
const ATTACHMENT_STATUS_LABEL = Object.freeze({
  pending: 'Uploading…',
  processing: 'Processing…',
  ready: 'Ready',
  unsupported: 'Not indexed',
  failed: 'Failed',
});

function composerElements() {
  const root = document.querySelector('[data-agent-composer]');
  return {
    chipRow: root && root.querySelector('.attachment-chip-row'),
    askButton: root && root.querySelector('.composer-ask-attachments'),
  };
}

function setAskButtonEnabled(askButton, chipRow) {
  if (!askButton) return;
  const hasReady = !!(chipRow && chipRow.querySelector('.attachment-chip.is-ready'));
  askButton.hidden = !hasReady;
  askButton.disabled = !hasReady;
}

function attachmentChip(conversationId, attachment) {
  const statusEl = el('span', { class: 'attachment-chip-status' }, ATTACHMENT_STATUS_LABEL[attachment.status] || attachment.status);
  const chip = el('span', {
    class: `attachment-chip is-${attachment.status}`,
    dataset: attachment.attachmentId ? { attachmentId: attachment.attachmentId } : undefined,
  }, [
    icon('file', { size: 12 }),
    el('span', { class: 'attachment-chip-name' }, attachment.filename),
    statusEl,
    el('button', {
      type: 'button',
      class: 'attachment-chip-remove',
      'aria-label': `Remove ${attachment.filename}`,
      title: 'Remove attachment',
      onclick: async () => {
        // Read the LIVE attribute, not the `attachment` param captured at chip
        // creation — setChipStatus() updates chip.dataset.attachmentId on the
        // DOM node once mint resolves, but never mutates this closure's object.
        const currentId = chip.dataset.attachmentId;
        if (!currentId) {
          chip.remove(); // never persisted server-side (mint failed) — dismiss locally
          const { chipRow, askButton } = composerElements();
          setAskButtonEnabled(askButton, chipRow);
          return;
        }
        chip.classList.add('is-removing');
        try {
          await api.deleteAttachment(conversationId, currentId);
          chip.remove();
          const { chipRow, askButton } = composerElements();
          setAskButtonEnabled(askButton, chipRow);
        } catch (_) {
          toast('Could not remove the attachment.', 'err');
          chip.classList.remove('is-removing');
        }
      },
    }, '×'),
  ]);
  return chip;
}

function setChipStatus(chip, status, label) {
  chip.className = `attachment-chip is-${status}`;
  chip.querySelector('.attachment-chip-status').textContent = label || ATTACHMENT_STATUS_LABEL[status] || status;
  const { chipRow, askButton } = composerElements();
  setAskButtonEnabled(askButton, chipRow);
}

/** Populate the chip row for the conversation now active — called once the
 * bootstrap flow resolves activeConversationId (buildComposer runs earlier,
 * before that's known). */
async function refreshAttachmentChips(conversationId) {
  const { chipRow, askButton } = composerElements();
  if (!chipRow) return;
  clear(chipRow);
  if (!conversationId) {
    setAskButtonEnabled(askButton, chipRow);
    return;
  }
  const { attachments = [] } = await api.listAttachments(conversationId).catch(() => ({ attachments: [] }));
  for (const attachment of attachments) chipRow.append(attachmentChip(conversationId, attachment));
  setAskButtonEnabled(askButton, chipRow);
}

async function uploadAttachmentFile(conversationId, chipRow, file) {
  const chip = attachmentChip(conversationId, { filename: file.name, status: 'pending' });
  chipRow.append(chip);
  try {
    const minted = await api.mintAttachmentUpload(conversationId, {
      filename: file.name,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
    });
    chip.dataset.attachmentId = minted.attachmentId;
    await uploadToSignedUrl(minted.uploadUrl, file, {
      onProgress: (fraction) => setChipStatus(chip, 'pending', `Uploading ${Math.round(fraction * 100)}%`),
    });
    setChipStatus(chip, 'processing');
    const { attachment } = await api.completeAttachmentUpload(conversationId, minted.attachmentId);
    setChipStatus(chip, attachment.status);
  } catch (error) {
    setChipStatus(chip, 'failed');
    toast(`Could not attach "${file.name}": ${error && error.message ? error.message : 'upload failed'}.`, 'err');
  }
}

function buildThreadRail(summaries) {
  const newChat = el('button', { class: 'conversation-new', type: 'button' }, '+ New chat');
  newChat.addEventListener('click', () => {
    // Browsers do not fire `hashchange` when the hash is unchanged, so
    // clicking this while already on the unsent "new" thread would otherwise
    // be a silent no-op. Re-run the same reset a real navigation would trigger.
    if (location.hash === '#/agent/new') {
      const view = document.getElementById('view');
      if (view) void renderAgent(clear(view)).catch(() => { /* app.js's render() has a try/catch this bypass skips */ });
      return;
    }
    window.location.hash = '#/agent/new';
  });
  const list = el('div', { class: 'conversation-thread-list' }, summaries.length
    ? summaries.map((summary) => threadItem(summary))
    : [el('p', { class: 'rail-copy' }, 'No conversations yet. Start one below.')]);
  return el('aside', { class: 'conversation-rail', 'aria-label': 'Conversations' }, [
    el('div', { class: 'conversation-rail-head' }, [el('strong', {}, 'Conversations'), newChat]),
    list,
  ]);
}

function threadItem(summary) {
  const active = summary.id === activeConversationId;
  const open = el('a', { class: 'conversation-thread-open', href: `#/agent/${summary.id}` }, [
    el('strong', {}, summary.title || 'New conversation'),
    el('small', {}, `${summary.messageCount || 0} message${summary.messageCount === 1 ? '' : 's'}`),
  ]);
  const rename = el('button', { class: 'conversation-thread-rename', type: 'button', 'aria-label': 'Rename conversation', title: 'Rename' }, '✎');
  rename.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); startRename(open, summary); });
  const del = el('button', { class: 'conversation-thread-delete', type: 'button', 'aria-label': 'Delete conversation', title: 'Delete' }, '×');
  del.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      await api.deleteConversation(summary.id);
      if (summary.id === activeConversationId) window.location.hash = '#/agent';
      else void refreshThreadRail();
    } catch (error) {
      toast(error.message, 'err');
    }
  });
  return el('div', { class: `conversation-thread ${active ? 'active' : ''}`.trim(), dataset: { threadId: summary.id } }, [open, rename, del]);
}

/** Inline rename: replace the row with a text input; Enter/blur commits, Escape cancels. */
function startRename(open, summary) {
  const row = open.closest('.conversation-thread');
  if (!row) return;
  const input = el('input', { name: 'conversation-title', class: 'conversation-rename-input', type: 'text', maxlength: '120', value: summary.title || '', 'aria-label': 'Conversation title' });
  const commit = async () => {
    const title = input.value.trim();
    if (title && title !== summary.title) {
      try { await api.renameConversation(summary.id, title); } catch (error) { toast(error.message, 'err'); }
    }
    void refreshThreadRail();
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
    else if (event.key === 'Escape') { input.value = summary.title || ''; input.blur(); }
  });
  input.addEventListener('blur', commit, { once: true });
  clear(row).append(input);
  input.focus();
  input.select();
}

/* --------------------------- Guided build flow -------------------------- */

/** Derive a project name from a build request ("Create medical transcription software"). */
function projectNameFromGoal(goal) {
  const stripped = String(goal || '')
    .replace(/^\s*(?:please\s+|can you\s+|i want (?:you )?to\s+)?(?:create|build|make|develop|design|prototype|scaffold|architect|spin up|stand up|kick off|start building)\s+(?:a |an |the |me a )?/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const name = (stripped || 'New product').slice(0, 80).replace(/[.!?]+$/, '');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Append a concise assistant note to the active thread's transcript. */
function persistNote(intent, copy) {
  if (publicMode() || !activeConversationId) return;
  api.appendConversationMessages(activeConversationId, [{ role: 'assistant', intent, title: 'Build', copy }])
    .then(() => refreshThreadRail())
    .catch(() => { /* a note that fails to persist should not break the flow */ });
}

/** Human-in-the-loop build flow appended to the chat: resolve/create project → hand to planner. */
async function startBuildFlow(route, stream, railBody) {
  const card = el('article', { class: 'conversation-message assistant build-flow' }, [
    el('div', { class: 'message-avatar' }, 'S'),
    el('div', { class: 'message-copy build-flow-body' }),
  ]);
  stream.append(card);
  const body = card.querySelector('.build-flow-body');
  let projects = [];
  try { projects = (await api.getProjects()).projects || []; } catch (_) { /* offline: still allow create */ }
  const selected = state.currentProjectId ? projects.find((project) => project.id === state.currentProjectId) : null;
  renderBuildProjectStep(body, { goal: route.input, selected, projects, railBody });
  card.scrollIntoView({ behavior: 'smooth', block: 'end' });
}

function buildStepHead(body, title, sub) {
  clear(body).append(el('strong', { class: 'message-title' }, title), sub ? el('p', {}, sub) : null);
}

function renderBuildProjectStep(body, ctx) {
  buildStepHead(body, 'Step 1 · Project', ctx.selected
    ? `Use the selected project “${ctx.selected.name}”, create a new one, or pick another.`
    : 'No project is selected. Create a new project or pick an existing one.');
  const actions = el('div', { class: 'build-flow-actions' });
  if (ctx.selected) {
    const useBtn = el('button', { class: 'primary', type: 'button' }, `Use “${ctx.selected.name}”`);
    useBtn.addEventListener('click', () => renderBuildPlannerStep(body, { ...ctx, project: ctx.selected }));
    actions.append(useBtn);
  }
  const createBtn = el('button', { class: ctx.selected ? '' : 'primary', type: 'button' }, 'Create new project');
  createBtn.addEventListener('click', () => renderBuildCreateStep(body, ctx));
  actions.append(createBtn);
  if (ctx.projects.length) {
    const picker = el('select', { name: 'project-picker', 'aria-label': 'Existing project' }, [
      el('option', { value: '' }, 'Pick an existing project…'),
      ...ctx.projects.map((project) => el('option', { value: project.id }, project.name || project.id)),
    ]);
    picker.addEventListener('change', () => {
      const project = ctx.projects.find((candidate) => candidate.id === picker.value);
      if (project) { setCurrentProject(project.id); renderBuildPlannerStep(body, { ...ctx, project }); }
    });
    body.append(picker);
  }
  body.append(actions);
}

async function renderBuildCreateStep(body, ctx) {
  buildStepHead(body, 'Step 1 · Create project', 'Confirm the team and name. This creates a business-backed project the planner can pick up.');
  const nameInput = el('input', { name: 'project-name', type: 'text', maxlength: '120', value: projectNameFromGoal(ctx.goal), 'aria-label': 'Project name' });
  const teamSelect = el('select', { name: 'project-team', 'aria-label': 'Team' }, [el('option', { value: '' }, 'Loading teams…')]);
  const feedback = el('div', { class: 'task-create-feedback', role: 'status', 'aria-live': 'polite' });
  const create = el('button', { class: 'primary', type: 'button', disabled: true }, 'Create project');
  const back = el('button', { class: '', type: 'button' }, 'Back');
  back.addEventListener('click', () => renderBuildProjectStep(body, ctx));
  try {
    const teams = (await api.getTeams()).teams || [];
    if (!teams.length) {
      clear(teamSelect).append(el('option', { value: '' }, 'No teams — connect Linear in Settings'));
    } else {
      clear(teamSelect).append(...teams.map((team) => el('option', { value: team.id }, team.name || team.id)));
      create.disabled = false;
    }
  } catch (_) {
    clear(teamSelect).append(el('option', { value: '' }, 'Could not load teams'));
  }
  create.addEventListener('click', async () => {
    if (!teamSelect.value || !nameInput.value.trim()) return;
    create.disabled = true;
    create.textContent = 'Creating…';
    feedback.className = 'task-create-feedback';
    try {
      const name = nameInput.value.trim();
      const response = await api.createBusiness({ name, description: ctx.goal, createNewProject: true, teamId: teamSelect.value, projectName: name });
      const business = response.business || {};
      const project = business.project || { id: business.projectId, name };
      if (project.id) setCurrentProject(project.id);
      persistNote('build', `Created project “${name}”.`);
      renderBuildPlannerStep(body, { ...ctx, project: { id: project.id, name: project.name || name } });
    } catch (error) {
      create.disabled = false;
      create.textContent = 'Create project';
      feedback.classList.add('error');
      feedback.textContent = error.message;
    }
  });
  body.append(formField('Team', teamSelect), formField('Project name', nameInput), el('div', { class: 'build-flow-actions' }, [create, back]), feedback);
}

function renderBuildPlannerStep(body, ctx) {
  const project = ctx.project || {};
  const label = project.name || project.id;
  buildStepHead(body, 'Step 2 · Planner', `Project “${label}” is ready. Move it to the planner to break it into milestones and tasks?`);
  const feedback = el('div', { class: 'task-create-feedback', role: 'status', 'aria-live': 'polite' });
  const start = el('button', { class: 'primary', type: 'button' }, 'Start planning');
  const notYet = el('button', { class: '', type: 'button' }, 'Not yet');
  notYet.addEventListener('click', () => {
    buildStepHead(body, 'Project ready', `“${label}” is set up. Ask me anything else, or say “start planning” when you’re ready.`);
  });
  start.addEventListener('click', async () => {
    start.disabled = true;
    start.textContent = 'Queuing…';
    feedback.className = 'task-create-feedback';
    try {
      const { conversationId, runId } = await api.enqueueProject({ projectId: project.id, projectName: project.name });
      // The durable path answers with its run id; the legacy queue path does not
      // start one, and the Repository tab says so rather than guessing.
      bindPipelineRun(runId, { announce: true });
      refreshRailTabs(ctx.railBody || body);
      persistNote('build', `Queued “${label}” for the planner.`);
      buildStepHead(body, 'Queued for planning', `“${label}” is queued. I’ll break it into milestones and tasks — follow progress below or in the Activity tab. You can keep chatting.`);
      // Stream the planner's intermittent responses live into the conversation.
      if (conversationId) {
        const streamLog = el('div', { class: 'agent-stream-log' });
        body.append(streamLog);
        api.openAgentStream(conversationId, (event) => {
          const prefix = event.level && event.level !== 'info' ? `[${event.level}] ` : '';
          streamLog.append(el('div', { class: `agent-stream-line ${event.level || 'info'}` }, `${prefix}${event.message || ''}`));
        }).catch(() => { /* stream is best-effort; the Activity tab remains the source of truth */ });
      }
    } catch (error) {
      start.disabled = false;
      start.textContent = 'Start planning';
      feedback.classList.add('error');
      feedback.textContent = error.status === 403 ? 'Assume a role in Settings before starting the planner.' : error.message;
      if (error.status === 403) feedback.append(el('a', { href: '#/settings', style: 'margin-left:6px' }, 'Open Settings'));
    }
  });
  body.append(el('div', { class: 'build-flow-actions' }, [start, notYet]), feedback);
}

function renderIntentRail(host, result) {
  const route = result.route || {
    intent: 'general',
    title: 'Workspace result',
    label: 'Response',
    answer: 'The workspace returned a result without routing details.',
  };
  host.dataset.agentIntent = route.intent;
  if (result.requiresAuthentication) {
    clear(host).append(
      railIntro('Sign in to continue', 'This request needs private workspace context or can start work, so it is unavailable in public mode.'),
      el('section', { class: 'route-policy-card', dataset: { panelSection: 'authentication' } }, [
        el('span', { class: 'route-policy-icon', 'aria-hidden': 'true' }, '◇'),
        el('strong', {}, 'Your private workspace stays protected'),
        el('p', {}, 'Sign in to use organization data, project history, diagnostics, or Agent actions.'),
      ]),
      el('a', { class: 'rail-action-link', href: '#/settings' }, 'Sign in to continue'),
    );
    return;
  }
  if (route.intent === 'business') return renderBusinessRail(host, result);
  if (route.intent === 'knowledge') return renderKnowledgeRail(host, result);
  if (route.intent === 'troubleshooting') return renderTroubleshootingRail(host, result);
  if (route.intent === 'implementation') return renderImplementationRail(host, result);
  if (route.intent === 'general' && result.analysis) return renderAgentRail(host, null, result.analysis);

  clear(host).append(
    railIntro(route.title, route.intent === 'unsafe' ? 'This request stopped at the policy gate. No model, search, tool, or task action ran.' : 'A direct response from the activity router.'),
    el('section', { class: `route-policy-card ${route.intent}`, dataset: { panelSection: route.intent === 'unsafe' ? 'policy' : 'response' } }, [
      el('span', { class: 'route-policy-icon', 'aria-hidden': 'true' }, route.intent === 'unsafe' ? '◇' : '✳'),
      el('strong', {}, route.intent === 'unsafe' ? 'Lawful, human-positive work only' : route.label),
      el('p', {}, route.answer),
    ]),
    route.intent === 'unsafe'
      ? el('section', { dataset: { panelSection: 'safe-alternatives' } }, [
          el('div', { class: 'rail-section-label' }, 'What I can help with'),
          el('ul', { class: 'rail-list' }, [
            el('li', {}, 'Fraud prevention, scam detection, and customer protection'),
            el('li', {}, 'Ethical marketing and transparent sales copy'),
            el('li', {}, 'A legitimate business model that creates real customer value'),
          ]),
        ])
      : el('p', { class: 'rail-copy route-ready-copy' }, 'Try a business question, a workspace-memory search, a troubleshooting request, or an implementation change next.')
  );
}

function renderKnowledgeRail(host, result) {
  const payload = result.payload || {};
  const results = payload.results || [];
  const sourceCounts = result.public
    ? [['Documents', payload.sources?.indexedFiles || 0]]
    : [
        ['Documents', payload.sources?.indexedFiles || 0],
        ['Business memory', payload.sources?.businesses?.length || 0],
        ['Projects', payload.sources?.projects?.length || 0],
        ['Activity', payload.sources?.jobs?.length || 0],
      ];
  clear(host).append(
    railIntro(
      result.public ? 'Reviewed documentation' : 'Workspace memory',
      result.public
        ? 'Searched the bounded public documentation index. No tenant memory or workspace records were queried.'
        : `Searched typed memory${payload.scope && payload.scope !== 'all' ? ` (${payload.scope} scope)` : ' across all scopes'} plus connected records. Results show their real source type.`
    ),
    !result.public && result.memoryDraft ? memoryDraftBlock(result.memoryDraft) : null,
    el('section', { class: 'knowledge-source-grid', dataset: { panelSection: 'sources' }, 'aria-label': 'Searched sources' }, sourceCounts.map(([label, count]) =>
      el('div', {}, [el('strong', {}, String(count)), el('span', {}, label)])
    )),
    payload.unavailable?.length
      ? el('div', { class: 'rail-inline-notice warning' }, `Some sources were unavailable: ${payload.unavailable.join(' · ')}`)
      : null,
    el('div', { class: 'rail-section-label' }, `Matches · ${results.length}`),
    results.length
      ? el('div', { class: 'knowledge-results', dataset: { panelSection: 'matches' } }, results.map((match, index) =>
          el('a', { class: 'knowledge-result-card', href: match.href || '#/agent', dataset: { sourceType: match.type, ...(match.scope ? { scope: match.scope } : {}) } }, [
            el('span', { class: 'knowledge-result-number' }, String(index + 1).padStart(2, '0')),
            el('div', {}, [
              match.scope ? el('span', { class: `memory-scope-chip scope-${match.scope}`, dataset: { scope: match.scope } }, match.scope) : null,
              el('small', {}, `${match.type} · ${match.status}`),
              el('strong', {}, match.title),
              el('p', {}, match.summary),
            ]),
          ])
        ))
      : emptyRail('No connected match', 'The search completed, but no stored memory, business, project, or activity record matched this request.'),
    el('p', { class: 'rail-copy knowledge-honesty' }, result.public
      ? 'Public results come only from a bounded lexical index of reviewed README/docs files. Sign in to search private workspace memory.'
      : 'Document results come from a bounded lexical index of connected README/docs files; typed memory (user, business, project, task, workspace) is searched live. Semantic vector retrieval is not connected yet.')
  );
}

/**
 * A confirm-before-write block for "remember this" phrasing. The server only
 * proposes a draft from free text; nothing is persisted until the user clicks.
 */
function memoryDraftBlock(draft) {
  const scopes = ['user', 'business', 'project', 'task', 'workspace'];
  const scope = el('select', { name: 'memory-scope', 'aria-label': 'Memory scope' }, scopes.map((value) =>
    el('option', { value, selected: value === draft.scope ? 'selected' : null }, value)
  ));
  const title = el('input', { name: 'memory-title', type: 'text', maxlength: '160', value: draft.title || '', 'aria-label': 'Memory title' });
  const text = el('textarea', { name: 'memory-text', rows: '3', maxlength: '2000', 'aria-label': 'What to remember' }, draft.text || '');
  const save = el('button', { class: 'primary', type: 'button' }, 'Save to memory');
  const feedback = el('div', { class: 'task-create-feedback', role: 'status', 'aria-live': 'polite' });
  save.addEventListener('click', async () => {
    if (!text.value.trim()) { feedback.className = 'task-create-feedback error'; feedback.textContent = 'Add something to remember first.'; return; }
    save.disabled = true;
    save.textContent = 'Saving…';
    feedback.className = 'task-create-feedback';
    try {
      const response = await api.saveMemory({ scope: scope.value, title: title.value.trim(), text: text.value.trim() });
      save.textContent = 'Saved to memory';
      feedback.classList.add('success');
      feedback.textContent = `Saved to ${response.memory?.scope || scope.value} memory.`;
    } catch (error) {
      save.disabled = false;
      save.textContent = 'Try saving again';
      feedback.classList.add('error');
      feedback.textContent = error.message;
    }
  });
  return el('section', { class: 'memory-draft-card', dataset: { panelSection: 'memory-draft' } }, [
    el('div', { class: 'rail-section-label' }, 'Save to memory'),
    el('p', { class: 'rail-copy' }, 'You asked me to remember this. Review and confirm — nothing is saved until you click.'),
    formField('Scope', scope),
    formField('Title', title),
    formField('What to remember', text),
    save,
    feedback,
  ]);
}

function renderTroubleshootingRail(host, result) {
  const payload = result.payload || {};
  const counts = payload.counts || { ok: 0, warning: 0, error: 0 };
  const checks = payload.checks || [];
  const signals = payload.signals || [];
  clear(host).append(
    railIntro(payload.headline || 'Troubleshooting result', 'Live readiness checks plus recent warning and error steps from retained agent run logs.'),
    el('section', { class: 'troubleshooting-summary-grid', dataset: { panelSection: 'diagnostics' }, 'aria-label': 'Diagnostic summary' }, [
      summaryStat(counts.ok || 0, 'Ready', 'green'),
      summaryStat(counts.warning || 0, 'Attention', 'amber'),
      summaryStat(counts.error || 0, 'Blocked', 'red'),
    ]),
    payload.error ? el('div', { class: 'rail-inline-notice warning' }, payload.error) : null,
    el('div', { class: 'rail-section-label' }, 'Readiness checks'),
    checks.length
      ? el('div', { class: 'diagnostic-rail-list' }, checks.map((check) => {
          const tone = ['error', 'failed', 'unavailable'].includes(String(check.status).toLowerCase()) ? 'red'
            : ['warn', 'warning', 'attention', 'not-configured'].includes(String(check.status).toLowerCase()) ? 'amber' : 'green';
          return el('article', { class: 'diagnostic-rail-card', dataset: { tone } }, [
            el('span', { class: 'diagnostic-rail-dot', 'aria-hidden': 'true' }),
            el('div', {}, [el('strong', {}, check.label || check.name || 'Check'), el('p', {}, check.summary || check.message || 'No summary'), check.action ? el('small', {}, `Next: ${check.action}`) : null]),
          ]);
        }))
      : el('p', { class: 'rail-copy' }, 'No readiness checks were returned.'),
    el('div', { class: 'rail-section-label' }, `Recent log signals · ${signals.length}`),
    signals.length
      ? el('ol', { class: 'log-signal-list', dataset: { panelSection: 'logs' } }, signals.map((signal) =>
          el('li', { dataset: { level: signal.level } }, [
            el('div', {}, [el('strong', {}, signal.source), el('time', {}, formatTime(signal.ts))]),
            el('p', {}, signal.message),
          ])
        ))
      : el('div', { class: 'rail-inline-notice success', dataset: { panelSection: 'logs' } }, 'No warning or error signals were found in retained agent run logs.'),
    el('a', { class: 'rail-action-link', href: '#/troubleshooting' }, 'Open full troubleshooting')
  );
}

function renderBusinessRail(host, result) {
  const business = result.payload || null;

  // On demand: no pipeline output yet → evaluate the requirement FIRST. A green
  // signal proceeds automatically to the full pipeline; amber/red holds at a gate
  // (rendered here) until a human refines/approves or the deadline auto-approves.
  if (!business || !business.stages) {
    if (result.evaluation) {
      renderEvaluationGate(host, result);
      return;
    }
    renderEvaluatePrompt(host, result);
    return;
  }

  const fraud = business.fraud || { level: 'review', score: 50, tone: 'amber', label: 'Review needed', summary: 'Validate the business before scheduling.' };
  const scheduler = business.scheduler || { status: business.blocked ? 'blocked' : 'ready', note: '' };
  const schedulerBlocked = business.blocked || fraud.level === 'high' || scheduler.status === 'blocked';
  const schedulerStage = schedulerBlocked ? 'blocked' : scheduler.status === 'done' ? 'done' : 'ready';

  clear(host).append(
    railIntro('Business decision workspace', business.goal || 'A staged path from risk review to scheduled implementation.'),
    business.warnings?.length ? el('div', { class: 'rail-inline-notice warning' }, business.warnings.join(' · ')) : null,
    el('ol', { class: 'business-stage-track', dataset: { panelSection: 'stages' }, 'aria-label': 'Business workflow stages' }, (business.stages || []).map((stage, index) =>
      el('li', { dataset: { stage: stage.label, status: stage.status } }, [
        el('span', {}, stage.status === 'done' ? '✓' : stage.status === 'blocked' ? '!' : String(index + 1)),
        el('strong', {}, stage.label),
        el('small', {}, stage.status),
      ])
    )),
    el('section', { class: `fraud-gate-card tone-${fraud.tone}`, dataset: { panelSection: 'fraud-gate', tone: fraud.tone } }, [
      el('div', { class: 'fraud-gate-head' }, [el('span', {}, '01'), el('strong', {}, 'Fraud & scam gate'), el('b', {}, `${fraud.score}/100`)]),
      el('h3', {}, fraud.label),
      el('p', {}, fraud.summary),
      el('small', {}, 'Signal check only—not legal, compliance, or financial advice.'),
    ]),
    el('div', { class: 'rail-section-label' }, '02 · Revenue metrics'),
    el('section', { class: 'business-metric-grid', dataset: { panelSection: 'revenue-metrics' } }, (business.metrics || []).map((metric) =>
      el('article', { class: 'business-metric-card', dataset: { tone: metric.tone } }, [
        el('span', { class: 'business-metric-indicator', 'aria-hidden': 'true' }),
        el('small', {}, metric.label),
        el('strong', {}, metric.value),
        el('p', {}, metric.meta),
      ])
    )),
    el('div', { class: 'rail-section-label' }, '03 · Business memory'),
    el('section', { class: 'business-memory-card', dataset: { panelSection: 'business-memory' } }, (business.memory || []).map(([label, value]) =>
      el('div', {}, [el('span', {}, label), el('p', {}, value)])
    )),
    business.savedMemory?.length ? el('p', { class: 'rail-copy' }, `Saved ${business.savedMemory.length} entr${business.savedMemory.length === 1 ? 'y' : 'ies'} to business memory.`) : null,
    el('div', { class: 'rail-section-label' }, '04 · Architecture'),
    architectureDiagram(business.architecture || []),
    el('div', { class: 'rail-section-label' }, '05 · Thinker + spec breakdown'),
    el('section', { class: 'thinker-card', dataset: { panelSection: 'spec-breakdown' } }, [
      el('div', { class: 'thinker-meta' }, [
        el('span', {}, `${latestAgentStatus?.activeModel || 'Thinking model'} · spec breakdown`),
        el('span', {}, 'Software-planning skill'),
      ]),
      el('ol', {}, (business.segments || []).map((segment, index) =>
        el('li', {}, [el('span', {}, String(index + 1).padStart(2, '0')), el('p', {}, segmentText(segment))])
      )),
    ]),
    el('div', { class: 'rail-section-label' }, '06 · UI design'),
    designHandoff(business.design || {}, business.designHtml),
    el('div', { class: 'rail-section-label' }, '07 · Task scheduler'),
    el('section', { class: 'business-scheduler-card', dataset: { panelSection: 'scheduler', stage: schedulerStage } }, [
      el('span', { class: 'scheduler-pulse', 'aria-hidden': 'true' }),
      el('strong', {}, schedulerBlocked ? 'Blocked at fraud gate' : scheduler.status === 'done' ? 'Queued for the planner' : 'Ready for confirmed scheduling'),
      el('p', { class: 'business-scheduler-status' }, scheduler.note || (schedulerBlocked ? 'Resolve the fraud-gate findings before any task is queued.' : 'Ready for a confirmed project run.')),
    ])
  );
}

function segmentText(segment) {
  if (typeof segment === 'string') return segment;
  if (!segment || typeof segment !== 'object') return String(segment ?? '');
  return segment.size ? `${segment.title} · ${segment.size}` : segment.title || '';
}

/* ---------------------- Requirement evaluation gate --------------------- */

const READINESS_DIMS = [
  ['clarity', 'Clarity'], ['completeness', 'Completeness'],
  ['measurability', 'Measurability'], ['feasibility', 'Feasibility'],
];

function signalLabel(signal) {
  if (signal === 'green') return 'Ready to build';
  if (signal === 'red') return 'Not ready';
  return 'Needs refinement';
}

function toneForScore(score) {
  return score >= 75 ? 'green' : score >= 45 ? 'amber' : 'red';
}

// Initial call-to-action: score requirement readiness before any pipeline work.
function renderEvaluatePrompt(host, result) {
  const status = el('p', { class: 'business-scheduler-status' }, 'First checks the requirement is clear, complete, and measurable enough to build — deriving acceptance criteria and a readiness signal — before running the design and scheduling steps.');
  const evaluateBtn = el('button', { class: 'primary business-prepare-button', type: 'button' }, 'Check requirement');
  evaluateBtn.addEventListener('click', async () => {
    evaluateBtn.disabled = true;
    evaluateBtn.textContent = 'Evaluating…';
    status.classList.remove('error');
    status.textContent = 'Scoring requirement readiness…';
    try {
      const response = await api.evaluateBusiness({
        input: result.route?.input || '',
        businessId: result.businessId,
        conversationId: activeConversationId || undefined,
      });
      if (response.blocked) {
        status.classList.add('error');
        status.textContent = response.answer || 'This request cannot be supported.';
        evaluateBtn.remove();
        return;
      }
      if (response.signal === 'green') {
        status.textContent = 'Requirement is ready — preparing the plan…';
        await proceedToPipeline(host, result); // auto-advance on green
        return;
      }
      result.evaluation = response.evaluation;
      result.signal = response.signal;
      result.gate = response.gate;
      renderBusinessRail(host, result);
    } catch (error) {
      evaluateBtn.disabled = false;
      evaluateBtn.textContent = 'Try again';
      status.classList.add('error');
      status.textContent = error.message;
    }
  });
  clear(host).append(
    railIntro('Business decision workspace', result.route?.input || 'Pressure-test a business idea before scheduling any work.'),
    el('section', { class: 'business-prepare-card', dataset: { panelSection: 'evaluate' } }, [
      el('span', { class: 'scheduler-pulse', 'aria-hidden': 'true' }),
      el('strong', {}, 'Evaluate the requirement first'),
      status,
      evaluateBtn,
    ])
  );
}

// Run the full pipeline and swap the rail to the 6-stage view.
async function proceedToPipeline(host, result) {
  stopGatePoll();
  const response = await api.prepareBusiness({ input: result.route?.input || '', businessId: result.businessId });
  result.payload = response.business;
  result.evaluation = null;
  result.gate = null;
  renderBusinessRail(host, result);
}

// The amber/red signal card + acceptance criteria + gate-hold controls.
function renderEvaluationGate(host, result) {
  const evaluation = result.evaluation || {};
  const signal = result.signal || evaluation.signal || 'amber';
  const gate = result.gate || null;
  const readiness = evaluation.readiness || {};

  const nodes = [
    railIntro('Requirement readiness', result.route?.input || 'A readiness check before any design or scheduling.'),
    el('section', { class: `evaluation-signal-card tone-${signal}`, dataset: { panelSection: 'evaluation', tone: signal } }, [
      el('div', { class: 'fraud-gate-head' }, [el('span', {}, 'REQ'), el('strong', {}, signalLabel(signal)), el('b', {}, `${evaluation.score ?? 0}/100`)]),
      evaluation.summary ? el('p', {}, evaluation.summary) : null,
    ]),
    el('div', { class: 'rail-section-label' }, 'Readiness'),
    el('section', { class: 'troubleshooting-summary-grid', dataset: { panelSection: 'readiness' } },
      READINESS_DIMS.map(([key, label]) => summaryStat(readiness[key] ?? 0, label, toneForScore(readiness[key] ?? 0)))),
    el('div', { class: 'rail-section-label' }, 'Acceptance criteria'),
    el('ol', { class: 'evaluation-criteria', dataset: { panelSection: 'criteria' } }, (evaluation.criteria || []).map((c) =>
      el('li', { dataset: { must: c.mustHave ? 'yes' : 'no' } }, [
        c.mustHave ? el('span', { class: 'criterion-must' }, 'must') : null,
        el('span', {}, c.text),
      ])
    )),
    evaluation.gaps && evaluation.gaps.length
      ? el('div', { class: 'rail-inline-notice warning' }, [el('strong', {}, 'Gaps: '), evaluation.gaps.join(' · ')])
      : null,
    evaluation.warnings && evaluation.warnings.length
      ? el('div', { class: 'rail-inline-notice warning' }, evaluation.warnings.join(' · '))
      : null,
    gate ? renderGateHold(host, result, gate) : null,
  ];

  clear(host).append(...nodes.filter(Boolean));

  if (gate && gate.status === 'awaiting-approval') startGatePoll(host, result, gate);
  else stopGatePoll();
}

// Human-in-the-loop controls: refine + re-check, or approve & proceed now. A
// countdown shows when the gate will auto-approve if no one responds.
function renderGateHold(host, result, gate) {
  const countdown = el('p', { class: 'rail-inline-notice gate-countdown' }, gateCountdownText(gate));

  const refine = el('textarea', { name: 'evaluation-refine', class: 'evaluation-refine', rows: '3', placeholder: 'Refine the requirement to address the gaps, then re-check…' });
  const refineBtn = el('button', { type: 'button' }, 'Re-check requirement');
  refineBtn.addEventListener('click', async () => {
    const input = refine.value.trim();
    if (!input) { refine.focus(); return; }
    refineBtn.disabled = true;
    refineBtn.textContent = 'Re-checking…';
    try {
      const out = await api.reevaluateBusinessGate(gate.id, input);
      if (out.blocked) {
        toast(out.answer || 'This request cannot be supported.', 'error');
        refineBtn.disabled = false;
        refineBtn.textContent = 'Re-check requirement';
        return;
      }
      if (out.signal === 'green') { await proceedToPipeline(host, result); return; }
      result.evaluation = out.evaluation;
      result.signal = out.signal;
      result.gate = out.gate;
      renderBusinessRail(host, result);
    } catch (error) {
      refineBtn.disabled = false;
      refineBtn.textContent = 'Re-check requirement';
      toast(error.message, 'error');
    }
  });

  const approveBtn = el('button', { class: 'primary', type: 'button' }, 'Approve & proceed now');
  approveBtn.addEventListener('click', async () => {
    approveBtn.disabled = true;
    approveBtn.textContent = 'Proceeding…';
    // Stop watching this gate BEFORE the request so the SSE `proceeded` echo it
    // triggers cannot also fire handleGateEvent — we advance from the response.
    stopGatePoll();
    try {
      const response = await api.approveBusinessGate(gate.id);
      result.payload = response.business;
      result.evaluation = null;
      result.gate = null;
      renderBusinessRail(host, result);
    } catch (error) {
      approveBtn.disabled = false;
      approveBtn.textContent = 'Approve & proceed now';
      toast(error.message, 'error');
    }
  });

  return el('section', { class: 'evaluation-gate-hold', dataset: { panelSection: 'gate' } }, [
    el('div', { class: 'rail-section-label' }, 'Awaiting your decision'),
    countdown,
    refine,
    el('div', { class: 'build-flow-actions' }, [refineBtn, approveBtn]),
  ]);
}

function gateCountdownText(gate) {
  const deadline = gate && gate.deadline ? Date.parse(gate.deadline) : NaN;
  if (!Number.isFinite(deadline)) return 'Waiting for your decision.';
  const ms = deadline - Date.now();
  if (ms <= 0) return 'Auto-approving now…';
  return `Auto-approves in ${formatDuration(ms)} if no one responds.`;
}

function formatDuration(ms) {
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${Math.max(1, Math.floor(ms / 1000))}s`;
}

// Track the on-screen gate and run a DISPLAY-ONLY countdown tick: it only
// rewrites the countdown label (no network). The terminal transition — proceeded
// when the server auto-approves at the deadline, or superseded from another tab —
// arrives on the workspace SSE stream and is handled by handleGateEvent. Durable
// state lives server-side; this only mirrors the remaining time.
function startGatePoll(host, result, gate) {
  stopGatePoll();
  activeGateId = gate.id;
  gateHost = host;
  gateResult = result;
  gateTimer = setInterval(() => {
    if (!agentRouteActive()) return stopGatePoll();
    const label = host.querySelector('.gate-countdown');
    if (label) label.textContent = gateCountdownText(result.gate || gate);
  }, GATE_COUNTDOWN_TICK_MS);
}

function architectureDiagram(nodes) {
  return el('figure', { class: 'business-architecture', dataset: { panelSection: 'architecture-diagram' }, 'aria-label': 'Business request architecture diagram' }, [
    el('div', { class: 'architecture-flow' }, nodes.map((node, index) => [
      el('div', { class: 'architecture-node', dataset: { node: node.id } }, [el('strong', {}, node.label), el('small', {}, node.meta)]),
      index < nodes.length - 1 ? el('span', { class: 'architecture-arrow', 'aria-hidden': 'true' }, '↓') : null,
    ]).flat()),
    el('figcaption', {}, 'Every action moves through risk, memory, specification, design, and scheduling in that order.'),
  ]);
}

function designHandoff(design, designHtml) {
  const children = [
    el('div', { class: 'design-handoff-head' }, [
      el('div', {}, [el('small', {}, 'Claude design mockup'), el('strong', {}, design.name || 'Outcome cockpit')]),
      el('span', {}, designHtml ? 'Mockup ready' : 'Brief ready'),
    ]),
    el('p', {}, design.summary || 'A focused interface brief prepared for the design stage.'),
  ];
  if (designHtml) {
    children.push(sandboxedDesignFrame(designHtml));
  } else {
    children.push(el('div', { class: 'design-mini-canvas', 'aria-label': 'UI design preview' }, [
      el('div', { class: 'design-mini-top' }, [el('i'), el('i'), el('i')]),
      el('div', { class: 'design-mini-body' }, [
        el('span', { class: 'design-mini-nav' }),
        el('div', { class: 'design-mini-content' }, [el('strong', {}, design.primary || 'Primary outcome'), el('p', {}, design.secondary || 'Supporting evidence'), el('button', { type: 'button', tabindex: '-1' }, 'Primary action')]),
      ]),
    ]));
  }
  return el('section', { class: 'design-handoff', dataset: { panelSection: 'ui-design' } }, children);
}

/**
 * Render the Claude-generated HTML mockup inside a sandboxed iframe with scripts
 * DISABLED (empty sandbox). Even though the server strips scripts/handlers, the
 * empty sandbox means any markup that slips through cannot execute JS, read
 * cookies, or navigate the parent — the XSS surface is neutralized.
 */
function sandboxedDesignFrame(html) {
  return el('iframe', {
    class: 'design-mockup-frame',
    sandbox: '',
    title: 'Generated UI mockup (sandboxed preview)',
    srcdoc: String(html || ''),
    loading: 'lazy',
    dataset: { panelSection: 'ui-mockup' },
  });
}

function renderImplementationRail(host, result) {
  const payload = result.payload || {};
  const fallbackInput = result.route?.input || 'Review implementation change';
  const draft = payload.task || {
    title: fallbackInput.slice(0, 120),
    description: `${fallbackInput}\n\nAcceptance criteria:\n- Confirm the requested behavior.\n- Add focused automated coverage.`,
  };
  const projects = payload.projects || [];
  const project = el('select', { name: 'task-project', 'aria-label': 'Project for this task' }, [
    el('option', { value: '' }, projects.length ? 'Choose a project…' : 'No connected projects'),
    ...projects.map((item) => el('option', { value: item.id }, item.name || item.id)),
  ]);
  const title = el('input', { name: 'task-title', type: 'text', maxlength: '255', value: draft.title, 'aria-label': 'Task title' });
  const description = el('textarea', { name: 'task-description', rows: '9', maxlength: '20000', 'aria-label': 'Task description' }, draft.description);
  const confirm = el('input', { type: 'checkbox', id: `confirm-task-${Date.now()}` });
  const create = el('button', { class: 'primary', type: 'button', disabled: true }, 'Create project task');
  const feedback = el('div', { class: 'task-create-feedback', role: 'status', 'aria-live': 'polite' });
  const idempotencyKey = `agent:${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
  const updateCreateState = () => {
    create.disabled = !project.value || !confirm.checked || !title.value.trim();
  };
  project.addEventListener('change', updateCreateState);
  confirm.addEventListener('change', updateCreateState);
  title.addEventListener('input', updateCreateState);
  create.addEventListener('click', async () => {
    create.disabled = true;
    create.textContent = 'Creating…';
    feedback.className = 'task-create-feedback';
    feedback.textContent = 'Creating one idempotent project task…';
    try {
      const response = await api.createProjectTask({
        projectId: project.value,
        title: title.value.trim(),
        description: description.value.trim(),
        priority: draft.priority,
        idempotencyKey,
      });
      const issue = response.issue || {};
      create.textContent = response.replayed ? 'Task already created' : 'Task created';
      feedback.classList.add('success');
      clear(feedback).append(
        el('strong', {}, issue.identifier ? `${issue.identifier} created` : 'Project task created'),
        el('p', {}, issue.title || title.value.trim()),
        issue.url ? el('a', { href: issue.url, target: '_blank', rel: 'noreferrer' }, 'Open task') : null
      );
    } catch (error) {
      create.disabled = false;
      create.textContent = 'Try creating task again';
      feedback.classList.add('error');
      feedback.textContent = error.message;
    }
  });

  clear(host).append(
    railIntro('Confirm project task', 'The router prepared a bounded draft. Nothing is created until you choose a project and approve it here.'),
    payload.error ? el('div', { class: 'rail-inline-notice warning' }, payload.error) : null,
    el('form', { class: 'task-draft-form', dataset: { panelSection: 'task-draft' }, onsubmit: (event) => event.preventDefault() }, [
      formField('Project', project),
      formField('Task title', title),
      formField('Description & acceptance criteria', description),
      el('label', { class: 'task-confirm-row', for: confirm.id }, [confirm, el('span', {}, 'I reviewed this task and want to create it in the selected project.')]),
      create,
      feedback,
    ]),
    el('p', { class: 'rail-copy' }, 'Team ownership is derived server-side. The browser never receives a raw tracker mutation or integration credential.')
  );
}

/* --------------------------- repository rail --------------------------- */

const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RUN_STAGE_LABELS = { plan: 'Planning', code: 'Implementation', test: 'Testing' };

function resetPipelineRun() {
  pipelineRunId = null;
  pipelineRun = null;
  pipelineRunInFlight = null;
  pipelineRunError = null;
  pipelineRunRepoTabNew = false;
}

/** Attach the durable run belonging to the open thread. The id is server-owned —
 * it arrives on the start response and on the conversation record, never from
 * model output — so no run outside this workspace can be named into the rail. */
function bindPipelineRun(value, { announce = false } = {}) {
  const next = typeof value === 'string' && RUN_ID.test(value.trim()) ? value.trim() : null;
  if (next === pipelineRunId) return;
  pipelineRunId = next;
  pipelineRun = null;
  pipelineRunInFlight = null;
  pipelineRunError = null;
  pipelineRunRepoTabNew = Boolean(next && announce);
}

/**
 * Read the repository facts out of a pipeline status payload ({ run, stages }).
 * The repository identity comes from the server-resolved start snapshot and the
 * branch/review/commit from the coding stage's own result output — the two places
 * those facts are authored, so nothing here is inferred from prose.
 */
function repoFacts(status) {
  const run = (status && status.run) || {};
  const request = ((run.start || {}).request) || {};
  const repository = request.repository || {};
  const stages = Array.isArray(status && status.stages) ? status.stages : [];
  let branch = null;
  let review = null;
  let commit = null;
  for (const stage of stages) {
    const output = (stage && stage.result && stage.result.output) || {};
    branch = output.branch || branch;
    review = output.review || review;
    commit = (output.artifact && output.artifact.commitSha) || commit;
  }
  return {
    runStatus: run.status || 'unknown',
    requestedStages: Array.isArray(run.requestedStages) ? run.requestedStages : [],
    repository: repository.fullName || null,
    repositoryUrl: repository.url || null,
    branch: branch || null,
    review: review || null,
    commit: commit || null,
    stages: stages.map((stage) => {
      // Two places record a failure: the stage result carries `error` when the
      // stage ran and failed, and `dispatch.lastError` when it never got through.
      const resultError = stage && stage.result && stage.result.error;
      const dispatchError = stage && stage.dispatch && stage.dispatch.lastError;
      const detail = (resultError && resultError.message) || (dispatchError && (dispatchError.message || dispatchError.code));
      return {
        stage: (stage && stage.stage) || null,
        status: (stage && stage.status) || 'pending',
        error: detail ? String(detail).slice(0, 300) : null,
      };
    }),
    runFailure: run.failure && run.failure.message ? String(run.failure.message).slice(0, 300) : null,
  };
}

function runStatusTone(status) {
  if (status === 'succeeded' || status === 'completed') return 'done';
  if (status === 'failed' || status === 'cancelled') return 'error';
  return 'running';
}

function loadPipelineRun() {
  if (!pipelineRunId) return Promise.resolve(null);
  if (pipelineRun) return Promise.resolve(pipelineRun);
  if (!pipelineRunInFlight) {
    pipelineRunInFlight = api.getPipelineRun(pipelineRunId)
      .then((response) => {
        pipelineRun = response;
        pipelineRunError = null;
        return response;
      })
      .catch((error) => {
        pipelineRunError = error && error.status === 404
          ? 'This run is no longer stored.'
          : (error && error.message) || 'The run could not be loaded.';
        return null;
      })
      .finally(() => { pipelineRunInFlight = null; });
  }
  return pipelineRunInFlight;
}

function renderRepoRail(host) {
  if (!pipelineRunId) {
    clear(host).append(
      railIntro('Repository', 'The branch, pull request, and commit an agent produces for this thread.'),
      emptyRail('No run for this thread', 'Start the planner or the coder, and this tab follows the durable pipeline run.'),
    );
    return;
  }
  clear(host).append(railIntro('Repository', 'Loading this run…'));
  void loadPipelineRun().then(() => {
    // A newer mount, thread switch, or tab switch owns this host by now.
    if (railState.mode !== 'repo') return;
    drawRepoRail(host);
  });
}

function drawRepoRail(host) {
  pipelineRunRepoTabNew = false;
  refreshRailTabs(host);
  syncRailTabs(host);
  const intro = railIntro('Repository', 'The branch, pull request, and commit an agent produces for this thread.');
  if (pipelineRunError) {
    clear(host).append(intro, emptyRail('Run unavailable', pipelineRunError));
    return;
  }
  if (!pipelineRun) {
    clear(host).append(intro);
    return;
  }
  const facts = repoFacts(pipelineRun);
  const refresh = el('button', { class: 'tiny-link', type: 'button' }, 'Refresh');
  refresh.addEventListener('click', () => {
    pipelineRun = null;
    pipelineRunError = null;
    renderRepoRail(host);
  });
  const entries = facts.stages.length
    ? facts.stages
    : facts.requestedStages.map((stage) => ({ stage, status: 'pending' }));
  // Native append() stringifies null into a visible "null" text node, so the
  // optional rows are collected and filtered before they reach the host.
  clear(host).append(...[
    railIntro('Repository', `Pipeline run ${facts.runStatus}.`),
    detailCard([
      ['Repository', facts.repository || 'Not configured'],
      ['Branch', facts.branch || 'Not opened yet'],
      ['Commit', facts.commit ? facts.commit.slice(0, 10) : '—'],
    ]),
    facts.repositoryUrl || facts.review
      ? el('div', { class: 'rail-action-row' }, [
          facts.repositoryUrl ? el('a', { class: 'rail-action-link', href: facts.repositoryUrl, rel: 'noopener', target: '_blank' }, 'Open repository') : null,
          facts.review ? el('a', { class: 'rail-action-link', href: facts.review, rel: 'noopener', target: '_blank' }, 'Open pull request') : null,
        ])
      : null,
    el('div', { class: 'rail-section-label' }, ['Stages', el('small', {}, refresh)]),
    el('div', { class: 'rail-job-list' }, entries.map((entry) => el('div', { class: 'rail-job-card' }, [
      el('span', { class: `rail-job-status status-${runStatusTone(entry.status)}`, 'aria-hidden': 'true' }),
      el('div', {}, [
        el('small', {}, RUN_STAGE_LABELS[entry.stage] || entry.stage || 'Stage'),
        el('strong', {}, entry.status || 'pending'),
        entry.error ? el('p', {}, entry.error) : null,
      ]),
    ]))),
    facts.runFailure
      ? el('p', { class: 'rail-copy' }, `Run failed: ${facts.runFailure}`)
      : facts.review
        ? null
        : el('p', { class: 'rail-copy' }, 'A pull request appears when the implementation stage finishes.'),
  ].filter(Boolean));
}

/* --------------------------- lane run rail --------------------------- */

/**
 * The Lane tab starts a stored graph running against kagent's A2A plane and watches it.
 *
 * It holds no connection. The gateway is CPU-idle and may not exist when a task finishes,
 * so the run ROW is the state machine and this rail is one reader of it: a timer re-reads
 * the row while the tab is open, and stops when the lane settles, the tab is left, or the
 * view is torn down. The workspace SSE is not a shortcut — it carries
 * agent-status/jobs/coder/gate, never the conversation channel a run publishes to, so
 * painting from it would show a lane that is not there.
 */

const LANE_POLL_MS = 3000;
const LANE_RUNS_SHOWN = 6;
const lanePlural = (count, word) => `${count} ${count === 1 ? word : `${word}s`}`;

const LANE_KIND_LABELS = {
  start: 'Start',
  end: 'End',
  agent: 'Agent step',
  gate: 'Decision gate',
  approval: 'Sign-off',
  context: 'Execution context',
  knowledge: 'Knowledge base',
};

// Reasons the executor records that deserve a sentence. Anything unmapped is printed as
// recorded: a paraphrased failure is a second, invented fact about a run.
const LANE_REASON_LABELS = {
  branch_not_taken: 'No incoming path reached this step, so it was skipped.',
  lane_cancelled: 'The lane was stopped before this step ran.',
  claim_expired_unobserved: 'The step could not be read back from kagent before its deadline, so it was not dialled again.',
  unsupported_node_kind: 'This step kind does not run on the A2A runtime.',
  backend_unsupported: 'The A2A runtime does not dial this backend.',
  not_an_agent_node: 'This step is not an agent node.',
  persona_denied: 'Your role is not granted this step.',
  gate_unassessed: 'An upstream decision gate has not been scored yet.',
  gate_not_passed: 'An upstream decision gate is below its bar.',
  task_canceled: 'kagent reported the task as canceled.',
  agent_awaiting_input: 'The agent asked a question and the lane is holding for an answer.',
  observation_timeout: 'kagent did not answer the status read in time, so nothing was re-sent.',
  control: 'Reached through the graph.',
};

/* ---- lane projections: what a run row means, with no DOM and no fetching ---- */

// The store's terminal run ranks. `cancelling` is deliberately absent: the lane is still
// being stopped, so a reader has to keep watching it.
const LANE_CLOSED = ['succeeded', 'partial', 'failed', 'cancelled'];
const laneIsClosed = (status) => LANE_CLOSED.includes(status);

/**
 * Rail dot colours. `warn` is its own arm because `partial` and `stale` are neither green
 * nor red: the lane closed, but steps did not run or could not be read back, and a
 * neutral dot beside that word is how a misleading run list gets shipped.
 */
function laneTone(status) {
  if (status === 'succeeded' || status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  if (status === 'partial' || status === 'stale') return 'warn';
  if (status === 'waiting_approval' || status === 'waiting_input') return 'waiting';
  if (status === 'running' || status === 'cancelling') return 'running';
  return 'idle';
}

/**
 * The one line under a node: server-authored text first, a known reason as a sentence,
 * then the raw reason. The agent's own answer is never summarised here because it is
 * never stored here — the transcript lives in the kagent session, and `artifactChars` is
 * the only thing the row says about it.
 */
function laneNodeNote(node) {
  if (!node) return '';
  if (node.detail) return node.detail;
  const reason = String(node.reason || '');
  if (LANE_REASON_LABELS[reason]) return LANE_REASON_LABELS[reason];
  if (reason.startsWith('decision:')) return `Signed off as ${reason.slice(9)}${node.decidedBy ? ` by ${node.decidedBy}` : ''}.`;
  if (reason) return reason;
  if (node.status === 'waiting_input') return 'The step asked for input. Its question stays in the kagent session.';
  if (node.status === 'waiting_approval') {
    return node.kind === 'gate' ? 'Holding until the cards on this gate are scored.' : 'Holding for a person to decide.';
  }
  if (node.artifactChars) return `${node.artifactChars} characters of output in the session.`;
  return '';
}

function laneGateNote(verdict) {
  if (!verdict || !Number.isFinite(verdict.total)) return '';
  const parts = [`${verdict.met || 0} of ${verdict.total} cards met`];
  if (verdict.unassessed) parts.push(`${verdict.unassessed} unassessed`);
  parts.push(verdict.passed ? 'above the bar' : 'below the bar');
  return parts.join(' · ');
}

/**
 * What the lane is holding for, grouped by the action each parked step needs. Every
 * decision names its own node, because a run can hold more than one pause and an
 * unqualified "approve" could land on either.
 */
function laneParkInfo(run) {
  const nodes = (run && run.nodes) || [];
  const parked = nodes.filter((node) => node.status === 'waiting_approval' || node.status === 'waiting_input');
  return parked.length ? {
    nodes: parked,
    signoffs: parked.filter((node) => node.status === 'waiting_approval' && node.kind === 'approval'),
    gates: parked.filter((node) => node.status === 'waiting_approval' && node.kind === 'gate'),
    questions: parked.filter((node) => node.status === 'waiting_input'),
  } : null;
}

/** The two honesty lists, from whichever carrier they arrived on: a run row writes them
 *  as `unmetNodes`/`planWarnings`, and a refusal that never wrote a row sends them as
 *  `unmet`/`warnings`. Either way they are rendered, never folded into the status pill. */
function laneDiagnosis(source) {
  const row = source || {};
  return {
    unmet: Array.isArray(row.unmetNodes) ? row.unmetNodes : (Array.isArray(row.unmet) ? row.unmet : []),
    warnings: Array.isArray(row.planWarnings) ? row.planWarnings : (Array.isArray(row.warnings) ? row.warnings : []),
  };
}

/**
 * Which lane this tab should be about. In order: a pick made in this tab, the agent the
 * composer is scoped to, then the step the server stamped on the last answer in this
 * thread (a restored message keeps it under `stored`, which is what survives a reload).
 * Otherwise nothing: a graph is never guessed from a name.
 */
function laneWorkflowFromContext(chosen, entries) {
  if (chosen && chosen.workflowId) return chosen.workflowId;
  for (let index = (entries || []).length - 1; index >= 0; index -= 1) {
    const entry = entries[index] || {};
    const agent = entry.agent || (entry.stored && entry.stored.agent);
    if (agent && agent.workflowId) return agent.workflowId;
  }
  return null;
}

/* ---- end lane projections ---- */

let laneCapability = null;
let laneCapabilityError = null;
let laneCapabilityInFlight = null;
let laneGraphs = null;
let laneGraphsInFlight = null;
let laneWorkflowId = null;   // the stored graph this tab is bound to
let lanePickedId = null;     // a graph chosen in this tab: an explicit human choice outranks the picker
let laneRunId = null;        // the run being watched; null = nothing started from this tab
let laneRun = null;
let laneRunInFlight = null;
let laneRunError = null;
let laneRuns = null;         // summary rows for the bound graph
let laneNotices = null;      // a refused start's diagnosis, when no row was written
let laneActionError = null;
let laneBrief = '';          // the typed brief survives its own refusal: retyping it is not feedback
let laneHost = null;
let laneTimer = null;
let laneRenderSeq = 0;
let laneBusy = false;

function stopLanePoll() {
  if (laneTimer) clearInterval(laneTimer);
  laneTimer = null;
}

function resetLane() {
  stopLanePoll();
  laneCapability = null;
  laneCapabilityError = null;
  laneCapabilityInFlight = null;
  laneGraphs = null;
  laneGraphsInFlight = null;
  laneWorkflowId = null;
  lanePickedId = null;
  laneRunId = null;
  laneRun = null;
  laneRunInFlight = null;
  laneRunError = null;
  laneRuns = null;
  laneNotices = null;
  laneActionError = null;
  laneBrief = '';
  laneHost = null;
  laneRenderSeq += 1;
  laneBusy = false;
}

/** Poll only while there is something to poll: an open Lane tab and a lane that can move. */
function scheduleLanePoll() {
  stopLanePoll();
  if (!laneRunId || railState.mode !== 'lane' || !agentRouteActive()) return;
  laneTimer = setInterval(() => {
    if (railState.mode !== 'lane' || !agentRouteActive() || laneBusy) {
      if (railState.mode !== 'lane' || !agentRouteActive()) stopLanePoll();
      return;
    }
    void loadLaneRun(true);
  }, LANE_POLL_MS);
}

function readLaneCapability() {
  if (laneCapability) return Promise.resolve(laneCapability);
  if (!laneCapabilityInFlight) {
    laneCapabilityInFlight = api.workflowRunCapability()
      .then((payload) => {
        laneCapability = payload && typeof payload.configured === 'boolean' ? payload : { configured: false };
        laneCapabilityError = null;
        return laneCapability;
      })
      .catch((error) => {
        // A capability read that failed is not a capability that is absent: say which.
        laneCapabilityError = error && error.message ? error.message : 'The run surface could not be checked.';
        return null;
      })
      .finally(() => { laneCapabilityInFlight = null; });
  }
  return laneCapabilityInFlight;
}

function readLaneGraphs() {
  if (laneGraphs) return Promise.resolve(laneGraphs);
  if (!laneGraphsInFlight) {
    laneGraphsInFlight = api.getWorkflows()
      .then((payload) => {
        laneGraphs = (payload && Array.isArray(payload.workflows) ? payload.workflows : [])
          .filter((graph) => graph && graph.id)
          .map((graph) => ({
            id: graph.id,
            name: graph.name || graph.id,
            nodeCount: (graph.nodes || []).length,
            scope: graph.scope || null,
          }));
        return laneGraphs;
      })
      .catch(() => { laneGraphs = []; return laneGraphs; })
      .finally(() => { laneGraphsInFlight = null; });
  }
  return laneGraphsInFlight;
}

function loadLaneRuns() {
  if (!laneWorkflowId) return Promise.resolve([]);
  return api.listWorkflowRuns(laneWorkflowId, {
    limit: LANE_RUNS_SHOWN,
    ...(activeConversationId ? { conversationId: activeConversationId } : {}),
  })
    .then((payload) => {
      laneRuns = payload && Array.isArray(payload.runs) ? payload.runs : [];
      // A thread that already owns a live lane should be watched, not re-started: a
      // second start on the same graph is a second agent turn nobody asked for.
      if (!laneRunId) {
        const open = laneRuns.find((row) => !laneIsClosed(row.status));
        if (open) void adoptLaneRun(open.id);
      }
      return laneRuns;
    })
    .catch(() => { laneRuns = []; return laneRuns; });
}

function loadLaneRun(refresh = false) {
  if (!laneRunId) return Promise.resolve(null);
  if (laneRun && !refresh) return Promise.resolve(laneRun);
  if (!laneRunInFlight) {
    laneRunInFlight = api.getWorkflowRun(laneRunId)
      .then((payload) => {
        laneRun = payload && payload.run ? payload.run : null;
        laneRunError = payload && !payload.run ? 'The run read came back without a row.' : null;
        if (payload && payload.drivable === false) stopLanePoll();
        else scheduleLanePoll();
        if (railState.mode === 'lane' && laneHost) paintLaneRail(laneHost);
        return laneRun;
      })
      .catch((error) => {
        if (error && error.status === 404) {
          laneRunError = 'This lane is no longer stored. The kagent session it dialled still exists there.';
          laneRunId = null;
          laneRun = null;
          stopLanePoll();
        } else {
          laneRunError = error && error.message ? error.message : 'The lane could not be read.';
        }
        if (railState.mode === 'lane' && laneHost) paintLaneRail(laneHost);
        return null;
      })
      .finally(() => { laneRunInFlight = null; });
  }
  return laneRunInFlight;
}

function adoptLaneRun(runId) {
  laneRunId = runId;
  laneRun = null;
  laneRunError = null;
  laneNotices = null;
  return loadLaneRun(true);
}

/**
 * Repaint wherever the rail actually stands. With no row there is nothing to watch, so a
 * refused start has to land back on the brief with its error and its diagnosis attached —
 * painting the run view instead would show "Loading this lane…" over a lane that never
 * existed, which is the one state that hides the answer the operator came for.
 */
function repaintLane(host) {
  if (!host) return;
  if (laneRun) return paintLaneRail(host);
  if (laneWorkflowId) return paintLaneIdle(host, laneCapability || {});
  renderLaneRail(host);
}

/** Every action here is a re-entry into the row: the response is the newest truth, and a
 *  refusal arrives with its own code so the rail can say which kind of "no" it was. */
function runLaneAction(action, label) {
  if (laneBusy) return Promise.resolve(false);
  laneBusy = true;
  laneActionError = null;
  repaintLane(laneHost);
  return action()
    .then((payload) => {
      if (payload && payload.run) {
        laneRun = payload.run;
        laneRunId = payload.run.id || laneRunId;
      }
      laneNotices = null;
      void loadLaneRuns();
      scheduleLanePoll();
      return true;
    })
    .catch((error) => {
      const code = error && error.code ? error.code : 'request_failed';
      laneActionError = `${label}: ${laneActionSentence(code, error)}`;
      // A refusal that named steps leaves the diagnosis on screen; it is the useful part.
      if (error && error.payload && (Array.isArray(error.payload.unmet) || Array.isArray(error.payload.warnings))) {
        laneNotices = error.payload;
      }
      void loadLaneRuns();
      return false;
    })
    .finally(() => {
      laneBusy = false;
      if (railState.mode === 'lane') repaintLane(laneHost);
    });
}

/** The run surface answers with a code, not a stack trace; each is a different no. */
function laneActionSentence(code, error) {
  const message = error && error.payload && error.payload.error ? error.payload.error : (error && error.message) || 'the request failed.';
  const lead = {
    a2a_not_configured: 'This deployment has no A2A address configured.',
    run_not_found: 'That lane is not stored anymore.',
    run_settled: 'The lane had already closed.',
    not_paused: 'That step is not holding for a decision.',
    no_runnable_nodes: 'No step in this lane is allowed to run.',
    cyclic_graph: 'The graph contains a cycle.',
    empty_graph: 'The graph has no steps.',
    too_many_nodes: 'The graph is too large to run as one lane.',
    unknown_decision: 'That decision is not one the lane records.',
    empty_answer: 'The answer was blank.',
    unknown_node: 'That step is not in this run.',
    unknown_workflow: 'The workflow was not found.',
  }[code];
  return lead ? `${lead} ${message}` : message;
}

function renderLaneRail(host) {
  laneHost = host;
  const sequence = ++laneRenderSeq;
  clear(host).append(railIntro('Lane run', 'Checking whether this deployment can dial kagent…'));
  void readLaneCapability().then((capability) => {
    if (sequence !== laneRenderSeq || railState.mode !== 'lane') return;
    if (laneCapabilityError) {
      clear(host).append(
        railIntro('Lane run', 'The run surface could not be checked.'),
        emptyRail('Run status unknown', laneCapabilityError),
        laneRefreshButton(host),
      );
      return;
    }
    if (!capability || !capability.configured) {
      paintLaneUnavailable(host, capability);
      return;
    }
    // The binding follows the conversation and the picker, and an explicit choice made in
    // this tab outranks both. When the binding moves, everything derived from it moves: a
    // run from the previous graph is not this lane's run.
    const bound = lanePickedId || laneWorkflowFromContext(chosenChatAgent, conversation);
    if (bound !== laneWorkflowId) {
      laneWorkflowId = bound;
      laneRunId = null;
      laneRun = null;
      laneRunError = null;
      laneRuns = null;
      laneNotices = null;
      laneActionError = null;
      laneBrief = '';
      stopLanePoll();
    }
    if (!laneWorkflowId) {
      void readLaneGraphs().then((graphs) => {
        if (sequence !== laneRenderSeq || railState.mode !== 'lane') return;
        paintLanePicker(host, graphs, capability);
      });
      return;
    }
    void loadLaneRuns().then(() => {
      if (sequence !== laneRenderSeq || railState.mode !== 'lane') return;
      if (laneRunId) return void loadLaneRun(true);
      paintLaneIdle(host, capability);
    });
  });
}

function laneRefreshButton(host) {
  const button = el('button', { class: 'tiny-link', type: 'button' }, 'Refresh');
  button.addEventListener('click', () => {
    laneRun = null;
    laneRunError = null;
    void loadLaneRuns().then(() => (laneRunId ? loadLaneRun(true) : renderLaneRail(host)));
  });
  return button;
}

function laneModeNote(capability) {
  const mode = capability && capability.mode ? capability.mode : 'unknown';
  return `Identity mode: ${mode}${capability && capability.timeoutMs ? ` · status reads time out after ${Math.round(capability.timeoutMs / 1000)}s` : ''}.`;
}

function paintLaneUnavailable(host, capability) {
  clear(host).append(
    railIntro('Lane run', 'This deployment cannot dial kagent yet, so nothing here runs.'),
    detailCard([
      ['Run surface', 'Not configured'],
      ['Identity mode', (capability && capability.mode) || 'not set'],
      ['Required', 'KAGENT_A2A_URL + KAGENT_A2A_MODE on the gateway'],
    ]),
    el('p', { class: 'rail-copy' }, 'No step was dialled and no run was written: a start is refused before a row exists.'),
    el('p', { class: 'rail-copy lane-setup-note' }, 'An operator sets the A2A address and mode on the gateway service, then reloads this tab.'),
    laneRefreshButton(host),
  );
}

function paintLanePicker(host, graphs, capability) {
  clear(host).append(
    railIntro('Lane run', 'Pick which stored workflow to run. Nothing executes until you press Start.'),
  );
  if (!graphs.length) {
    host.append(emptyRail('No stored workflows', 'Save a lane from the workflow designer first: runs read the stored graph, not a browser draft.'));
    host.append(el('a', { class: 'rail-action-link', href: '#/workflows' }, 'Open the workflow designer'));
    return;
  }
  const select = el('select', { name: 'lane-workflow', class: 'lane-graph-select', 'aria-label': 'Workflow to run' }, [
    el('option', { value: '' }, 'Choose a workflow…'),
    ...graphs.map((graph) => el('option', {
      value: graph.id,
      selected: graph.id === laneWorkflowId ? 'selected' : null,
    }, `${graph.name} · ${graph.nodeCount} steps`)),
  ]);
  select.addEventListener('change', () => {
    lanePickedId = select.value || null;
    laneRunId = null;
    laneRun = null;
    laneRunError = null;
    laneNotices = null;
    laneActionError = null;
    laneBrief = '';
    stopLanePoll();
    renderLaneRail(host);
  });
  host.append(el('div', { class: 'task-form-field' }, [el('span', {}, 'Workflow'), select]));
  host.append(el('p', { class: 'muted' }, `A lane runs for the ${activeConversationId ? 'open conversation' : 'thread you have not saved yet'}, and the graph is frozen at the revision it started on.`));
  host.append(el('p', { class: 'muted lane-mode-note' }, laneModeNote(capability)));
}

/** The bound graph, with no lane started yet: the brief, the Start control, history. */
function paintLaneIdle(host, capability) {
  const brief = el('textarea', { name: 'lane-brief', 
    class: 'lane-brief',
    rows: '3',
    maxlength: String(2000),
    placeholder: 'Optional brief for the entry step — what should this lane do?',
  });
  brief.value = laneBrief;
  brief.addEventListener('input', () => { laneBrief = brief.value; });
  const start = el('button', { class: 'btn primary lane-start', type: 'button', disabled: laneBusy ? 'disabled' : null }, 'Start lane');
  start.addEventListener('click', () => {
    void runLaneAction(() => api.startWorkflowRun(laneWorkflowId, {
      text: brief.value,
      ...(activeConversationId ? { conversationId: activeConversationId } : {}),
    }).then((payload) => {
      if (payload && payload.run) {
        laneRunId = payload.run.id;
        laneRun = payload.run;
      }
      laneNotices = null;
      return payload;
    }), 'Start');
  });
  clear(host).append(
    railIntro('Lane run', 'Runs the stored graph on kagent over A2A. Each step is one agent turn in its own session.'),
    detailCard([
      ['Workflow', laneWorkflowName()],
      ['Conversation', activeConversationId ? 'This thread' : 'Not saved yet'],
      ['Identity mode', (capability && capability.mode) || 'unknown'],
    ]),
    el('div', { class: 'task-form-field' }, [el('span', {}, 'Brief for the entry step'), brief]),
    el('div', { class: 'rail-action-row' }, [start, laneRefreshButton(host)]),
  );
  if (laneActionError) host.append(el('p', { class: 'lane-error' }, laneActionError));
  if (laneNotices) host.append(...laneDiagnosisBlocks(laneNotices, null));
  host.append(...laneHistoryBlocks(host, capability));
}

function laneWorkflowName() {
  const graph = (laneGraphs || []).find((row) => row.id === laneWorkflowId);
  return graph ? graph.name : laneWorkflowId || 'Not selected';
}

function laneHistoryBlocks(host, capability) {
  const rows = laneRuns || [];
  const blocks = [el('div', { class: 'rail-section-label' }, [
    'Run history',
    el('small', {}, activeConversationId ? 'this conversation' : 'this workflow'),
  ])];
  if (!rows.length) {
    blocks.push(el('p', { class: 'muted' }, 'No run recorded here yet.'));
  }
  for (const row of rows) {
    const counts = row.counts || {};
    const card = el('button', { type: 'button', class: 'rail-job-card lane-history-card' }, [
      el('span', { class: `rail-job-status status-${laneTone(row.status)}`, 'aria-hidden': 'true' }),
      el('div', {}, [
        el('small', {}, `${formatTime(row.startedAt)} · ${row.nodeCount} steps`),
        el('strong', {}, row.status),
        el('p', {}, `${counts.settled || 0} settled · ${counts.running || 0} running · ${counts.waiting || 0} holding · ${counts.pending || 0} waiting to start${row.unmetCount ? ` · ${row.unmetCount} not run` : ''}${row.warningCount ? ` · ${lanePlural(row.warningCount, 'caution')}` : ''}`),
        row.error ? el('p', { class: 'lane-error' }, row.error) : null,
      ]),
    ]);
    card.addEventListener('click', () => {
      void adoptLaneRun(row.id).then(() => {
        if (railState.mode === 'lane') paintLaneRail(host);
      });
    });
    blocks.push(card);
  }
  blocks.push(el('p', { class: 'muted lane-mode-note' }, laneModeNote(capability)));
  return blocks;
}

/** A refusal names the step by id, because that is what a plan carries. The row has the
 *  name a few pixels below, so the table reads the name from it when the row is the carrier;
 *  a refusal that never wrote a row can only show the id, and says that rather than guessing. */
function laneStepLabel(source, nodeId) {
  if (!nodeId) return 'step';
  const node = source && Array.isArray(source.nodes)
    ? source.nodes.find((row) => row.nodeId === nodeId)
    : null;
  return (node && node.name) || nodeId;
}

/** The unmet/warning tables. Always rendered when non-empty: a green lane that silently
 *  skipped steps is the failure mode this whole surface exists to avoid. */
function laneDiagnosisBlocks(source, tail) {
  const { unmet, warnings } = laneDiagnosis(source);
  const blocks = [];
  if (unmet.length) {
    blocks.push(el('details', { class: 'lane-unmet', open: 'open' }, [
      el('summary', {}, `${unmet.length} step${unmet.length === 1 ? '' : 's'} will not run`),
      el('ul', {}, unmet.map((row) => el('li', {}, [
        el('strong', {}, laneStepLabel(source, row.nodeId)),
        el('span', {}, ` — ${LANE_REASON_LABELS[row.reason] || row.reason || 'not runnable'}`),
        row.detail && row.detail !== row.reason ? el('p', {}, row.detail) : null,
      ]))),
    ]));
  }
  if (warnings.length) {
    blocks.push(el('details', { class: 'lane-warnings' }, [
      el('summary', {}, `${warnings.length} caution${warnings.length === 1 ? '' : 's'} from the plan`),
      el('ul', {}, warnings.map((row) => el('li', {}, [
        el('strong', {}, row.code || 'warning'),
        el('span', {}, row.detail ? ` — ${row.detail}` : ''),
      ]))),
    ]));
  }
  if (tail) blocks.push(tail);
  return blocks;
}

function paintLaneRail(host) {
  const run = laneRun;
  if (!run) {
    if (laneRunError) {
      clear(host).append(railIntro('Lane run', 'The lane could not be read.'), emptyRail('Run unavailable', laneRunError));
      return;
    }
    clear(host).append(railIntro('Lane run', 'Loading this lane…'));
    return;
  }
  const summary = run.summary || {};
  const counts = summary.counts || {};
  const park = laneParkInfo(run);
  const done = (run.nodes || []).filter((node) => ['succeeded', 'skipped'].includes(node.status)).length;
  const progress = run.nodes && run.nodes.length ? `${done} of ${run.nodes.length} steps done` : 'no steps';
  clear(host).append(
    railIntro('Lane run', `${run.status} · ${progress}${run.graphRevision ? ` · graph revision ${run.graphRevision}` : ''}`),
    el('div', { class: 'rail-summary lane-run-summary' }, [
      summaryStat(counts.settled || 0, 'settled', 'done'),
      summaryStat(counts.running || 0, 'running', 'running'),
      summaryStat(counts.waiting || 0, 'holding', 'waiting'),
      summaryStat(counts.pending || 0, 'queued', 'idle'),
    ]),
  );
  if (run.error) host.append(el('p', { class: 'lane-error' }, run.error));
  if (run.identityNote) host.append(el('p', { class: 'lane-identity-note', role: 'note' }, run.identityNote));
  if (laneActionError) host.append(el('p', { class: 'lane-error' }, laneActionError));
  host.append(...laneDiagnosisBlocks(run, null));
  if (laneRunError) host.append(el('p', { class: 'lane-error' }, laneRunError));
  host.append(laneControls(host, run, park));
  host.append(el('div', { class: 'rail-section-label' }, 'Steps'));
  host.append(el('div', { class: 'rail-job-list lane-node-list' }, (run.nodes || []).map((node) => laneNodeCard(node, park))));
  host.append(el('div', { class: 'rail-action-row' }, [
    laneRefreshButton(host),
    el('a', { class: 'rail-action-link', href: `#/workflows/${encodeURIComponent(run.workflowId || '')}` }, 'Open the graph'),
  ]));
}

function laneControls(host, run, park) {
  const actions = el('div', { class: 'lane-controls' });
  const terminal = laneIsClosed(run.status);
  const button = (label, kind, action, title) => {
    const item = el('button', {
      type: 'button',
      class: `btn tiny lane-action${kind ? ` ${kind}` : ''}`,
      disabled: laneBusy ? 'disabled' : null,
      title: title || null,
    }, label);
    item.addEventListener('click', () => { void runLaneAction(action, label); });
    return item;
  };
  if (park && park.questions.length) {
    const answer = el('textarea', { name: 'lane-answer', 
      class: 'lane-answer',
      rows: '2',
      'aria-label': 'Answer for the agent',
      placeholder: 'Answer the step above. It goes back into the same kagent session.',
    });
    actions.append(
      el('div', { class: 'task-form-field' }, [el('span', {}, `Answer for ${park.questions.map((node) => node.name).join(', ')}`), answer]),
      button('Send answer', 'primary', () => api.answerWorkflowRun(run.id, answer.value)),
    );
  }
  for (const node of park ? park.signoffs : []) {
    actions.append(el('div', { class: 'rail-action-row' }, [
      el('span', { class: 'lane-park-label' }, `Sign-off: ${node.name}`),
      button('Approve', 'primary', () => api.decideWorkflowRun(run.id, { decision: 'approved', nodeId: node.nodeId })),
      button('Reject', '', () => api.decideWorkflowRun(run.id, { decision: 'rejected', nodeId: node.nodeId })),
    ]));
  }
  for (const node of park ? park.gates : []) {
    actions.append(el('div', { class: 'rail-action-row' }, [
      el('span', { class: 'lane-park-label' }, `Gate: ${node.name} — ${laneGateNote(node.gateVerdict) || 'verdict comes from the graph'}`),
      button('Re-check gate', '', () => api.decideWorkflowRun(run.id, { nodeId: node.nodeId }), 'Re-reads the cards on the stored graph; score them on the workflow page first.'),
    ]));
  }
  if (terminal) {
    actions.append(button('Run again', 'primary', () => api.startWorkflowRun(run.workflowId, {
      text: (run.input && run.input.text) || '',
      ...(run.conversationId ? { conversationId: run.conversationId } : {}),
    }), 'Starts a new run of the current graph revision.'));
  } else {
    actions.append(button('Check now', '', () => api.continueWorkflowRun(run.id), 'Re-runs one driver pass: reads kagent, never re-sends a step already dialled.'));
    if (run.status !== 'cancelling') {
      actions.append(button('Stop lane', '', () => api.cancelWorkflowRun(run.id), 'Stops this gateway from driving the lane and cancels the tasks it can see.'));
    }
  }
  return actions;
}

function laneNodeCard(node, park) {
  const held = park ? park.nodes.some((row) => row.nodeId === node.nodeId) : false;
  const card = el('div', { class: `rail-job-card lane-node-card${held ? ' is-held' : ''}` }, [
    el('span', { class: `rail-job-status status-${laneTone(node.status)}`, 'aria-hidden': 'true' }),
    el('div', {}, [
      el('small', {}, [
        `${LANE_KIND_LABELS[node.kind] || node.kind || 'step'}${node.backend ? ` · ${node.backend}` : ''}`,
        node.targetSource ? el('span', { class: 'lane-target-source' }, ` · dialled from ${node.targetSource}`) : null,
      ].filter(Boolean)),
      el('strong', {}, `${node.name || node.nodeId} — ${node.status}`),
      laneNodeNote(node) ? el('p', {}, laneNodeNote(node)) : null,
      node.gateVerdict ? el('p', { class: 'lane-gate-note' }, laneGateNote(node.gateVerdict)) : null,
      node.verdict ? el('p', { class: 'lane-verdict' }, `verdict: ${node.verdict}`) : null,
      node.artifactChars ? el('p', { class: 'muted' }, `${node.artifactChars} characters returned into the session`) : null,
      node.droppedInputs && node.droppedInputs.length
        ? el('p', { class: 'lane-dropped' }, `Upstream output not handed over: ${node.droppedInputs.join(', ')}`)
        : null,
      laneNodeHandles(node),
    ]),
  ]);
  return card;
}

/** The handles a support conversation needs: which CR was dialled, and the session it
 *  was filed under. Names and ids only — never a credential or a transcript. */
function laneNodeHandles(node) {
  if (!node.contextId && !node.taskId && !node.crdName) return null;
  return el('details', { class: 'lane-handles' }, [
    el('summary', {}, `Session ${node.attempts ? `· ${node.attempts} attempt${node.attempts === 1 ? '' : 's'}` : ''}`),
    el('ul', {}, [
      node.crdName ? el('li', {}, `runtime name: ${node.crdName}`) : null,
      node.contextId ? el('li', {}, `context: ${node.contextId}`) : null,
      node.taskId ? el('li', {}, `task: ${node.taskId}`) : null,
      node.startedAt ? el('li', {}, `started: ${formatTime(node.startedAt)}`) : null,
      node.lastObservedAt ? el('li', {}, `last read: ${formatTime(node.lastObservedAt)}`) : null,
    ].filter(Boolean)),
  ]);
}

function renderActivityRail(host, jobs) {
  const visible = (jobs || []).slice(0, 12);
  clear(host).append(
    railIntro('Workspace activity', 'Recent planning and implementation runs, newest first.'),
    visible.length
      ? el('div', { class: 'rail-job-list', dataset: { panelSection: 'activity' } }, visible.map((job) => {
          const button = el('button', { type: 'button', class: 'rail-job-card' }, [
            el('span', { class: `rail-job-status status-${job.status || 'unknown'}`, 'aria-hidden': 'true' }),
            el('div', {}, [
              el('small', {}, `${job.kind === 'coding' ? 'Implementation' : 'Planning'} · ${job.status || 'unknown'}`),
              el('strong', {}, job.projectName || job.taskTitle || job.taskIdentifier || 'Agent run'),
              el('p', {}, job.error || `${(job.steps || []).length} recorded activity steps`),
            ]),
          ]);
          button.addEventListener('click', () => renderJobRail(host, job));
          return button;
        }))
      : emptyRail('No activity yet', 'Scheduled planning and implementation runs will appear here.'),
    el('a', { class: 'rail-action-link', href: '#/agent-jobs' }, 'View complete job history')
  );
}

function formField(label, control) {
  return el('label', { class: 'task-form-field' }, [el('span', {}, label), control]);
}

function summaryStat(value, label, tone) {
  return el('div', { dataset: { tone } }, [el('strong', {}, String(value)), el('span', {}, label)]);
}

function emptyRail(title, copy) {
  return el('div', { class: 'empty-rail' }, [el('strong', {}, title), el('p', {}, copy)]);
}

/* ------------------------- workflow agents offered in chat ------------------------- */

/**
 * The agent list comes from the stored workflow graphs, and the gateway decides
 * who is in it: this view never re-implements the persona grant or the gate
 * verdict, because a picker that widens itself in the browser is an access bug
 * rather than a display one. The payload is cheap and changes only when an
 * author edits a graph or a reviewer scores a gate, so it is cached for the
 * session with an explicit refresh.
 */
let chatAgentsCache = null;
let chatAgentsInFlight = null;
let chatAgentsError = null;
// The chosen agent scopes the next omnibox message. Cleared whenever it stops
// being defensible: a refresh that no longer lists it is the server telling us
// a gate moved or a grant changed, and silently falling back to unscoped
// routing would send a message meant for one agent to whatever the classifier
// decides.
let chosenChatAgent = null;
// The composer's intent suggestions are painted from the same server-decided
// payload as the rail; the live composer registers its repaint closure here so
// a gate event or refresh can update both views together.
let repaintSuggestions = null;
// Chat-agent verdicts are project-scoped (the bound workflow and its gate
// scores live there), so a cached payload must not survive an org/project switch.
let chatAgentsScope = null;

function fetchChatAgents({ refresh = false } = {}) {
  const scope = `${state.organizationId || ''}:${state.currentProjectId || ''}`;
  if (chatAgentsScope !== scope) {
    chatAgentsScope = scope;
    chatAgentsCache = null;
    chatAgentsInFlight = null;
  }
  if (chatAgentsCache && !refresh) return Promise.resolve(chatAgentsCache);
  if (!chatAgentsInFlight) {
    chatAgentsInFlight = api.getChatAgents()
      .then((payload) => {
        chatAgentsCache = payload && Array.isArray(payload.workflows) ? payload : { workflows: [] };
        chatAgentsError = null;
        const stillOffered = chatAgentsFlat(chatAgentsCache).some((agent) => (
          chosenChatAgent && agent.workflowId === chosenChatAgent.workflowId && agent.nodeId === chosenChatAgent.nodeId
        ));
        if (chosenChatAgent && !stillOffered) chosenChatAgent = null;
        return chatAgentsCache;
      })
      .catch((error) => {
        chatAgentsError = error && error.message ? error.message : 'The workflow agent list could not be read.';
        return chatAgentsCache || { workflows: [] };
      })
      .finally(() => { chatAgentsInFlight = null; });
  }
  return chatAgentsInFlight;
}

/** Re-read the verdicts after a gate is scored or grants change, and repaint
 *  both consumers: the chat rail (via its own reload) and the composer. */
function invalidateChatAgents() {
  chatAgentsCache = null;
  chatAgentsInFlight = null;
  if (!getAuthenticationState().authenticated) return;
  fetchChatAgents().then((payload) => { if (repaintSuggestions) repaintSuggestions(payload); });
}

function chatAgentsFlat(payload) {
  return (payload.workflows || []).flatMap((graph) => (graph.agents || []).map((agent) => ({ ...agent, workflowId: graph.id, workflowName: graph.name })));
}

function chatExcludedFlat(payload) {
  return (payload.workflows || []).flatMap((graph) => (graph.excluded || []).map((agent) => ({ ...agent, workflowId: graph.id, workflowName: graph.name })));
}

function chatAgentChip(agent, host) {
  const chosen = chosenChatAgent && chosenChatAgent.workflowId === agent.workflowId && chosenChatAgent.nodeId === agent.nodeId;
  const button = el('button', {
    type: 'button',
    class: chosen ? 'chat-agent-chip chosen' : 'chat-agent-chip',
    'aria-pressed': String(Boolean(chosen)),
    title: `${agent.backend === 'kagent' ? 'Published kagent step' : 'Substrate step'} · ${agent.category || 'Custom'} · from ${agent.workflowName}`,
  }, [
    el('strong', {}, agent.name),
    el('small', {}, chosen ? 'asked by name' : agent.category || ''),
  ]);
  button.addEventListener('click', () => {
    chosenChatAgent = chosen ? null : { workflowId: agent.workflowId, nodeId: agent.nodeId, name: agent.name };
    renderCurrentRail(host);
  });
  return button;
}

function chatAgentsSection(host) {
  const payload = chatAgentsCache;
  const body = el('div', { class: 'rail-chat-agents' });
  if (!payload) {
    body.append(el('p', { class: 'muted' }, 'Loading the workflow agents you may talk to…'));
    fetchChatAgents().then(() => renderCurrentRail(host));
  } else {
    const offered = chatAgentsFlat(payload);
    const blocked = chatExcludedFlat(payload);
    if (!offered.length && !blocked.length) {
      body.append(el('p', { class: 'muted' }, 'No workflow step is offered in chat yet. An author ticks “Offer this agent in the chat picker” on an agent node in the designer.'));
    }
    if (offered.length) {
      body.append(el('div', { class: 'chat-agent-chips' }, offered.map((agent) => chatAgentChip(agent, host))));
      body.append(el('p', { class: 'muted' }, chosenChatAgent
        ? `Messages are sent to ${chosenChatAgent.name}. Clear the chip to route them normally.`
        : 'Pick an agent to send the next message to that step instead of the general router.'));
    }
    if (blocked.length) {
      body.append(el('details', { class: 'chat-agent-blocked' }, [
        el('summary', {}, `Not available right now (${blocked.length})`),
        el('ul', {}, blocked.map((agent) => el('li', {}, [el('strong', {}, agent.name), el('span', {}, ` — ${agent.detail}`)]))),
      ]));
    }
    if (chatAgentsError) body.append(el('p', { class: 'muted' }, chatAgentsError));
    const refresh = el('button', { type: 'button', class: 'rail-action-link' }, 'Refresh after a gate is scored');
    refresh.addEventListener('click', () => {
      invalidateChatAgents();
      renderCurrentRail(host);
    });
    body.append(refresh);
  }
  return [el('div', { class: 'rail-section-label' }, 'Workflow agents in chat'), body];
}

/* ---------------- intent-aware suggestions ---------------- */

/** The composer's four intents. Labels and prompts are static; state and
 *  order come from the server-decided chat-agent payload. */
const SUGGESTION_CATALOG = [
  { intent: 'knowledge', label: 'Search docs & memory', prompt: 'Search docs & memory for ' },
  { intent: 'business', label: 'Assess a business idea', prompt: 'Assess this business idea: ' },
  { intent: 'troubleshooting', label: 'Troubleshoot a failed run', prompt: 'Troubleshoot this failed run: ' },
  { intent: 'implementation', label: 'Create an implementation task', prompt: 'Modify this implementation: ' },
];

// The gateway already words the explanation; these prefixes only classify
// which kind of "no" the user is facing, same distinctions as the rail's
// "Not available right now" list.
const SUGGESTION_DENIAL_PREFIX = {
  persona_denied: 'Your role isn\'t granted this',
  gate_unassessed: 'Not reached yet',
  gate_not_passed: 'Not reached yet',
  profile_missing: 'Not configured',
};

function suggestionTitle(verdict) {
  const prefix = SUGGESTION_DENIAL_PREFIX[verdict.reason] || 'Not available';
  return verdict.detail ? `${prefix}: ${verdict.detail}` : prefix;
}

/**
 * Per-intent verdict from the chat-agents payload, gated by the project's
 * full agent list (every workflow graph node, chat-offered or not — the
 * graph-level `intents` coverage the gateway computes): ACTIVE when an
 * allowed, unblocked stage serves it, DISABLED with the server's reason when
 * only denied or waterfall-blocked stages serve it, and FALLBACK (enabled,
 * unscoped) when no agent in the bound workflows claims the intent — the
 * omnibox classifier still routes it and the server enforces on send.
 *
 * The lowest `sequence` wins, so the waterfall's earliest stage both serves
 * the intent and positions the item in the row. Nothing here recomputes the
 * persona grant or the gate verdict — the browser projects server verdicts
 * only.
 */
function deriveSuggestionStates(payload) {
  const graphs = payload && Array.isArray(payload.workflows) ? payload.workflows : [];
  const offered = graphs.flatMap((graph) => (graph.agents || []).map((agent) => ({ ...agent, workflowId: graph.id, workflowName: graph.name })));
  const blocked = graphs.flatMap((graph) => (graph.excluded || []).map((agent) => ({ ...agent, workflowId: graph.id, workflowName: graph.name })));
  // Merge each graph's intent coverage across the tenant: a reachable stage
  // anywhere wins over a blocked one, otherwise the earliest sequence decides.
  const coverage = {};
  for (const graph of graphs) {
    for (const [intent, row] of Object.entries(graph.intents || {})) {
      const current = coverage[intent];
      if (!current
        || (current.blocked && !row.blocked)
        || (Boolean(current.blocked) === Boolean(row.blocked) && (row.sequence ?? 0) < (current.sequence ?? 0))) {
        coverage[intent] = row;
      }
    }
  }
  const states = new Map();
  SUGGESTION_CATALOG.forEach((item, index) => {
    const serves = (row) => Array.isArray(row.intents) && row.intents.includes(item.intent);
    const earliest = (rows) => rows.reduce((best, row) => (!best || (row.sequence ?? index) < (best.sequence ?? index) ? row : best), null);
    const open = earliest(offered.filter(serves));
    if (open) {
      states.set(item.intent, {
        state: 'active',
        sequence: open.sequence ?? index,
        // A kagent chat step answers 501 runtime_not_bound, so an active
        // kagent-backed item prefills without an auto-target.
        target: open.backend === 'kagent' ? null
          : { workflowId: open.workflowId, nodeId: open.nodeId, name: open.name },
      });
      return;
    }
    const covered = coverage[item.intent];
    if (covered && !covered.blocked) {
      // A stage serves the intent and the caller may use it, but the author
      // has not offered it in chat — prefill only; the classifier routes.
      states.set(item.intent, { state: 'active', sequence: covered.sequence ?? index, target: null });
      return;
    }
    const closed = covered && covered.blocked
      ? covered
      : earliest(blocked.filter(serves));
    states.set(item.intent, closed
      ? { state: 'disabled', sequence: closed.sequence ?? index, reason: closed.reason, detail: closed.detail }
      : { state: 'fallback', sequence: index });
  });
  return states;
}

function renderAgentRail(host, status, analysis) {
  clear(host);
  if (analysis) {
    host.append(
      railIntro('Enrichment details', 'The context behind the friendly answer.'),
      el('div', { class: 'rail-section-label' }, 'Model provenance'),
      detailCard([
        ['Provider', analysis.provider || 'Configured model'],
        ['Model', analysis.model || 'configured model'],
        ['Data route', 'Configured model provider'],
        ['Result', analysis.usedFallback ? 'Safe basic fallback' : 'Model-generated'],
      ]),
      analysis.constraints.length ? railList('Constraints', analysis.constraints) : null,
      analysis.assumptions.length ? railList('Assumptions noticed', analysis.assumptions) : null,
      analysis.questions.length ? railList('Open questions', analysis.questions) : null,
      analysis.warnings.length ? railList('Warnings', analysis.warnings) : null,
      analysis.details ? el('div', {}, [el('div', { class: 'rail-section-label' }, 'Enriched context'), el('p', { class: 'rail-copy' }, String(analysis.details))]) : null
    );
    return;
  }

  const safe = status || {};
  const counts = safe.counts || {};
  const pause = agentPauseInfo(safe);
  host.append(
    railIntro('Workspace setup', 'Automatic planning and the model that supports this conversation.'),
    el('div', { class: 'rail-summary' }, [
      el('div', {}, [el('strong', {}, String(counts.running || 0)), el('span', {}, 'active')]),
      el('div', {}, [el('strong', {}, String(counts.done || 0)), el('span', {}, 'done')]),
      el('div', {}, [el('strong', {}, String(counts.error || 0)), el('span', {}, 'needs help')]),
    ]),
    el('div', { class: 'rail-section-label' }, 'Current setup'),
    detailCard([
      ['Planning', pause ? t('agentPaused', 'Paused') : safe.scheduleEnabled ? `Every ${safe.intervalMinutes || 5} minutes` : 'Paused'],
      ['Model', safe.byomActiveModel || 'Not configured'],
      ['Acting as', safe.assumedRole ? safe.assumedRole.name : 'No role selected'],
      ['Labels', (safe.enrichLabels || []).join(', ') || 'Any'],
    ]),
    ...chatAgentsSection(host),
    el('a', { class: 'rail-action-link', href: '#/settings' }, 'Change workspace settings')
  );
}

function renderJobRail(host, job) {
  const steps = job.steps || [];
  clear(host).append(
    railIntro(job.projectName || job.taskIdentifier || 'Run activity', 'A detailed record of what the agent did.'),
    el('div', { class: 'rail-section-label' }, 'Run details'),
    detailCard([
      ['Status', job.status || 'unknown'],
      ['Started', formatTime(job.startedAt || job.createdAt)],
      ['Finished', job.finishedAt ? formatTime(job.finishedAt) : 'Still working'],
      ['Steps', String(steps.length)],
    ]),
    el('div', { class: 'rail-section-label' }, 'Activity'),
    steps.length
      ? el('ol', { class: 'activity-list' }, steps.map((step) => el('li', { class: `lvl-${step.level || 'info'}` }, [
          el('time', {}, formatTime(step.ts)),
          el('span', {}, step.message),
        ])))
      : el('p', { class: 'rail-copy' }, 'No detailed activity has been recorded yet.')
  );
}

function assistantMessage(title, copy, links = [], kind = '') {
  const titleAttrs = title && typeof title === 'object' ? title.attrs || {} : {};
  const copyAttrs = copy && typeof copy === 'object' ? copy.attrs || {} : {};
  const titleText = title && typeof title === 'object' ? title.text : title;
  const copyText = copy && typeof copy === 'object' ? copy.text : copy;
  return el('article', { class: `conversation-message assistant ${kind}`.trim() }, [
    el('div', { class: 'message-avatar' }, 'S'),
    el('div', { class: 'message-copy' }, [
      el('strong', { class: 'message-title', ...titleAttrs }, titleText),
      el('p', copyAttrs, copyText),
      links.length ? el('div', { class: 'message-links' }, links.map((link) => {
        const localized = link.i18n ? { dataset: { i18n: link.i18n, i18nFallback: link.label } } : {};
        if (link.href) return el('a', { href: link.href, ...localized, ...(link.external ? { target: '_blank', rel: 'noreferrer' } : {}) }, link.label);
        return el('button', { type: 'button', onclick: link.action, ...localized }, link.label);
      })) : null,
    ]),
  ]);
}

function userMessage(copy) {
  return el('article', { class: 'conversation-message user' }, [
    el('div', { class: 'message-avatar' }, 'You'),
    el('div', { class: 'message-copy' }, [el('p', { dataset: { userContent: 'true' } }, copy)]),
  ]);
}

function railIntro(title, copy) {
  return el('div', { class: 'rail-intro' }, [
    el('span', { class: 'rail-intro-icon' }, '◇'),
    el('div', {}, [el('strong', {}, title), el('p', {}, copy)]),
  ]);
}

function detailCard(rows) {
  return el('div', { class: 'detail-card' }, rows.flatMap(([label, value]) => [el('span', {}, label), el('strong', {}, value)]));
}

function railList(title, items) {
  return el('div', {}, [
    el('div', { class: 'rail-section-label' }, title),
    el('ul', { class: 'rail-list' }, items.map((item) => el('li', {}, item))),
  ]);
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
