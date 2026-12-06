/**
 * Server-first persistence for the workflow designer.
 *
 * The canvas used to save only to localStorage, so a graph belonged to one
 * browser. This module owns the trip to `/api/workflows`: it loads the tenant's
 * graphs, carries over a pre-existing localStorage draft exactly once, and
 * pushes edits with the revision the server last gave us.
 *
 * localStorage stays in play as a DRAFT CACHE, not the source of truth: every
 * change is written locally first, so an offline tab or a closed laptop loses
 * nothing, and the next successful flush reconciles against the server copy.
 *
 * Revision conflicts are surfaced rather than resolved. Two tabs (or two
 * people) editing one graph is a decision for a human; silently last-write-wins
 * is how a teammate's lane disappears.
 */

export const WORKFLOW_SYNC_SOURCES = Object.freeze(['server', 'imported', 'seed', 'offline']);

/**
 * The canvas's components are stored by `kind` because the two live in different
 * collections with different rules: an agent profile can be a tenant COPY of a
 * platform component (delete it and the default returns), while a context has no
 * platform original. Keying the debt and the signature maps by `kind:id` keeps one
 * ledger for both without the id namespaces colliding.
 */
function componentKey(kind, id) {
  return `${kind}:${id}`;
}

/**
 * What counts as an edit to a component. `updatedBy`/`updatedAt`/`schemaVersion`/
 * `revision` move on every write, so a signature that included them would make each
 * flush look like a change and re-PUT every profile forever. The canvas-normalized
 * profile is what gets hashed on both sides: the server document carries a runtime
 * binding the designer cannot see, and the route preserves whatever a save omits.
 */
function componentSignature(profile) {
  const { updatedBy, updatedAt, schemaVersion, revision, ...rest } = profile || {};
  return JSON.stringify(rest);
}

// Which read-list feeds which canvas collection, and what the routes call the kind.
const COMPONENT_LISTS = Object.freeze([
  ['agents', 'customAgents', 'agent'],
  ['contexts', 'customContexts', 'context'],
]);

function isOfflineError(error) {
  // A network failure has no HTTP status. Anything with a status reached the
  // gateway, so the session is online and the response is a real answer.
  return !error || typeof error.status !== 'number';
}

function isConflict(error) {
  return Boolean(error && (error.code === 'revision_conflict' || error.status === 409));
}

