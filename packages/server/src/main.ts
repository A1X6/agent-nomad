/**
 * Starts the API as a Node web server. Everything else is built by createServerFromEnv, which
 * refuses to start with missing or invalid settings.
 */
import { serve } from '@hono/node-server';

import { cloudflareClientIp } from './hosting/client-ip.ts';
import { exitOnCrash } from './logging/crash.ts';
import { createJsonLogger, describeError } from './logging/logger.ts';
import { withCollector } from './logging/otlp.ts';
import { readPort } from './port.ts';
import { createServerFromEnv } from './server.ts';

const logger = withCollector(createJsonLogger(), process.env);
exitOnCrash(process, logger, (code) => process.exit(code));

try {
  const port = readPort(process.env);
  const server = await createServerFromEnv(process.env, { clientIp: cloudflareClientIp, logger });
  await server.migrate();
  const http = serve({ fetch: server.app.fetch, port }, () => {
    logger.info('server_started', { port });
  });

  // Docker sends SIGTERM before replacing a container: finish requests, close the pool.
  const shutdown = (signal: string) => {
    logger.info('server_stopping', { signal });
    http.close(() => {
      void server.close().finally(() => process.exit(0));
    });
  };
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
} catch (error) {
  // Bad settings or no database: log why (never the values) and stop, so the deploy fails visibly.
  logger.error('startup_failed', describeError(error));
  process.exit(1);
}
