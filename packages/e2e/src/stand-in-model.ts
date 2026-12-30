import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import * as z from 'zod';

/*
 * A model for the real Codex to talk to, on this machine: it always wants to run one command and
 * then says it is done. It keeps every request, so a test can see what Codex loaded.
 */

const Request = z.object({
  tools: z.array(z.looseObject({ name: z.string().optional() })).optional(),
  input: z.array(z.looseObject({ type: z.string().optional() })).optional(),
});

/** The shell tools of Codex, with how each takes a command. */
const SHELL_TOOLS: Readonly<Record<string, (command: string) => object>> = {
  exec_command: (cmd) => ({ cmd }),
  shell_command: (command) => ({ command }),
};

export interface StandInModel {
  /** For `base_url` of a provider. */
  readonly url: string;
  /** Everything Codex sent since the last call. */
  sent(): string;
  close(): Promise<void>;
}

export async function startStandInModel(command: string): Promise<StandInModel> {
  let requests: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      if (request.url?.includes('/responses') !== true) {
        response.writeHead(404).end('{}');
        return;
      }
      requests.push(body);
      const { tools = [], input = [] } = Request.parse(JSON.parse(body));
      const shell = tools.flatMap(({ name = '' }) => (name in SHELL_TOOLS ? [name] : []))[0];
      const ran = input.some(({ type }) => type?.endsWith('_output') === true);
      const item =
        shell !== undefined && !ran
          ? {
              type: 'function_call',
              id: 'f1',
              call_id: 'c1',
              name: shell,
              arguments: JSON.stringify(SHELL_TOOLS[shell]?.(command)),
            }
          : {
              type: 'message',
              id: 'm1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'stand-in-done', annotations: [] }],
            };
      const usage = {
        input_tokens: 1,
        input_tokens_details: null,
        output_tokens: 1,
        output_tokens_details: null,
        total_tokens: 2,
      };
      const event = (type: string, data: object) =>
        `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        event('response.created', { response: { id: 'r1' } }) +
          event('response.output_item.done', { output_index: 0, item }) +
          event('response.completed', {
            response: { id: 'r1', status: 'completed', output: [item], usage },
          }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    sent() {
      const all = requests.join('\n');
      requests = [];
      return all;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