export function createWorkflowSync({ client, model, storage = null, organizationId = '', canWrite = true }) {
  if (!client || typeof client.getWorkflows !== 'function') {
    throw new TypeError('createWorkflowSync needs a workflows API client');
  }
  if (!model || typeof model.normalizeState !== 'function') {
    throw new TypeError('createWorkflowSync needs the workflow model');
  }

  const revisions = new Map();
  const signatures = new Map();
  const onServer = new Set();
  const removed = new Set();
  const componentSignatures = new Map();
  const componentsOnServer = new Set();
  const componentsRemoved = new Set();
  // Graphs the server said are not writable here: a platform lane (`locked`, `scope:
  // 'global'`) and, in the locked default project, every graph in it. The canvas gates
  // its controls on this and a flush must never queue one — a 403 mid-flush would stop
  // the graphs that ARE writable behind it and leave the status line on "could not save".
  const locked = new Set();
  let projectLocked = false;
  let offline = false;
  let seededExamples = false;
  let context = {
    persona: null, grants: null, personas: [], gateTemplate: null,
    canAdminDefaults: false, namespace: null, agents: [], contexts: [], loaded: false,
    crs: [], materializedAt: null,
  };

  /**
   * A draft is only a draft if this browser actually stored one. Rehydrating an
   * absent key yields the built-in examples, and treating those as a draft would
   * import five graphs into a tenant that never had them.
   */
  function readDraft() {
    if (!storage || !organizationId) return null;
    try {
      const key = model.storageKeyForOrganization(organizationId);
      if (!key || storage.getItem(key) == null) return null;
      const result = model.readStateFromStorage(storage, organizationId);
      return result && result.state ? result.state : null;
    } catch (_) {
      return null;
    }
  }

  function writeDraft(state) {
    if (!storage || !organizationId) return { ok: false, error: 'Local storage is unavailable.' };
    try {
      return model.writeStateToStorage(storage, organizationId, state);
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : 'Local storage is unavailable.' };
    }
  }

  /**
   * What this browser still owes the server. Saves are debounced and a push can
   * be interrupted by a reload, a closed lid, or a dropped connection, so the
   * debt is written before the requests and cleared as each one is acknowledged.
   * Without it, the next load would take the server copy and quietly discard the
   * edit — the opposite of the draft-first promise above.
   */
  function debtKey() {
    const key = model.storageKeyForOrganization(organizationId);
    return key ? `${key}.pending` : '';
  }

  function readDebt() {
    if (!storage || !debtKey()) return { dirty: [], deleted: [], components: { dirty: [], deleted: [] } };
    try {
      const raw = storage.getItem(debtKey());
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || typeof parsed !== 'object') return { dirty: [], deleted: [], components: { dirty: [], deleted: [] } };
      const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []);
      const components = parsed.components && typeof parsed.components === 'object' ? parsed.components : {};
      // Both halves of the closure are seeded from the marker, so a component push
      // cannot rewrite the graph debt it does not know about, and vice versa.
      pendingGraphDebt = { dirty: ids(parsed.dirty), deleted: ids(parsed.deleted) };
      componentDebt = { dirty: ids(components.dirty), deleted: ids(components.deleted) };
      return { ...pendingGraphDebt, components: { ...componentDebt } };
    } catch (_) {
      return { dirty: [], deleted: [], components: { dirty: [], deleted: [] } };
    }
  }

  /**
   * Both halves of the marker live in one key, and each loop only ever knows its
   * own half. `writeDebt` is the graphs' voice and `setComponentDebt` the
   * components', so neither can drop what the other still owes by rewriting the
   * entry with its own fields alone.
   */
  let pendingGraphDebt = { dirty: [], deleted: [] };
  let componentDebt = { dirty: [], deleted: [] };

  function writeDebt({ dirty, deleted }) {
    pendingGraphDebt = { dirty: [...dirty], deleted: [...deleted] };
    if (!storage || !debtKey()) return;
    try {
      const owed = pendingGraphDebt.dirty.length || pendingGraphDebt.deleted.length
        || componentDebt.dirty.length || componentDebt.deleted.length;
      if (owed) storage.setItem(debtKey(), JSON.stringify({ ...pendingGraphDebt, components: { ...componentDebt } }));
      else storage.removeItem(debtKey());
    } catch (_) {
      // The draft is the durable copy; losing the marker costs a redundant push.
    }
  }

  function setComponentDebt(next) {
    componentDebt = { dirty: [...((next && next.dirty) || [])], deleted: [...((next && next.deleted) || [])] };
    writeDebt(pendingGraphDebt);
  }

  function recordRevisions(payload) {
    revisions.clear();
    onServer.clear();
    removed.clear();
    componentsOnServer.clear();
    componentsRemoved.clear();
    for (const workflow of payload.workflows || []) {
      if (!workflow || !workflow.id) continue;
      onServer.add(workflow.id);
      if (Number.isInteger(workflow.revision)) revisions.set(workflow.id, workflow.revision);
    }
    for (const [listKey, , kind] of COMPONENT_LISTS) {
      for (const profile of payload[listKey] || []) {
        // Only a tenant row is a component this browser may write. A platform default
        // arrives in the same list as the merged view of a browser constant, and a PUT
        // of one would create the row that constant claims to override — from fields
        // the platform document does not even carry.
        if (!profile || !profile.id || profile.custom !== true) continue;
        const key = componentKey(kind, profile.id);
        componentsOnServer.add(key);
      }
    }
  }

  /**
   * Which graphs and components the server already holds verbatim. Without it a
   * flush would PUT everything on every keystroke — and merely switching the active
   * workflow, which changes nothing at all, would write the whole collection. The
   * signature is taken from the canvas state rather than the server payload so both
   * sides of the comparison are normalized the same way.
   */
  function contentSignature(workflow) {
    const { revision, ...rest } = workflow || {};
    return JSON.stringify(rest);
  }

  function recordContent(state) {
    signatures.clear();
    componentSignatures.clear();
    for (const workflow of (state && state.workflows) || []) {
      if (workflow && workflow.id) signatures.set(workflow.id, contentSignature(workflow));
    }
    for (const [, stateKey, kind] of COMPONENT_LISTS) {
      for (const profile of (state && state[stateKey]) || []) {
        if (profile && profile.id) componentSignatures.set(componentKey(kind, profile.id), componentSignature(profile));
      }
    }
  }

  /**
   * Remember which graphs the read said are read-only. `locked` and `scope` survive
   * the canvas model's normalization; `canEdit` and `readOnly` do not, so the flags are
   * taken from the raw response and collapsed into this set before the state is built.
   */
  function recordLocks(payload) {
    locked.clear();
    projectLocked = payload.locked === true;
    for (const workflow of payload.workflows || []) {
      if (!workflow || !workflow.id) continue;
      if (projectLocked || workflow.locked === true || workflow.readOnly === true || workflow.canEdit === false) {
        locked.add(workflow.id);
      }
    }
    // A component has no client-side lock. A platform default is filtered out as a
    // tenant row (`custom !== true`) and a locked lane's own profile is refused by the
    // route, so the server decides those two — and in the locked default project the
    // canvas cannot edit anything in the first place.
  }

  /**
   * A step whose agent profile the canvas model does not know is refused by
   * normalizeNode, so it never reaches the graph — and the operator is left
   * looking at a shorter lane than the one the tenant saved, with no error to
   * explain the gap. Name the missing profiles instead.
   */
  function findHiddenSteps(rawWorkflows, state) {
    const hidden = new Set();
    const keptById = new Map(((state && state.workflows) || []).map((graph) => [graph.id, graph]));
    for (const graph of rawWorkflows || []) {
      const kept = keptById.get(graph && graph.id);
      if (!kept || !Array.isArray(graph.nodes)) continue;
      const keptRefs = new Set(kept.nodes.filter((node) => node.kind === 'agent').map((node) => node.refId));
      for (const node of graph.nodes) {
        if (node && node.kind === 'agent' && node.refId && !keptRefs.has(node.refId)) hidden.add(String(node.refId));
      }
    }
    return [...hidden];
  }

  /**
   * The tenant's own components: what the server saved, with this browser's
   * unpushed edits winning for the ids it owes and its pending deletions removed.
   * A platform default is not here — it has no tenant document, and the canvas
   * carries its copy as a constant.
   */
  function customComponents(payload, draft, debt = null) {
    const owed = new Set((debt && debt.components.dirty) || []);
    const gone = new Set((debt && debt.components.deleted) || []);
    const out = {};
    for (const [listKey, stateKey, kind] of COMPONENT_LISTS) {
      const local = (draft && Array.isArray(draft[stateKey]) ? draft[stateKey] : []).filter((profile) => profile && profile.id);
      const rows = (payload[listKey] || []).filter((profile) => profile && profile.id && profile.custom === true);
      const list = rows
        .filter((row) => !gone.has(componentKey(kind, row.id)))
        .map((row) => (owed.has(componentKey(kind, row.id)) ? local.find((profile) => profile.id === row.id) || row : row));
      const kept = new Set(list.map((row) => row.id));
      for (const profile of local) {
        if (gone.has(componentKey(kind, profile.id)) || kept.has(profile.id)) continue;
        list.push(profile);
      }
      out[stateKey] = list;
    }
    return out;
  }

  /** Build canvas state from a server payload, falling back to the local draft. */
  function stateFrom(payload, draft, { schemaVersion = 2, components = null } = {}) {
    const built = model.normalizeState({
      schemaVersion,
      activeWorkflowId: payload.activeWorkflowId
        || (draft && draft.activeWorkflowId)
        || (payload.workflows && payload.workflows[0] && payload.workflows[0].id)
        || '',
      workflows: payload.workflows || [],
      customAgents: components ? components.customAgents : ((draft && draft.customAgents) || []),
      customContexts: components ? components.customContexts : ((draft && draft.customContexts) || []),
    });
    return built && built.state ? built.state : built;
  }

  /**
   * Re-apply what this browser still owes the server: graphs it edited or
   * created but never pushed, and deletions the server has not seen. Anything
   * not in the debt keeps the server's copy, so a teammate's newer work wins.
   */
  function mergeDebt(serverState, draft, debt, components) {
    const owesComponents = debt.components.dirty.length || debt.components.deleted.length;
    if (!debt.dirty.length && !debt.deleted.length && !owesComponents) return serverState;
    const deleted = new Set(debt.deleted);
    const owed = new Set(debt.dirty);
    const byId = new Map(((draft && draft.workflows) || []).map((graph) => [graph.id, graph]));
    const graphs = (serverState.workflows || [])
      .filter((graph) => !deleted.has(graph.id))
      .map((graph) => (owed.has(graph.id) && byId.has(graph.id) ? byId.get(graph.id) : graph));
    for (const id of owed) {
      if (deleted.has(id) || !byId.has(id)) continue;
      if (!graphs.some((graph) => graph.id === id)) graphs.push(byId.get(id));
    }
    return stateFrom({ workflows: graphs }, draft, { components });
  }

  /**
   * Push the canvas's agent and context profiles, then the pending deletions.
   *
   * This runs before the graph loop for one reason: a step whose profile the catalog
   * does not have is dropped when the canvas re-reads the state, so a graph that
   * arrives first describes a lane the next reload shortens. And the card body is
   * what gets PUT — never the server document it came from. The route keeps the
   * runtime binding a field the request omits, so an edit here cannot undo a
   * materialization, and the designer has no way to write a credential into a profile
   * by keeping it in a local copy of the document.
   *
   * A component the gateway refuses is recorded and left alone rather than aborting
   * the flush: the graphs behind it are still the operator's own work, and one locked
   * profile in a shared default project must not make the whole canvas unsavable.
   */
  async function flushComponents(state, outstanding) {
    const problems = [];
    for (const [, stateKey, kind] of COMPONENT_LISTS) {
      const save = kind === 'agent' ? client.putWorkflowAgent : client.putWorkflowContext;
      const drop = kind === 'agent' ? client.deleteWorkflowAgent : client.deleteWorkflowContext;
      if (typeof save !== 'function' || typeof drop !== 'function') continue;
      const prefix = `${kind}:`;
      const bare = (key) => key.slice(prefix.length);
      const profiles = ((state && state[stateKey]) || []).filter((profile) => profile && profile.id);
      const present = new Set(profiles.map((profile) => profile.id));
      // The marker's half for this kind, plus anything the canvas holds that the
      // server does not have verbatim. A profile deleted since it was marked dirty is
      // not dirty any more: the deletion below is the request that describes it.
      const dirty = new Set(
        (outstanding.components.dirty || [])
          .filter((key) => key.startsWith(prefix) && present.has(bare(key))),
      );
      for (const profile of profiles) {
        const key = componentKey(kind, profile.id);
        // No client-side lock here, unlike a graph: the gateway refuses a write to a
        // profile a locked lane references, and a platform default has no tenant row to
        // overwrite. A refusal arrives as `problems` below, not as a skipped request.
        if (!componentsOnServer.has(key) || componentSignatures.get(key) !== componentSignature(profile)) dirty.add(key);
      }
      const deletions = [...new Set([...componentsRemoved, ...(outstanding.components.deleted || [])])].filter(
        (key) => key.startsWith(prefix) && !present.has(bare(key)),
      );
      let owed = { dirty: [...dirty], deleted: deletions };
      const owe = () => setComponentDebt(owed);
      owe();
      for (const key of deletions) {
        try {
          await drop(bare(key));
          componentsOnServer.delete(key);
          componentSignatures.delete(key);
        } catch (error) {
          if (isOfflineError(error)) return { offline: true, problems };
          problems.push({ kind, id: bare(key), error });
        }
        owed = { dirty: [...dirty], deleted: owed.deleted.filter((pending) => pending !== key) };
        owe();
      }
      for (const profile of profiles) {
        const key = componentKey(kind, profile.id);
        if (!dirty.has(key)) continue;
        const signature = componentSignature(profile);
        try {
          await save(profile.id, profile);
        } catch (error) {
          if (isOfflineError(error)) return { offline: true, problems };
          // The write was answered, so this profile is not owed work: re-trying a
          // refusal on every keystroke would only spam the audit log. The caller
          // reports it, and the next load reconciles against the server copy.
          problems.push({ kind, id: profile.id, error });
        }
        componentsOnServer.add(key);
        componentSignatures.set(key, signature);
        dirty.delete(key);
        owed = { dirty: [...dirty], deleted: owed.deleted };
        owe();
      }
      componentsRemoved.forEach((pending) => {
        if (pending.startsWith(prefix) && !deletions.includes(pending)) componentsRemoved.delete(pending);
      });
    }
    setComponentDebt({ dirty: [], deleted: [] });
    componentsRemoved.clear();
    return { problems };
  }

  /**
   * A component the operator deleted in the canvas, remembered until the server
   * agrees. Only a row the server confirmed is owed a DELETE: a profile created and
   * removed in the same session never reached it, and sending the request anyway would
   * answer 404 on every save after.
   */
  function forgetComponent(kind, id) {
    const key = componentKey(kind, id);
    if (componentsOnServer.has(key)) componentsRemoved.add(key);
    componentSignatures.delete(key);
    return true;
  }

  /**
   * Take the project's placement row from a materialize response into the read
   * context, so the panel that lists what the namespace holds is accurate the
   * moment the write succeeds rather than after a reload. Only these two fields:
   * `locked` and `namespace` come from the same row but are the server's verdict on
   * the whole read, and a partial overwrite of those would misreport editability.
   */
  function recordMaterialized(binding) {
    if (!binding || typeof binding !== 'object') return;
    context.crs = Array.isArray(binding.crs) ? binding.crs : context.crs;
    context.materializedAt = binding.materializedAt || context.materializedAt;
  }

  async function load() {
    const draft = readDraft();
    const debt = readDebt();
    const draftGraphs = draft && Array.isArray(draft.workflows) ? draft.workflows : [];
    const canMigrate = Boolean(draftGraphs.length && canWrite);
    let payload;
    try {
      // Local graphs we have not pushed ask the server to hold its platform
      // examples back: seeding the tenant first would fill the collection and
      // leave the v1 import below with nothing to import into.
      payload = await client.getWorkflows({ migrate: canMigrate });
    } catch (error) {
      if (isOfflineError(error)) {
        offline = true;
        if (draft) return { state: draft, source: 'offline', error, context: { ...context } };
        return { state: model.createInitialState(), source: 'offline', error, context: { ...context } };
      }
      // 401/403 is not a persistence problem; the caller's session handling owns it.
      throw error;
    }

    const serverAgents = payload.agents || [];
    // Server-published profiles (the demo's Games agent) become known to the
    // canvas model for every later re-normalization, not just this read.
    model.setServerProfileIds(serverAgents.map((profile) => profile && profile.id).filter(Boolean));
    context = {
      persona: payload.persona || null,
      grants: payload.grants || null,
      personas: payload.personas || [],
      gateTemplate: payload.gateTemplate || null,
      canAdminDefaults: Boolean(payload.canAdminDefaults),
      namespace: payload.namespace || null,
      agents: serverAgents,
      // Anonymous gallery (workflow/cards.js): default-type cards only; empty
      // for every authenticated payload.
      cards: payload.cards || [],
      contexts: payload.contexts || [],
      crs: Array.isArray(payload.crs) ? payload.crs : [],
      materializedAt: payload.materializedAt || null,
      loaded: true,
    };
    recordLocks(payload);

    let workflows = Array.isArray(payload.workflows) ? payload.workflows : [];
    let source = 'server';

    if (!workflows.length && canMigrate) {
      // The server imports into an empty collection inside a transaction, so a
      // second tab racing us gets `skipped` rather than a duplicate graph.
      let imported = null;
      try {
        imported = await client.importWorkflows(draftGraphs);
      } catch (error) {
        if (!isOfflineError(error) && error.status !== 400) throw error;
        imported = null;
      }
      if (imported && Array.isArray(imported.workflows) && imported.workflows.length) {
        workflows = imported.workflows;
        source = 'imported';
      }
    }

    if (!workflows.length) {
      // Nothing on the server and nothing importable from here: an answered
      // migration read is either a tenant that stopped seeding (the marker is
      // already set and its graphs were deleted) or an import the server
      // refused. Use the built-in examples rather than showing a blank canvas.
      recordRevisions({ workflows: [], agents: payload.agents, contexts: payload.contexts });
      // A tenant can hold components with no graphs: every lane deleted but the
      // profiles kept. Seeding the examples must not hide them, or the next save
      // would treat them as new authorship and the person loses their own list.
      const authored = customComponents(payload, null);
      const seeded = model.createInitialState();
      seeded.customAgents = authored.customAgents;
      seeded.customContexts = authored.customContexts;
      recordContent(seeded);
      seededExamples = true;
      return { state: seeded, source: 'seed', context: { ...context } };
    }

    recordRevisions({ workflows, agents: payload.agents, contexts: payload.contexts });
    seededExamples = false;
    // The signatures that decide what counts as an edit come from the SERVER's copy,
    // so a local edit the last flush never sent stays dirty through this load.
    const serverState = stateFrom({ workflows }, draft, { components: customComponents(payload, null) });
    const hiddenProfiles = findHiddenSteps(workflows, serverState);
    recordContent(serverState);
    const state = mergeDebt(serverState, draft, debt, customComponents(payload, draft, debt));
    offline = false;
    writeDraft(state);
    // An interrupted save resumes here rather than being rolled back by the load
    // that follows it. The push is revision-checked, so a teammate who saved
    // first turns this into a conflict instead of being overwritten.
    const owesAnything = debt.dirty.length || debt.deleted.length
      || debt.components.dirty.length || debt.components.deleted.length;
    if (owesAnything && canWrite) {
      return { state, source, sync: await flush(state), hiddenProfiles, context: { ...context } };
    }
    return { state, source, hiddenProfiles, context: { ...context } };
  }

  function revisionOf(id) {
    return revisions.has(id) ? revisions.get(id) : null;
  }

  /**
   * Push the canvas state. Draft-first: the local copy is written before any
   * request, so a failure here never loses work.
   */
  async function flush(state) {
    const draft = writeDraft(state);
    const draftWarning = draft.ok ? null : draft.error;
    if (!canWrite) return { status: 'readonly', draftWarning, context: { ...context } };
    if (offline) return { status: 'offline', draftWarning, context: { ...context } };

    let componentProblems = [];
    try {
      const outstanding = readDebt();
      const components = await flushComponents(state, outstanding);
      componentProblems = components.problems;
      if (components.offline) {
        offline = true;
        return { status: 'offline', draftWarning, componentProblems: components.problems, context: { ...context } };
      }
      if (seededExamples) {
        // The canvas is showing built-in examples this tenant does not have.
        // Adopt them with one transactional import rather than creating each
        // graph: if another tab filled the collection first, the server skips.
        const adopted = await client.importWorkflows(state.workflows || []);
        const list = adopted && Array.isArray(adopted.workflows) ? adopted.workflows : [];
        if (!list.length) {
          return { status: 'error', error: new Error('The workflow could not be saved.'), draftWarning, context: { ...context } };
        }
        recordRevisions({ workflows: list, agents: context.agents, contexts: context.contexts });
        recordContent(state);
        seededExamples = false;
        if (adopted.skipped) {
          return { status: 'conflict', serverWorkflows: list, draftWarning, context: { ...context } };
        }
        return { status: 'saved', workflows: list, draftWarning, componentProblems: components.problems, context: { ...context } };
      }
      // A delete is only sent if the graph is still absent at push time: undoing
      // a deletion, or re-creating the same id, must not delete the new content.
      const present = new Set((state.workflows || []).map((workflow) => workflow.id));
      // A locked graph is never owed, never deleted, never created. The debt keys are
      // per-organization, so a lane that became read-only after an earlier edit stops
      // pushing rather than failing the whole flush.
      const isLocked = (id) => locked.has(id) || projectLocked;
      const deletions = [...new Set([...removed, ...outstanding.deleted])].filter((id) => !present.has(id) && !isLocked(id));
      const dirty = new Set(outstanding.dirty.filter((id) => !isLocked(id)));
      for (const workflow of state.workflows || []) {
        if (isLocked(workflow.id)) continue;
        if (!onServer.has(workflow.id) || signatures.get(workflow.id) !== contentSignature(workflow)) dirty.add(workflow.id);
      }
      // Record the debt before sending anything: a reload mid-push resumes from it.
      writeDebt({ dirty: [...dirty], deleted: deletions });
      for (const id of deletions) {
        await client.deleteWorkflow(id);
        onServer.delete(id);
        revisions.delete(id);
        signatures.delete(id);
        dirty.delete(id);
        writeDebt({ dirty: [...dirty], deleted: deletions.filter((pending) => pending !== id) });
      }
      removed.clear();
      for (const workflow of state.workflows || []) {
        if (!dirty.has(workflow.id)) continue;
        const signature = contentSignature(workflow);
        if (onServer.has(workflow.id)) {
          const saved = await client.putWorkflow(workflow.id, workflow, revisionOf(workflow.id));
          if (saved && Number.isInteger(saved.revision)) revisions.set(workflow.id, saved.revision);
        } else {
          const created = await client.createWorkflow(workflow);
          onServer.add(workflow.id);
          if (created && Number.isInteger(created.revision)) revisions.set(workflow.id, created.revision);
        }
        signatures.set(workflow.id, signature);
        dirty.delete(workflow.id);
        writeDebt({ dirty: [...dirty], deleted: deletions.filter((pending) => pending !== workflow.id) });
      }
      writeDebt({ dirty: [], deleted: [] });
    } catch (error) {
      if (isConflict(error)) {
        const serverCopy = (error.payload && error.payload.workflow) || null;
        return { status: 'conflict', serverWorkflow: serverCopy, draftWarning, context: { ...context } };
      }
      if (isOfflineError(error)) {
        offline = true;
        return { status: 'offline', draftWarning, context: { ...context } };
      }
      return { status: 'error', error, draftWarning, context: { ...context } };
    }

    return { status: 'saved', draftWarning, componentProblems, context: { ...context } };
  }

  function forget(id) {
    // Refusing the marker, not the local edit: the canvas cannot delete a locked graph
    // (its control is disabled), and queueing a DELETE the gateway will refuse would
    // abort the writes that WERE allowed.
    if (locked.has(id) || projectLocked) return false;
    if (onServer.has(id)) removed.add(id);
    revisions.delete(id);
    signatures.delete(id);
    return true;
  }

  return {
    load,
    flush,
    forget,
    forgetComponent,
    recordMaterialized,
    isOffline: () => offline,
    setOnline: () => { offline = false; },
    revisionOf,
    context: () => ({ ...context }),
    writeDraft,
    readDraft,
    isLocked: (id) => locked.has(id) || projectLocked,
    isProjectLocked: () => projectLocked,
  };
}
