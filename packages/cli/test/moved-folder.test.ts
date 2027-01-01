import { describe, expect, it } from 'vitest';

import { movedFolderNote } from '../src/agents/shared/moved-folder.ts';
import { join } from 'node:path';
import { collected, collectedJson, useTempDir } from './fakes.ts';
import {
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpencodeAdapter,
} from '../src/index.ts';

let root: string;
useTempDir('agentnomad-moved-', (dir) => (root = dir));

describe('a setup pulled onto a PC that keeps the folder elsewhere', () => {
  const pc = () => ({
    homedir: join(root, 'home'),
    platform: process.platform,
    env: {
      CLAUDE_CONFIG_DIR: join(root, 'moved'),
      CODEX_HOME: join(root, 'moved'),
      XDG_CONFIG_HOME: join(root, 'moved'),
    },
  });
  const line = { statusLine: { type: 'command', command: 'node ~/.claude/line.mjs' } };

  it.each([
    [
      'Claude Code',
      createClaudeCodeAdapter,
      [
        collectedJson('settings.json', line),
        collected('line.mjs', 'x'),
        collected('CLAUDE.md', '@~/.claude/more.md'),
        collected('more.md', 'x'),
      ],
    ],
    [
      'Codex',
      createCodexAdapter,
      [
        collected('config.toml', 'notify = ["node", "~/.codex/done.mjs"]\n'),
        collected('done.mjs', 'x'),
      ],
    ],
    [
      'OpenCode',
      createOpencodeAdapter,
      [
        collectedJson('opencode.json', { instructions: ['~/.config/opencode/notes/a.md'] }),
        collected('notes/a.md', 'x'),
      ],
    ],
  ])('%s: what its settings name by the usual folder comes too', async (_name, create, files) => {
    const report = await create(pc()).restorer.restore({ kind: 'global' }, files, () =>
      Promise.resolve('overwrite'),
    );
    expect(report.skipped).toEqual([]);
    expect(report.written).toHaveLength(files.length);
  });

  it('a file nothing names is refused there as well', async () => {
    const report = await createClaudeCodeAdapter(pc()).restorer.restore(
      { kind: 'global' },
      [collectedJson('settings.json', line), collected('other.mjs', 'x')],
      () => Promise.resolve('overwrite'),
    );
    expect(report.skipped).toEqual(['other.mjs']);
  });
});

describe('an agent folder that is elsewhere on one PC', () => {
  const on = (platform: NodeJS.Platform, homedir: string, baseDir: string) => ({
    displayName: 'Claude Code',
    usual: '.claude',
    platform,
    homedir,
    baseDir,
  });
  const LINUX = on('linux', '/home/a', '/data/claude');
  const WINDOWS = on('win32', 'C:\\Users\\A', 'D:\\Claude');
  const settings = (command: string) => [
    collected('settings.json', JSON.stringify({ statusLine: { command } })),
  ];

  it.each([
    [LINUX, 'node ~/.claude/line.mjs'],
    [LINUX, 'node "$HOME/.claude/line.mjs"'],
    [LINUX, 'node /home/a/.claude/line.mjs'],
    [WINDOWS, 'node C:/users/a/.claude/line.mjs'],
    [WINDOWS, 'node %USERPROFILE%\\.claude\\line.mjs'],
  ])('pull names the files that say where it usually is (%#)', (folder, command) => {
    const note = movedFolderNote(folder, settings(command), 'pull');
    expect(note).toContain(folder.baseDir);
    expect(note).toContain('settings.json names ~/.claude');
  });

  it('push names the files that say where it is here', () => {
    expect(movedFolderNote(WINDOWS, settings('node d:\\claude\\line.mjs'), 'push')).toContain(
      'D:\\Claude',
    );
    expect(movedFolderNote(LINUX, settings('node ~/.claude/line.mjs'), 'push')).toBeNull();
  });

  it('says nothing for the usual folder, other paths, or a text that only mentions it', () => {
    const usual = on('win32', 'C:\\Users\\A', 'c:\\users\\a\\.claude');
    expect(movedFolderNote(usual, settings('node ~/.claude/line.mjs'), 'pull')).toBeNull();
    expect(movedFolderNote(LINUX, settings('node ~/.claude-tools/x.mjs'), 'pull')).toBeNull();
    const notes = [collected('CLAUDE.md', 'My rules are in ~/.claude/rules.')];
    expect(movedFolderNote(LINUX, notes, 'pull')).toBeNull();
  });
});
