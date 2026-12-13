/**
 * Connecting to Postgres.
 *
 * Production uses Neon's serverless driver over WebSockets (plan §13): it
 * works from GitHub Actions and laptops alike, and supports transactions,
 * which every run write needs. Tests use PGlite, a real Postgres compiled to
 * WebAssembly that runs in-process, so the SQL is tested for real with no
 * network and no database to set up.
 */
import { fileURLToPath } from 'node:url';
import { neonConfig, Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { migrate } from 'drizzle-orm/neon-serverless/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import * as schema from './schema.js';

/** Either driver's database: the store only uses what they have in common. */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../drizzle', import.meta.url));

export interface Connection {
  db: Db;
  close(): Promise<void>;
}

export function connect(databaseUrl: string): Connection {
  // Node 22+ has a global WebSocket; older Node needs the `ws` package.
  if (!neonConfig.webSocketConstructor && typeof WebSocket !== 'undefined') {
    neonConfig.webSocketConstructor = WebSocket;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle({ client: pool, schema });
  return { db: db as unknown as Db, close: () => pool.end() };
}

/** Applies every migration in ./drizzle not yet applied. Safe to run repeatedly. */
export async function migrateNeon(databaseUrl: string): Promise<void> {
  if (!neonConfig.webSocketConstructor && typeof WebSocket !== 'undefined') {
    neonConfig.webSocketConstructor = WebSocket;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await migrate(drizzle({ client: pool, schema }), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
}
