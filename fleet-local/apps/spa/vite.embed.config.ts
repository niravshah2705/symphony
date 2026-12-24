import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The embed bundle: one ES module exporting mountFleet and mountFleetChat, published at
// /fleet-embed/ and imported by the platform's own Fleet view and, for the conversation page, by
// views/agent.js. The standalone SPA build (vite.config.ts)
// is untouched — fleet-local/kind still serves that one from the BFF at the origin root.
//
// Library mode is what makes the entry a module instead of a page: it emits no
// index.html, keeps the entry's exports (preserveEntrySignatures defaults to 'strict'),
// and — with a single entry — would default to BOTH es and umd, hence formats: ['es'].
// Dynamic imports are left alone on purpose: the entry reaches several lazy chunks, and
// inlining them would ship one ~23MB file the platform would have to parse up front.
export default defineConfig({
  base: '/fleet-embed/',
  // Library mode deliberately leaves `process.env.NODE_ENV` unreplaced — a real npm
  // library must let its consumer decide. This bundle has no consumer that runs Node,
  // and react / assistant-ui / copilotkit keep `process.env.NODE_ENV !== "production"`
  // at MODULE TOP LEVEL, so the entry throws `ReferenceError: process is not defined`
  // the moment the Fleet view imports it. The app build gets this replacement from
  // Vite's app-mode defaults; here it must be spelled out.
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  plugins: [portalRoot(), react(), tailwindcss()],
  build: {
    outDir: 'dist-embed',
    emptyOutDir: true,
    lib: {
      entry: 'src/embed.tsx',
      formats: ['es'],
      fileName: 'fleet-embed',
      // A stable name: the entry fetches ./fleet-embed.css next to itself, so a hashed
      // stylesheet would have to be discovered at runtime.
      cssFileName: 'fleet-embed',
    },
    rollupOptions: {
      output: {
        // Library mode flattens assets to an unhashed '[name].[ext]', which collides as
        // soon as two packages ship a file of the same name (this build emits hundreds).
        // The stylesheet is the exception: the entry fetches ./fleet-embed.css next to
        // itself, so a hashed name would have to be discovered at runtime.
        assetFileNames: (asset) =>
          asset.names.some((name) => name.endsWith('.css')) ? 'fleet-embed.css' : 'assets/[name]-[hash][extname]',
      },
    },
  },
});

/**
 * Third-party overlays portal to document.body by default — CopilotKit's attachment
 * lightbox writes `createPortal(<div/>, document.body)`, Radix's Portal falls back to
 * `globalThis?.document?.body`. The embedded app renders into a shadow root, so content
 * portalled to the document would land outside the tree its stylesheet can reach: an
 * unstyled overlay painted over the platform shell.
 *
 * Only modules that actually call createPortal are rewritten, and only the two spellings
 * those libraries use — a bare `document.body` read (event listeners, focus checks,
 * scroll-lock bookkeeping) is left alone.
 */
function portalRoot(): Plugin {
  return {
    name: 'fleet-portal-root',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('node_modules') || !code.includes('createPortal')) return null;
      if (!/@(copilotkit|radix-ui|a2ui|assistant-ui)\//.test(id)) return null;
      const next = code
        .replace(/,\s*document\.body\s*\)/g, ', (globalThis.__FLEET_PORTAL_ROOT__ || document.body))')
        .replace(/globalThis\?\.document\?\.body/g, '(globalThis.__FLEET_PORTAL_ROOT__ || globalThis?.document?.body)');
      return next === code ? null : { code: next, map: null };
    },
  };
}
