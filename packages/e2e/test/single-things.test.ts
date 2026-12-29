import { join } from 'node:path';

import { expect, it } from 'vitest';

import { expectNoLeaks, secretsOf } from '../src/leaks.ts';
import { startLocalServer } from '../src/local-server.ts';
import { newPc, read, write, type RunResult } from '../src/pc.ts';

/**
 * Single things of a saved setup: the built CLI, with no terminal, adds one skill, removes one
 * MCP server and restores one skill on a second PC, and nothing else changes. Runs on this OS
 * only, never in the CI step jobs.
 */
const USER = { username: 'e2e-single-things', password: 'copper-lantern-meadow-quilt-58' };
const LOGIN = ['--username', USER.username, '--password-stdin'];
const stdin = `${USER.password}\n`;

const ok = (result: RunResult) => {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};

it.skipIf(process.env['E2E_STEP'] !== undefined)(
  'adds, removes and restores one thing at a time',
  { timeout: 180_000 },
  async () => {
    const server = await startLocalServer();
    const options = { apiUrl: server.url, keychain: false };
    const [first, second] = await Promise.all([
      newPc('things-1', options),
      newPc('things-2', options),
    ]);
    const claude = join(first.home, '.claude');
    try {
      await write(join(claude, 'CLAUDE.md'), 'rules-of-the-laptop');
      await write(join(claude, 'skills', 'review', 'SKILL.md'), 'review-skill-text');
      await write(
        join(first.home, '.claude.json'),
        JSON.stringify({ mcpServers: { alpha: { command: 'alpha' }, beta: { command: 'beta' } } }),
      );
      ok(await first.run(['register', ...LOGIN, '--yes'], stdin));
      ok(await first.run(['push', '--global', '--yes']));

      // A past chat: only when named, and the project may be in another folder on the other PC.
      const chat = `${JSON.stringify({ type: 'user', message: { content: 'chat-of-the-laptop' }, cwd: first.project })}\n`;
      const chatId = '11111111-1111-4111-8111-111111111111';
      const chatFile = (pc: typeof first) =>
        join(
          pc.home,
          '.claude',
          'projects',
          pc.project.replace(/[^A-Za-z0-9]/g, '-'),
          `${chatId}.jsonl`,
        );
      await write(chatFile(first), chat);
      ok(await first.run(['push', '--project', 'app', '--only', `chats/${chatId}`]));

      await write(join(claude, 'CLAUDE.md'), 'unfinished-rules');
      await write(join(claude, 'skills', 'notes', 'SKILL.md'), 'notes-skill-text');
      ok(await first.run(['push', '--global', '--only', 'skills/notes', '--remove', 'mcp/beta']));
      const list = ok(await first.run(['list', '--items'])).stdout;
      for (const name of ['skills/notes', 'skills/review', 'mcp/alpha'])
        expect(list).toContain(name);
      expect(list).not.toContain('mcp/beta');

      ok(await second.run(['login', ...LOGIN], stdin));
      ok(await second.run(['pull', '--global', '--only', 'skills/notes,instructions/CLAUDE.md']));
      ok(await second.run(['pull', '--project', 'app', '--yes']));
      expect(await read(chatFile(second))).toBe(chat);
      const there = join(second.home, '.claude');
      expect(await read(join(there, 'skills', 'notes', 'SKILL.md'))).toBe('notes-skill-text');
      expect(await read(join(there, 'CLAUDE.md'))).toBe('rules-of-the-laptop');
      await expect(read(join(there, 'skills', 'review', 'SKILL.md'))).rejects.toThrow('ENOENT');

      // The second PC pushes everything: what it left out stays saved.
      ok(await second.run(['push', '--global', '--yes']));
      const after = ok(await second.run(['list', '--items'])).stdout;
      for (const name of ['skills/notes', 'skills/review', 'mcp/alpha'])
        expect(after).toContain(name);

      const typo = await first.run(['push', '--global', '--remove', 'skills/nots']);
      expect(typo.code).toBe(1);
      expect(typo.stderr).toContain('skills/notes');

      expectNoLeaks(server, await secretsOf(USER, first, second), [
        'chat-of-the-laptop',
        'rules-of-the-laptop',
        'review-skill-text',
        'notes-skill-text',
      ]);
    } finally {
      await Promise.all([first.remove(), second.remove()]);
      await server.close();
    }
  },
);
