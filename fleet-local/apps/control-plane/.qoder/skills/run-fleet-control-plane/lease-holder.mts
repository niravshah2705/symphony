// Hold an org's onboarding lease on its own connection, so another process can be observed
// refusing the claim. Prints ACQUIRED when it has the lock and releases it by exiting.
//   node lease-holder.mts <orgId> [seconds]
import { setDefaultEnv } from './env.mts';

setDefaultEnv(Number(process.env.SMOKE_PG_PORT ?? 55432));
const { withAdvisoryLock } = await import('../../../src/db/advisory.ts');
const { onboardLeaseName } = await import('../../../src/queue/onboard-lease.ts');
const { close } = await import('../../../src/db/client.ts');

const orgId = process.argv[2];
const secs = Number(process.argv[3] ?? 20);
if (!orgId) {
  console.error('usage: node lease-holder.mts <orgId> [seconds]');
  process.exit(2);
}

const outcome = await withAdvisoryLock(onboardLeaseName(orgId), async () => {
  console.log('ACQUIRED');
  await new Promise((r) => setTimeout(r, secs * 1000));
  return 'released';
});
console.log(JSON.stringify(outcome));
await close();
process.exit(0);
