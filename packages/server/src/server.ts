import { fileURLToPath } from 'node:url';

import { fromBase64 } from '@agentnomad/contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

import { createApi } from './api.ts';
import { createServerKeys } from './auth/server-keys.ts';
import { readServerEnv } from './db/env.ts';
import type { createApp } from './http/app.ts';
import type { ClientIp } from './http/rate-limit.ts';
import { createJsonLogger, describeError, type Logger } from './logging/logger.ts';

export interface ServerOptions {
  /** How to read the visitor's IP on this host. */
  readonly clientIp: ClientIp;
  readonly logger?: Logger;
}

export interface Server {
  readonly app: ReturnType<typeof createApp>;
  /** Applies the database migrations that are missing. Run it before serving requests. */
  migrate(): Promise<void>;
  /** Closes database connections (for graceful shutdown). */
  close(): Promise<void>;
}

/** Share of rate-limit hits that also prune expired counters and sessions. */
const PRUNE_CHANCE = 0.01;

/** Share of saves that also sweep files no setup points to. */
const SWEEP_CHANCE = 0.02;

/** Most connections at once: far under Postgres' own limit of 100. */
const MAX_CONNECTIONS = 10;

/** A request waits this long for a connection, and a query runs this long, before it fails. */
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 15_000;

/** `packages/server/drizzle`, from `src/` and from the compiled `dist/src/` alike. */
const migrationsFolder = fileURLToPath(
  new URL(import.meta.url.includes('/dist/') ? '../../drizzle' : '../drizzle', import.meta.url),
);

/**
 * Connections open lazily on the first query. An idle connection that drops (Postgres
 * restarting, a network blip) emits `error` on the pool, which Node would throw as an uncaught
 * exception with no listener: it is logged instead, and the pool opens a new connection on the
 * next query (BUG-02).
 */
export function createDatabasePool(connectionString: string, logger: Logger): Pool {
  const pool = new Pool({
    connectionString,
    max: MAX_CONNECTIONS,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
  });
  pool.on('error', (error: unknown) => {
    logger.error('pool_error', describeError(error));
  });
  return pool;
}

/**
 * Builds the production API from environment settings: reads them, opens the database pool and
 * hands both to createApi. Settings are checked first, so a missing or bad DATABASE_URL or
 * SERVER_SECRET stops startup with a clear message (values are never printed).
 */
export async function createServerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: ServerOptions,
): Promise<Server> {
  const settings = readServerEnv(env);
  const logger = options.logger ?? createJsonLogger();

  const pool = createDatabasePool(settings.DATABASE_URL, logger);
  const db = drizzle({ client: pool });
  const { app } = createApi({
    db,
    keys: await createServerKeys(fromBase64(settings.SERVER_SECRET)),
    clientIp: options.clientIp,
    logger,
    now: () => new Date(),
    randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
    shouldPrune: () => Math.random() < PRUNE_CHANCE,
    shouldSweep: () => Math.random() < SWEEP_CHANCE,
    logError: (message, error) => {
      logger.error('cleanup_failed', { message, ...describeError(error) });
    },
  });

  return {
    app,
    migrate: () => migrate(db, { migrationsFolder }),
    close: () => pool.end(),
  };
}
