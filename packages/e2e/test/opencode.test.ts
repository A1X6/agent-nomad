import { join } from 'node:path';

import { expect, it } from 'vitest';

import { expectNoLeaks, secretsOf } from '../src/leaks.ts';
import { startLocalServer } from '../src/local-server.ts';
import { newPc, read, write, type RunResult } from '../src/pc.ts';

/**
 * OpenCode beside Claude Code on one account: the built CLI, with no terminal, saves both setups,
 * restores OpenCode's alone on a second PC with its comments, and takes one thing out of it.
 * Runs on this OS only, never in the CI step jobs.
 */
const USER = { username: 'e2e-opencode', password: 'walnut-harbor-violet-kettle-73' };
const LOGIN = ['--username', USER.username, '--password-stdin'];
const stdin = `${USER.password}\n`;

const CONFIG = `{
  // model-comment-of-the-laptop
  "model": "anthropic/claude-sonnet-5-5",
  "mcp": {
    "servers": {
      "docs": { "type": "remote", "url": "https://docs.example/mcp" },
      "db": { "type": "local", "command": ["db-mcp"] }, // read only
    },
  },
}
`;

const ok = (result: RunResult) => {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};

it.skipIf(process.env['E2E_STEP'] !== undefined)(
  'saves OpenCode beside Claude Code and restores it alone',
  { timeout: 180_000 },
  async () => {
    const server = await startLocalServer();
    const options = { apiUrl: server.url, keychain: false };
    const [first, second] = await Promise.all([
      newPc('opencode-1', options),
      newPc('opencode-2', options),
    ]);
    const config = (pc: typeof first, ...parts: string[]) =>
      join(pc.home, '.config', 'opencode', ...parts);
    try {
      await write(join(first.home, '.claude', 'CLAUDE.md'), 'claude-rules');
      await write(config(first, 'opencode.jsonc'), CONFIG);
      await write(config(first, 'AGENTS.md'), 'opencode-rules');
      await write(config(first, 'skills', 'review', 'SKILL.md'), 'review-skill-text');
      await write(config(first, 'service.json'), '{"password":"service-password"}');
      await write(join(first.project, '.opencode', 'agents', 'helper.md'), 'helper-agent-text');

      ok(await first.run(['register', ...LOGIN, '--yes'], stdin));
      const pushed = ok(await first.run(['push', '--global', '--yes'])).stdout;
      expect(pushed).toContain('Claude Code global setup');
      expect(pushed).toContain('OpenCode global setup');
      ok(await first.run(['push', '--agent', 'opencode', '--project', 'app', '--yes']));

      ok(await second.run(['login', ...LOGIN], stdin));
      const pull = ['pull', '--agent', 'opencode', '--yes', '--allow-commands'];
      ok(await second.run([...pull, '--global']));
      ok(await second.run([...pull, '--project', 'app']));
      expect(await read(config(second, 'opencode.jsonc'))).toBe(CONFIG);
      expect(await read(config(second, 'AGENTS.md'))).toBe('opencode-rules');
      expect(await read(join(second.project, '.opencode', 'agents', 'helper.md'))).toBe(
        'helper-agent-text',
      );
      for (const path of [config(second, 'service.json'), join(second.home, '.claude/CLAUDE.md')])
        await expect(read(path)).rejects.toThrow('ENOENT');

      ok(await second.run(['push', '--agent', 'opencode', '--global', '--remove', 'mcp/db']));
      const list = ok(await second.run(['list', '--items'])).stdout;
      expect(list).toContain('mcp/docs');
      expect(list).not.toContain('mcp/db');
      ok(await first.run([...pull, '--global', '--overwrite']));
      const after = await read(config(first, 'opencode.jsonc'));
      expect(after).toContain('// model-comment-of-the-laptop');
      expect(after).not.toContain('db-mcp');

      expectNoLeaks(server, await secretsOf(USER, first, second), [
        'opencode-rules',
        'model-comment-of-the-laptop',
        'review-skill-text',
        'helper-agent-text',
      ]);
    } finally {
      await Promise.all([first.remove(), second.remove()]);
      await server.close();
    }
  },
);
