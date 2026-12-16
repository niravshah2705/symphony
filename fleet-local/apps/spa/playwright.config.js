// Browser coverage for the CopilotKit workspace chat's a2ui turn. It runs against the dev
// preview (/dev/workspace-preview.html), which mounts the production MessageList, A2uiSurfaces
// and InterruptCard over the fixture catan turn — the same components FleetChat renders, without
// needing a cluster, a tenant, or a live qoder worker.

import { defineConfig } from '@playwright/test';

const port = Number(process.env.FLEET_SPA_E2E_PORT) || 5273;
const baseURL = process.env.FLEET_SPA_E2E_BASE_URL || `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  reporter: process.env.CI ? [['line'], ['html', { open: 'never' }]] : 'line',
  use: { baseURL, headless: true, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: process.env.FLEET_SPA_E2E_BASE_URL
    ? undefined
    : {
        command: `npx vite --host 127.0.0.1 --port ${port} --strictPort`,
        url: `${baseURL}/dev/workspace-preview.html?state=catan`,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
      },
});
