import { readFileSync } from 'node:fs';
import pg from 'pg';
import { config } from '../config.ts';

const { Pool } = pg;

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as never[]);
}

export async function one<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<T | undefined> {
  const res = await query<T>(text, params);
  return res.rows[0];
}

// Apply the idempotent schema on boot. schema.sql sits next to this module in
// src; the build copies it into dist (see package.json build script).
//
// The retry is for the window a node-pool recreate opens: postgres is rescheduling onto the new
// nodes, and a ClusterIP with no ready endpoint answers ECONNREFUSED rather than hanging. Failing
// the boot on the first refusal made the restart policy the only retry, and each attempt booted
// into the same window, so the front served 503 while the pod backed off. Bounded, and short
// enough to finish before the liveness probe's budget (~45s): a database that is truly gone still
// fails the boot rather than starting a server that answers 500.
const BOOT_ATTEMPTS = 15;
const BOOT_RETRY_MS = 2000;
const RETRYABLE_BOOT_CODES = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH'];

export async function migrate(): Promise<void> {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(sql);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= BOOT_ATTEMPTS || !RETRYABLE_BOOT_CODES.includes(code)) throw err;
      console.error(`database not reachable at boot (${attempt}/${BOOT_ATTEMPTS}): ${code}`);
      await new Promise((resolve) => setTimeout(resolve, BOOT_RETRY_MS));
    }
  }
}

export async function close(): Promise<void> {
  await pool.end();
}