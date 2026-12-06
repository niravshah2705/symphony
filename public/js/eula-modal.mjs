import { el } from './dom.js';
import { renderLegalMarkdown } from './legal-markdown.mjs';
import { requiredEulaVersion } from './eula-gate.mjs';

// The terms prompt a signed-in user must answer before the workspace opens.
//
// The gateway holds this caller at the anonymous read-only surface until they
// accept (services/gateway/src/eula.js), so this dialog is a choice and not a
// notice: Escape does not dismiss it and a click outside does not either, because
// neither of those says "accepted" or "rejected" to the server. Declining is a
// real answer that gets recorded — it leaves the session signed in and read-only,
// with the toolbar notice carrying the same Accept action.
//
// The agreement is fetched and rendered rather than copied into a string, so the
// prompt and the published document (EULA.md → public/legal/terms.md) cannot drift
// apart into two different contracts.

const TERMS_DOC_URL = '/legal/terms.md';
const TERMS_PAGE_URL = '/terms/';

export function openEulaModal({
  session = {},
  onAccept = () => {},
  onDecline = () => {},
  loadDocument = null,
} = {}) {
  const version = requiredEulaVersion(session, '');

  const heading = el('h2', {
    class: 'eula-title', id: 'eula-modal-title',
    dataset: { i18n: 'eulaTitle' },
  }, 'Accept the End User License Agreement');

  const bodyCopy = el('p', {
    class: 'eula-lead', id: 'eula-modal-body',
    dataset: { i18n: 'eulaBody' },
  }, 'Read the agreement below. Accepting unlocks your workspace: tasks, runs, settings and saved work. Declining leaves you signed in with read-only access, and this prompt returns at every login until you accept.');

  const documentHost = el('article', {
    class: 'legal-document eula-document',
    lang: 'en',
    dir: 'ltr',
    tabindex: '0',
    role: 'document',
    'aria-label': 'End User License Agreement',
    'aria-busy': 'true',
    dataset: { i18nSkip: 'true' },
  }, [el('p', { class: 'loading', role: 'status' }, 'Loading the agreement…')]);

  const versionBadge = el('span', { class: 'eula-version' }, version ? `v${version}` : '');
  const fullLink = el('a', {
    class: 'eula-full-link', href: TERMS_PAGE_URL, target: '_blank', rel: 'noopener',
    dataset: { i18n: 'eulaViewTerms' },
  }, 'Open the full agreement in a new tab');

  const accept = el('button', {
    type: 'button', class: 'btn primary eula-accept', dataset: { i18n: 'eulaAccept' },
  }, 'I accept — unlock my workspace');
  const decline = el('button', {
    type: 'button', class: 'btn eula-decline', dataset: { i18n: 'eulaDecline' },
  }, 'Continue in read-only');

  const dialog = el('dialog', {
    class: 'eula-dialog',
    'aria-labelledby': 'eula-modal-title',
    'aria-describedby': 'eula-modal-body',
  }, [
    el('div', { class: 'eula-head' }, [
      el('div', { class: 'eula-head-copy' }, [heading, versionBadge]),
    ]),
    bodyCopy,
    documentHost,
    el('div', { class: 'eula-links' }, [fullLink]),
    el('div', { class: 'eula-actions' }, [decline, accept]),
  ]);

  let closed = false;
  const restore = document.activeElement;

  function closeDialog() {
    if (closed) return;
    closed = true;
    // `close()` on an already-closed dialog is fine, but a dialog that was never
    // opened (no showModal support) has no close() to call.
    try { if (typeof dialog.close === 'function' && dialog.open) dialog.close(); } catch (_) { /* ignore */ }
    dialog.remove();
    if (restore && typeof restore.focus === 'function') restore.focus({ preventScroll: true });
  }

  // Escape must not answer the question. Chrome fires `cancel` before closing;
  // vetoing it keeps the prompt up until the caller clicks one of the two buttons.
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); });
  dialog.addEventListener('click', (event) => {
    // A click that lands on the dialog element itself is a backdrop click.
    if (event.target === dialog) event.preventDefault();
  });

  accept.addEventListener('click', () => {
    accept.disabled = true;
    decline.disabled = true;
    Promise.resolve(onAccept()).catch(() => {
      // A failed write leaves the verdict un-accepted, so the prompt must stay
      // answerable rather than sit on a dead button.
      accept.disabled = false;
      decline.disabled = false;
    });
  });
  decline.addEventListener('click', () => {
    closeDialog();
    Promise.resolve(onDecline()).catch(() => {});
  });

  async function fetchTerms() {
    const response = await (loadDocument ? loadDocument(TERMS_DOC_URL) : fetch(TERMS_DOC_URL, {
      cache: 'no-cache',
      headers: { Accept: 'text/markdown' },
    }));
    if (!response.ok) throw new Error(`The agreement could not be loaded (status ${response.status}).`);
    return response.text();
  }

  async function renderTerms() {
    try {
      const markdown = await fetchTerms();
      if (closed) return;
      documentHost.replaceChildren(renderLegalMarkdown(markdown));
      documentHost.removeAttribute('aria-busy');
    } catch (error) {
      if (closed) return;
      const retry = el('button', { class: 'btn', type: 'button' }, 'Try again');
      retry.addEventListener('click', () => {
        documentHost.replaceChildren(el('p', { class: 'loading', role: 'status' }, 'Loading the agreement…'));
        void renderTerms();
      });
      documentHost.replaceChildren(
        el('div', { class: 'error-banner', role: 'alert' }, [
          el('strong', {}, 'The agreement could not be loaded.'),
          el('p', {}, (error && error.message) || 'Try again in a moment.'),
        ]),
        retry,
      );
      documentHost.removeAttribute('aria-busy');
    }
  }

  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', 'open');
  accept.focus({ preventScroll: true });
  void renderTerms();

  return { close: closeDialog, dialog };
}
