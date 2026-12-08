// Print a session cookie for a smoke user against the SAME database serve.mts is using, so the
// running server can be driven with plain curl. mintSession() is the app's own minting path.
import { setDefaultEnv } from './env.mts';

setDefaultEnv(Number(process.env.SMOKE_PG_PORT ?? 55432));
const { upsertUser } = await import('../../../src/db/users.ts');
const { mintSession } = await import('../../../src/auth/session.ts');
const { config } = await import('../../../src/config.ts');
const { close } = await import('../../../src/db/client.ts');

const user = await upsertUser({ sub: 'smoke-sub-1', email: 'smoke@fleet.dev', name: 'Smoke' } as never);
const sess = await mintSession({ uid: user.id, email: user.email });
process.stdout.write(`${config.sessionCookie}=${sess}\n`);
await close();
