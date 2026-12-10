// Host for the fleet microfrontend. The fleet app (fleet-local/apps/spa) is published as an ES
// module at /fleet-embed/ and MOUNTED into this view: React renders into a shadow root under
// #view, so the platform's rail, topbar and footer stay on screen while the app owns the pane.
// Nothing here talks to the control plane — the native management view and the cross-origin
// client that served it (fleet-api.js) are gone with it.
//
// What this file must keep doing:
//   1. Hand the app the host's identity and origins. It must NOT initialise its own Firebase
//      app (the page already did, and a second initializeApp throws app/duplicate-app) and it
//      must not fetch /config.js (the host already loaded it) — both are why the guest reads
//      them from the mount options instead of from globals.
//   2. Tear the app down when the view is discarded. app.js calls dispose() from freshView()
//      before it replaces #view, and invalidate() on a workspace switch; a React root left
//      behind keeps its streams, timers and observers alive against a tenant that is gone.
//   3. Explain a failure in the platform's own chrome. An import that 404s must not leave a
//      blank pane with no way back.

import { el, loading } from '../dom.js';
import { getFirebaseIdToken } from '../auth.js';

const EMBED_ENTRY = '/fleet-embed/fleet-embed.js';

let mounted = null;     // the handle of the app currently on screen
let generation = 0;     // bumped by every render and every dispose; a stale mount bows out

export function invalidate() {
  dispose();
}

// Called before #view is replaced. The mount in flight is not unmounted here: its own
// renderFleet sees the generation move and unmounts itself when it resolves.
export function dispose() {
  generation += 1;
  const handle = mounted;
  mounted = null;
  handle?.unmount();
}

export async function renderFleet(view) {
  dispose();
  const mine = generation;

  const bffBase = global('__FLEET_BFF__');
  if (!bffBase) {
    view.replaceChildren(fallback('This deployment has no fleet control plane configured, so there is nothing to run here.'));
    return;
  }

  view.replaceChildren(loading('Loading the fleet workspace…'));

  // One container per mount, so a mount that resolves after the view moved on can only ever
  // clobber its own detached wrapper — never the app a later render already put on screen.
  const container = el('div', { class: 'fleet-embed-mount' });
  try {
    const { mountFleet } = await import(EMBED_ENTRY);
    if (mine !== generation) return;
    view.replaceChildren(container);
    const handle = await mountFleet(container, {
      // Never rejects: a throwing header source aborts every request the app makes
      // (header_resolution_failed) instead of letting the BFF answer 401 like any other
      // unauthenticated call. auth.js returns '' for an anonymous session.
      getToken: (force) => getFirebaseIdToken(force),
      bffBase,
      apiBase: global('__API_BASE__'),
      langfuseUi: global('__FLEET_LANGFUSE_UI__'),
    });
    if (mine !== generation) {
      handle.unmount();
      return;
    }
    mounted = handle;
  } catch (err) {
    if (mine !== generation) return;
    view.replaceChildren(fallback('The fleet app could not be loaded.', err?.message || String(err), () => renderFleet(view)));
  }
}

function global(name) {
  const value = typeof window !== 'undefined' ? window[name] : '';
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

// The platform's own chrome for the states where there is no app to show.
function fallback(message, detail = '', retry = null) {
  const children = [
    el('div', { class: 'page-head' }, [
      el('div', {}, [el('h1', {}, 'Fleet'), el('p', { class: 'muted' }, message)]),
    ]),
  ];
  if (detail) children.push(el('div', { class: 'error-banner' }, detail));
  if (retry) children.push(el('button', { class: 'primary', type: 'button', onClick: retry }, 'Retry'));
  return el('div', { class: 'fleet-embed-fallback' }, children);
}
