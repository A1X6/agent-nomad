import { randomInt, randomUUID } from 'node:crypto';

import { MAX_BUNDLE_BYTES } from '@agentnomad/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createServerFromEnv, type Server } from '../src/server.ts';
import {
  b64,
  bearer,
  bytes,
  memoryLogger,
  putSetup,
  registerForToken,
} from './support/fixtures.ts';

/**
 * The production wiring (node-postgres, migrations at start) on a real, empty Postgres. The
 * other tests use PGlite, which has its own driver. Runs only where this is set, as in CI.
 */
const DATABASE_URL = process.env['AGENTNOMAD_TEST_DATABASE_URL'];

describe.skipIf(DATABASE_URL === undefined)('the server on a real Postgres', () => {
  const { logger, errors } = memoryLogger();
  /** New each run: the database keeps its count of new accounts per address between runs. */
  const address = `10.${String(randomInt(256))}.${String(randomInt(256))}.8`;
  let server: Server;

  beforeAll(async () => {
    server = await createServerFromEnv(
      { DATABASE_URL, SERVER_SECRET: b64(bytes(32, 7)) },
      { clientIp: () => address, logger },
    );
    await server.migrate();
  });
  afterAll(() => server.close());

  it('applies the migrations once: a second start changes nothing', async () => {
    await expect(server.migrate()).resolves.toBeUndefined();
  });

  it('gives back the largest setup exactly as it was saved', async () => {
    const token = await registerForToken(server.app, `postgres-${randomUUID().slice(0, 8)}`);
    const setup = bytes(MAX_BUNDLE_BYTES, 0).map((_, index) => index % 251);
    const saved = await putSetup(server.app, token, { expected: 0, body: setup });
    expect(saved.status).toBe(200);

    const list = await server.app.request('/bundles', { headers: bearer(token) });
    expect(await list.json()).toMatchObject({ items: [{ sizeBytes: MAX_BUNDLE_BYTES }] });
    const answer = await server.app.request('/bundles/claude-code/global', {
      headers: bearer(token),
    });
    expect(answer.status).toBe(200);
    expect(Buffer.from(await answer.arrayBuffer()).equals(Buffer.from(setup))).toBe(true);
    expect(errors).toEqual([]);
  });
});
