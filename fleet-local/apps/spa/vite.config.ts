import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Dev: vite serves the SPA and proxies API/auth to the BFF on :8080. In the
// cluster the BFF serves the built SPA itself (SPA_ROOT) at the origin root, so the
// default base is '/'. The published Firebase build sets FLEET_SPA_BASE=/fleet/ so the
// same dist serves under platform.archagentix.com/fleet/ — one build, two mounts.
// Tailwind v4 runs as the vite plugin: the theme lives in src/theme/tokens.css,
// no tailwind.config file.
export default defineConfig({
  base: process.env.FLEET_SPA_BASE || '/',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8080',
      '/healthz': 'http://localhost:8080',
      '/oauth2': 'http://localhost:8080',
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
