// Boot the REAL entrypoint (src/server.ts) on a socket with the same non-secret env the driver
// uses, so a curl smoke run exercises the full app — including the CopilotKit mount that
// driver.mts deliberately skips. Needs a Postgres at FLEET_DATABASE_URL (see SKILL.md).
import { setDefaultEnv } from './env.mts';

setDefaultEnv(Number(process.env.SMOKE_PG_PORT ?? 55432));
process.env.PORT ??= String(process.env.SMOKE_PORT ?? 8099);

// server.ts runs migrate() on boot, and a docker-published port accepts TCP long before initdb
// finishes. Waiting on a real query is the only honest gate; a fixed sleep loses on a cold pull.
const { query } = await import('../../../src/db/client.ts');
for (let waited = 0; ; waited += 1000) {
  try {
    await query('SELECT 1');
    break;
  } catch (err) {
    if (waited >= 90_000) throw err;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
await import('../../../src/server.ts');
