import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as z from 'zod';

import { parseJsonWith, valueOrNull } from '../../system/json.ts';
import { printableLine } from '../../ui/printable.ts';
import type { ProgramCli } from '../shared/program-cli.ts';

/*
 * OpenCode's chats through its own `opencode session` commands (2.7.0): they are in a database
 * only OpenCode should read and write. Each command runs with a private server (`--standalone`),
 * so nothing keeps running after it, and works beside an OpenCode that is open.
 */

interface ListedSession {
  readonly id: string;
  readonly title: string | undefined;
  readonly updated: number;
}

/** The chats OpenCode has on this PC. */
export interface OpencodeSessions {
  /** The newest chats of the project in this folder; without those of its subagents. */
  list(projectDir: string): Promise<readonly ListedSession[]>;
  /** A chat as OpenCode exports it; `null`: it is not on this PC. */
  read(id: string, projectDir: string): Promise<string | null>;
  /** Adds an exported chat to the project in this folder; fails when it is already here. */
  add(exported: string, projectDir: string): Promise<void>;
  remove(id: string, projectDir: string): Promise<void>;
}

/** An `opencode` command failed; the message is the first line of what it said. */
class SessionCommandError extends Error {
  constructor(output: string) {
    const line = output.split('\n').find((each) => each.trim() !== '') ?? 'no reason given';
    super(`OpenCode said: ${printableLine(line.trim())}`);
    this.name = 'SessionCommandError';
  }
}

const ListSchema = z.array(
  z.looseObject({ id: z.string(), title: z.string().optional(), updated: z.number() }),
);

/** The most chats listed, newest first. */
const NEWEST = 200;

/**
 * `cliWith` makes OpenCode's command with some variables set. It gets an empty settings folder
 * and no project settings, so reading a chat loads no plugin and starts no MCP server.
 */
export function createOpencodeSessions(
  cliWith: (env: Readonly<Record<string, string>>) => ProgramCli,
): OpencodeSessions {
  async function run(args: readonly string[], projectDir: string, exported?: string) {
    const folder = await mkdtemp(join(tmpdir(), 'agentnomad-opencode-'));
    try {
      const file = join(folder, 'chat.json');
      if (exported !== undefined) await writeFile(file, exported, { mode: 0o600 });
      const cli = cliWith({ XDG_CONFIG_HOME: folder, OPENCODE_DISABLE_PROJECT_CONFIG: '1' });
      const [verb = '', ...rest] = args;
      return await cli.run(
        ['session', verb, ...(exported === undefined ? [] : [file]), ...rest, '--standalone'],
        projectDir,
      );
    } finally {
      await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => undefined,
      );
    }
  }

  return {
    async list(projectDir) {
      const done = await run(
        ['list', '--format', 'json', '--max-count', String(NEWEST)],
        projectDir,
      );
      const listed = valueOrNull(parseJsonWith(ListSchema, done.stdout));
      if (done.exitCode !== 0 || listed === null) throw new SessionCommandError(done.stderr);
      return listed.map(({ id, title, updated }) => ({ id, title, updated }));
    },
    async read(id, projectDir) {
      const done = await run(['export', id], projectDir);
      if (done.exitCode === 0) return done.stdout;
      if (/session not found/i.test(done.stderr)) return null;
      throw new SessionCommandError(done.stderr);
    },
    async add(exported, projectDir) {
      const done = await run(['import', '--directory', projectDir], projectDir, exported);
      // A chat that is already here is said with exit code 0.
      if (done.exitCode !== 0 || !/imported session/i.test(done.stdout)) {
        throw new SessionCommandError(done.stderr || done.stdout);
      }
    },
    async remove(id, projectDir) {
      const done = await run(['delete', id], projectDir);
      if (done.exitCode !== 0) throw new SessionCommandError(done.stderr);
    },
  };
}
