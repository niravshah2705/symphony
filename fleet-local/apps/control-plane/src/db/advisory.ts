import type { PoolClient } from 'pg';
import { pool } from './client.ts';

// A pg advisory lock is owned by ONE session, and the pool hands a client back after every
// `pool.query`. So a lock taken through the pool is released the moment the connection returns
// to it — the second sweeper then acquires it happily and both bill the same turn. Every call
// here therefore checks out a dedicated client and keeps it for the whole critical section.
//
// This is what makes the deployment window safe rather than the mode switch. Rolling from
// interval timers to Cloud Run Jobs (or a manual Job run beside a tick) leaves two processes
// that both believe they are the sweeper; the name below is the only thing between them and a
// double-written flexprice.bulkEvents, which is a wrong invoice rather than a warning.

export type LockOutcome<T> = { acquired: true; value: T } | { acquired: false };

function lockKey(name: string): number {
  // hashtext() keeps the key in the int4 space, which is what pg_advisory_lock(bigint) takes as
  // a single-argument objid. The `fleet:` prefix is this database's namespace convention —
  // fleet_control is shared with the flexprice app's own tables, and a bare name could collide
  // with a lock the billing schema takes.
  return name.startsWith('fleet:') ? hash32(name) : hash32(`fleet:${name}`);
}

// Node has no pg_hashtext; a stable 32-bit FNV-1a is enough, because the only property that
// matters is that every process computes the same number for the same name. Collisions cost a
// skipped tick, not correctness, and two different sweep names colliding is impossible at this
// size (there are three).
function hash32(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

// Returns `acquired: false` without running `fn` when another holder has the lock: a sweep that
// starts late is a sweep that runs on the next tick, while a sweep that runs twice is a billing
// error. The lock is released and the client returned in all paths, including a throw.
export async function withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<LockOutcome<T>> {
  const client: PoolClient = await pool.connect();
  const key = lockKey(name);
  // pg's release(error) destroys the connection instead of returning it, which is the documented
  // way out of a session whose lock state is unknown. `client.destroy()` is not on PoolClient, and
  // releasing a client that still holds a lock would lend the next borrower a blocked lock table.
  let releaseError: Error | undefined;
  try {
    const { rows } = await client.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1) AS got', [key]);
    if (!rows[0]?.got) return { acquired: false };
    try {
      return { acquired: true, value: await fn() };
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [key]);
      } catch (err) {
        releaseError = err instanceof Error ? err : new Error(String(err));
        throw err;
      }
    }
  } finally {
    client.release(releaseError);
  }
}
