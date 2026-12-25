import { describeError, type LogFields, type Logger } from './logger.ts';

const SEVERITY = { info: 9, error: 17 } as const;
type Level = keyof typeof SEVERITY;

const SEND_TIMEOUT_MS = 3_000;
const DEFAULT_SERVICE_NAME = 'agentnomad-api';

type Value = NonNullable<LogFields[string]>;

function toAttribute([key, value]: readonly [string, Value]) {
  if (typeof value === 'number') return { key, value: { doubleValue: value } };
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  return { key, value: { stringValue: value } };
}

/** One log line in the OTLP/HTTP JSON shape (opentelemetry.io/docs/specs/otlp). */
function toOtlp(serviceName: string, now: number, level: Level, event: string, fields: LogFields) {
  const all: LogFields = { event, ...fields };
  const known = Object.entries(all).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, value] as const],
  );
  return {
    resourceLogs: [
      {
        resource: { attributes: [toAttribute(['service.name', serviceName])] },
        scopeLogs: [
          {
            scope: { name: 'agentnomad' },
            logRecords: [
              {
                timeUnixNano: `${String(now)}000000`,
                severityNumber: SEVERITY[level],
                severityText: level,
                body: { stringValue: event },
                attributes: known.map(toAttribute),
              },
            ],
          },
        ],
      },
    ],
  };
}

export interface CollectorDeps {
  readonly fetch: typeof fetch;
  readonly now: () => number;
}

/**
 * Sends every log line to an OpenTelemetry collector as well, when
 * `OTEL_EXPORTER_OTLP_ENDPOINT` is set. A line that cannot be sent never delays or fails a
 * request: the base logger still has it, and says why it was not sent. A small request per line
 * is enough here, so the OpenTelemetry packages are not needed.
 */
export function withCollector(
  base: Logger,
  env: Readonly<Record<string, string | undefined>>,
  deps: CollectorDeps = { fetch, now: Date.now },
): Logger {
  const endpoint = env['OTEL_EXPORTER_OTLP_ENDPOINT'];
  if (endpoint === undefined || endpoint === '') return base;
  const serviceName = env['OTEL_SERVICE_NAME'] ?? DEFAULT_SERVICE_NAME;

  const send = (level: Level, event: string, fields: LogFields = {}) => {
    deps
      .fetch(`${endpoint}/v1/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(toOtlp(serviceName, deps.now(), level, event, fields)),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      })
      .then((answer) => answer.body?.cancel())
      .catch((error: unknown) => {
        base.error('log_not_sent', { of: event, ...describeError(error), stack: undefined });
      });
  };

  return {
    info: (event, fields) => {
      base.info(event, fields);
      send('info', event, fields);
    },
    error: (event, fields) => {
      base.error(event, fields);
      send('error', event, fields);
    },
  };
}
