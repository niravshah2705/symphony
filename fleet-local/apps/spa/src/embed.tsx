import { StrictMode, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ChatOnly, type FleetChatUnavailable } from './copilot/ChatOnly';
import { setEmbedded } from './embed/mode';
import { configureTransport, setTokenProvider } from './transport';
// The same load order as src/main.tsx, with the platform token map LAST so it wins over
// the guest's own palette on :host. Library mode extracts these into one stylesheet
// instead of injecting them, which is what keeps the guest CSS out of the platform's
// cascade — openFrame() fetches that file and adopts it into the shadow tree, for both
// entries (mountFleet renders the whole app, mountFleetChat only the conversation).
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

/** The two entries' shared half of the mount: transport, token source, shadow tree, theme. */
interface Frame {
  root: HTMLElement;
  unmount(): void;
}

/**
 * The plumbing both entries need, in one place on purpose.
 *
 * It is not a detail either mount can improvise: the shadow root is what keeps the guest's
 * `:root` palette and Tailwind's preflight out of the platform's cascade, the split stylesheet is
 * what keeps `@font-face` working, the portal div is where third-party overlays are rewritten to
 * land, and the theme observer is the only channel from the host's `data-theme` into the tree.
 * A second copy of that would drift the first time someone fixed one of the four.
 */
function openFrame(container: HTMLElement, options: FleetMountOptions): Promise<Frame> {
  // The extracted stylesheet sits next to the entry, so the mount needs no host-side
  // URL: it is fetched from the module's own location.
  const cssHref = new URL('./fleet-embed.css', import.meta.url).href;
  return fetch(cssHref)
    .then(async (response) => {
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

      return {
        root,
        unmount() {
          observer.disconnect();
          globalStyle.remove();
          host.remove();
          if (portalGlobal.__FLEET_PORTAL_ROOT__ === portal) delete portalGlobal.__FLEET_PORTAL_ROOT__;
          setTokenProvider(null);
          setEmbedded(false);
        },
      };
    });
}

/** Render one tree into the shared plumbing, and hand back the release. */
async function mountTree(container: HTMLElement, options: FleetMountOptions, tree: ReactElement): Promise<FleetMountHandle> {
  const frame = await openFrame(container, options);
  const reactRoot = createRoot(frame.root);
  reactRoot.render(<StrictMode>{tree}</StrictMode>);
  return {
    unmount() {
      reactRoot.unmount();
      frame.unmount();
    },
  };
}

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
  return mountTree(container, options, <App />);
}

/** Everything `mountFleetChat` needs beyond the shared identity and origins. */
export interface FleetChatMountOptions extends FleetMountOptions {
  /**
   * The host's conversation id, used as the fleet thread handle. On this wire the browser names
   * the conversation, and the platform's `conv_[A-Za-z0-9_-]{1,64}` and the BFF's
   * `sessions.thread_id` are the same kind of value, so it passes straight through.
   */
  threadId: string;
  /** The host's project, honoured only if the resolved fleet org actually has it. */
  projectId?: string;
  /** The host's organisation, matched against `api.me()`'s list by the mount. See ChatOnly. */
  orgHint?: { id?: string; name?: string };
  /**
   * Called when no chat can be shown, so the host can put its own chrome in the pane instead of
   * leaving the guest's one-line explanation there. Optional: the mount still renders a message.
   */
  onUnavailable?: (reason: FleetChatUnavailable, detail: string) => void;
}

/**
 * Mounts only the fleet chat — transcript, composer, Context Inspector — inside a host pane.
 *
 * `mountFleet` gives the host the whole admin app; this gives it the one surface a conversation
 * page needs, with the same identity, transport, theme and shadow-root rules. The chat is not
 * re-implemented here: `ChatOnly` renders the same `Workspace` + `FleetChat` tree the Fleet view's
 * Chat tab renders, which is why the Context Inspector arrives with it rather than needing its own
 * host-side panel (docs/CONTEXT_INSPECTOR.md).
 */
export async function mountFleetChat(container: HTMLElement, options: FleetChatMountOptions): Promise<FleetMountHandle> {
  const tree = (
    <ChatOnly
      pin={{ threadId: options.threadId }}
      hint={{ id: options.orgHint?.id, name: options.orgHint?.name, projectId: options.projectId }}
      onUnavailable={options.onUnavailable}
    />
  );
  return mountTree(container, options, tree);
}
