import { join } from 'node:path';

import { expect, it } from 'vitest';

import { expectNoLeaks, secretsOf } from '../src/leaks.ts';
import { startLocalServer } from '../src/local-server.ts';
import { newPc, read, write, type RunResult } from '../src/pc.ts';

/**
 * A Claude Code setup as an OpenCode one and back, on the account: the built CLI, with no
 * terminal, converts the saved copy on one PC and restores the result on another. Runs on this OS
 * only, never in the CI step jobs.
 */
const USER = { username: 'e2e-convert', password: 'ginger-lantern-orbit-mellow-29' };
const LOGIN = ['--username', USER.username, '--password-stdin'];
const stdin = `${USER.password}\n`;

const ok = (result: RunResult) => {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};

it.skipIf(process.env['E2E_STEP'] !== undefined)(
  'converts a saved setup to the other agent and back',
  { timeout: 180_000 },
  async () => {
    const server = await startLocalServer();
    const options = { apiUrl: server.url, keychain: false };
    const [first, second] = await Promise.all([
      newPc('convert-1', options),
      newPc('convert-2', options),
    ]);
    const claude = (pc: typeof first, ...parts: string[]) => join(pc.home, '.claude', ...parts);
    const opencode = (pc: typeof first, ...parts: string[]) =>
      join(pc.home, '.config', 'opencode', ...parts);
    try {
      await write(claude(first, 'CLAUDE.md'), 'rules-to-convert');
      await write(claude(first, 'commands', 'fix.md'), 'fix-to-convert $0 on $1');
      await write(claude(first, 'keybindings.json'), '{}');
      await write(
        claude(first, 'settings.json'),
        JSON.stringify({ permissions: { deny: ['Bash(rm *)'] } }),
      );
      ok(await first.run(['register', ...LOGIN, '--yes'], stdin));
      ok(await first.run(['push', '--agent', 'claude-code', '--global', '--yes']));
      const there = ['convert', '--from', 'claude-code', '--to', 'opencode', '--yes'];
      const said = ok(await first.run(there)).stdout;
      expect(said).toContain('Keyboard shortcuts');
      await expect(read(opencode(first, 'AGENTS.md'))).rejects.toThrow('ENOENT');

      ok(await second.run(['login', ...LOGIN], stdin));
      ok(
        await second.run(['pull', '--agent', 'opencode', '--global', '--yes', '--allow-commands']),
      );
      expect(await read(opencode(second, 'AGENTS.md'))).toBe('rules-to-convert');
      expect(await read(opencode(second, 'commands', 'fix.md'))).toBe('fix-to-convert $1 on $2\n');
      expect(JSON.parse(await read(opencode(second, 'opencode.json')))).toEqual({
        permissions: [{ action: 'shell', resource: 'rm *', effect: 'deny' }],
      });
      await expect(read(claude(second, 'CLAUDE.md'))).rejects.toThrow('ENOENT');

      const back = ok(
        await second.run(['convert', '--from', 'opencode', '--to', 'claude-code', '--yes']),
      );
      expect(back.stdout).toContain('already has all of it');

      // The third agent, from either of the others.
      ok(await first.run(['convert', '--from', 'opencode', '--to', 'codex', '--yes']));
      ok(await second.run(['pull', '--agent', 'codex', '--global', '--yes', '--allow-commands']));
      expect(await read(join(second.home, '.codex', 'AGENTS.md'))).toBe('rules-to-convert\n');
      expect(await read(join(second.home, '.codex', 'rules', 'converted.rules'))).toBe(
        'prefix_rule(pattern = ["rm"], decision = "forbidden")\n',
      );
      const again = ok(
        await first.run(['convert', '--from', 'claude-code', '--to', 'codex', '--yes']),
      );
      expect(again.stdout).toContain('already has all of it');

      const wrong = await first.run(['convert', '--from', 'opencode', '--to', 'opencode', '--yes']);
      expect(wrong.code).toBe(1);

      expectNoLeaks(server, await secretsOf(USER, first, second), [
        'rules-to-convert',
        'fix-to-convert',
      ]);
    } finally {
      await Promise.all([first.remove(), second.remove()]);
      await server.close();
    }
  },
);
