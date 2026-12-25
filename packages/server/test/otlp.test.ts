import { describe, expect, it, vi } from 'vitest';

import { createJsonLogger } from '../src/logging/logger.ts';
import { withCollector } from '../src/logging/otlp.ts';
import { memoryLogger } from './support/fixtures.ts';

const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.test:4318' };
const now = () => 1_700_000_000_000;

describe('withCollector', () => {
  it('leaves the logger alone when no collector is set', () => {
    const { logger } = memoryLogger();
    expect(withCollector(logger, {})).toBe(logger);
    expect(withCollector(logger, { OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBe(logger);
  });

  it('writes the line as before and sends it with its service name and fields', () => {
    const lines: string[] = [];
    const logger = createJsonLogger((line) => lines.push(line));
    const send = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}')));
    withCollector(logger, env, { fetch: send, now }).info('request', {
      status: 200,
      path: '/health',
      cached: false,
      client: undefined,
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"event":"request"');
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe('http://collector.test:4318/v1/logs');
    const sent: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '');
    expect(sent).toEqual({
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'agentnomad-api' } }],
          },
          scopeLogs: [
            {
              scope: { name: 'agentnomad' },
              logRecords: [
                {
                  timeUnixNano: '1700000000000000000',
                  severityNumber: 9,
                  severityText: 'info',
                  body: { stringValue: 'request' },
                  attributes: [
                    { key: 'event', value: { stringValue: 'request' } },
                    { key: 'status', value: { doubleValue: 200 } },
                    { key: 'path', value: { stringValue: '/health' } },
                    { key: 'cached', value: { boolValue: false } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it('a collector that is down only adds one line to the base log', async () => {
    const { logger, errors } = memoryLogger();
    const down = vi.fn<typeof fetch>(() => Promise.reject(new Error('connect ECONNREFUSED')));
    withCollector(logger, env, { fetch: down, now }).error('request_failed', { status: 500 });

    await vi.waitFor(() => {
      expect(errors.map(({ event }) => event)).toEqual(['request_failed', 'log_not_sent']);
    });
    expect(errors[1]?.fields).toMatchObject({
      of: 'request_failed',
      errorMessage: 'connect ECONNREFUSED',
    });
    expect(down).toHaveBeenCalledTimes(1);
  });
});
