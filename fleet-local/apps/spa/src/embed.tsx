import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { setEmbedded } from './embed/mode';
import { configureTransport, setTokenProvider } from './transport';
// The same load order as src/main.tsx, with the platform token map LAST so it wins over
// the guest's own palette on :host. Library mode extracts these into one stylesheet
// instead of injecting them, which is what keeps the guest CSS out of the platform's
// cascade — mountFleet fetches that file and adopts it into the shadow tree.
import '@assistant-ui/react-ui/styles/index.css';
import '@assistant-ui/react-ui/styles/markdown.css';
import './assistant-ui/ui/aui-theme.css';
import './theme/tokens.css';
import './styles.css';
import './theme/platform.css';

export interface FleetMountOptions {
  /**
   * The host's Firebase ID token. It must never reject — a throwing header source
   * aborts every request the app makes (header_resolution_failed) instead of letting
   * the BFF answer 401 like an ordinary unauthenticated call.
   */
  getToken: (force?: boolean) => Promise<string>;
  /** Absolute origin of the fleet control plane (the BFF). */
  bffBase: string;
  /** The platform gateway, for the paths that still read it. */
  apiBase?: string;
  /** A browser-reachable Langfuse UI; empty means it is not exposed. */
  langfuseUi?: string;
}

export interface FleetMountHandle {
  unmount(): void;
}

/** @font-face and @property are document-scoped registrations: inside a shadow
 *  stylesheet they are ignored, so they are split out and linked into the host head. */
const GLOBAL_AT_RULES = /@(?:font-face|property)\s*\{[^{}]*\}/g;

const portalGlobal = globalThis as typeof globalThis & { __FLEET_PORTAL_ROOT__?: HTMLElement };

/**
 * Mounts the fleet app inside the platform shell.
 *
 * The app renders into a shadow root, which is what keeps its stylesheet from reaching
 * the host: the guest declares --bg/--panel/--border/--text/--muted/--accent/--radius
 * on :root — the SAME names the platform declares — and Tailwind's preflight zeroes
 * every element the host does not explicitly style. Inside the shadow tree both are
 * contained, and the host's palette still arrives by inheritance (see
 * src/theme/platform.css).
 *
 * No /config.js is injected and no Firebase app is initialised: the host page already
 * loaded both, and a second initializeApp throws app/duplicate-app.
 */
export async function mountFleet(container: HTMLElement, options: FleetMountOptions): Promise<FleetMountHandle> {
  // The extracted stylesheet sits next to the entry, so the mount needs no host-side
  // URL: it is fetched from the module's own location.
  const cssHref = new URL('./fleet-embed.css', import.meta.url).href;
  const response = await fetch(cssHref);
  if (!response.ok) throw new Error(`The fleet stylesheet could not be loaded (${response.status}).`);
  const css = await response.text();

  setEmbedded(true);
  configureTransport({ bffBase: options.bffBase, apiBase: options.apiBase, langfuseUi: options.langfuseUi });
  setTokenProvider(options.getToken);

  const globalStyle = document.createElement('style');
  globalStyle.dataset.fleetEmbed = 'global';
  globalStyle.textContent = (css.match(GLOBAL_AT_RULES) ?? []).join('\n');
  document.head.appendChild(globalStyle);

  const host = document.createElement('div');
  host.className = 'fleet-embed-host';
  container.replaceChildren(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const shadowStyle = document.createElement('style');
  shadowStyle.textContent = css.replace(GLOBAL_AT_RULES, '');

  const root = document.createElement('div');
  root.className = 'fleet-embed-root';
  root.style.cssText = 'height:100%;display:flex;flex-direction:column;';

  // Third-party overlays (CopilotKit's lightbox, every Radix popover) default their
  // portal container to document.body; vite.embed.config.ts points them here instead,
  // so they land inside the shadow tree where this stylesheet can reach them.
  const portal = document.createElement('div');
  portal.dataset.fleetPortal = '';

  shadow.append(shadowStyle, root, portal);

  // public/js/theme.js only sets data-theme on <html> and dispatches nothing, so the
  // attribute itself is the channel. The host element carries it for the :host token
  // blocks; the inner root carries the class Tailwind's dark: variant matches on.
  const applyTheme = () => {
    const dark = document.documentElement.dataset.theme === 'dark';
    host.dataset.theme = dark ? 'dark' : 'light';
    host.classList.toggle('dark', dark);
    root.classList.toggle('dark', dark);
  };
  applyTheme();
  const observer = new MutationObserver(applyTheme);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  portalGlobal.__FLEET_PORTAL_ROOT__ = portal;

  const reactRoot = createRoot(root);
  reactRoot.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  return {
    unmount() {
      observer.disconnect();
      reactRoot.unmount();
      globalStyle.remove();
      host.remove();
      if (portalGlobal.__FLEET_PORTAL_ROOT__ === portal) delete portalGlobal.__FLEET_PORTAL_ROOT__;
      setTokenProvider(null);
      setEmbedded(false);
    },
  };
}
