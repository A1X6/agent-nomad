import { describe, expect, it } from 'vitest';

import { collected, collectedJson, paths, text } from './fakes.ts';
import { CLAUDE_CODE_ITEMS } from '../src/agents/claude-code/setup-items.ts';
import { joinSetups, sameFiles, splitSetup, type CollectedFile } from '../src/index.ts';

const json = (files: readonly CollectedFile[], path: string): unknown =>
  JSON.parse(text(files, path));

/** A global setup with one of everything push can save. */
const GLOBAL: CollectedFile[] = [
  collectedJson('settings.json', {
    model: 'opus',
    theme: 'dark',
    env: { CLAUDE_CODE_PLUGIN_DIRS: '{{HOME}}/plugins/one' },
    permissions: { allow: ['Bash(ls)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.claude/hooks/stop.sh' }] }] },
    statusLine: { type: 'command', command: 'ccstatusline' },
    enabledPlugins: {
      'fmt@tools': true,
      'lint@tools': false,
      'mine@local-mkt': true,
      'probe@skills-dir': true,
      'cc-plugin-verbs@builtin': false,
    },
    extraKnownMarketplaces: {
      tools: { source: { source: 'github', repo: 'a/tools' } },
      unused: { source: { source: 'github', repo: 'a/unused' } },
    },
    pluginConfigs: { 'fmt@tools': { options: { width: 80 } } },
  }),
  collected('CLAUDE.md', 'Be brief. @notes/style.md'),
  collected('notes/style.md', 'style'),
  collected('keybindings.json', '{}'),
  collected('loop.md', 'loop'),
  collected('rules/tests.md', 'test first'),
  collected('hooks/stop.sh', '#!/bin/sh', true),
  collected('skills/review/SKILL.md', 'review'),
  collected('skills/review/ref/a.md', 'a'),
  collected('skills/probe/.claude-plugin/plugin.json', '{"name":"probe"}'),
  collected('skills/probe/hooks/hooks.json', '{"modules":["./m.ts"]}'),
  collected('agents/tester.md', 'tester'),
  collected('commands/git/save.md', 'save'),
  collected('workflows/audit.js', 'audit'),
  collected('themes/sea.json', '{"name":"sea"}'),
  collected('output-styles/calm.md', 'calm'),
  collected('agent-memory/tester/MEMORY.md', 'memory'),
  collected('.agentnomad/auto-memory/E--app/MEMORY.md', 'notes'),
  collectedJson('.agentnomad/claude.json', {
    mcpServers: { github: { command: 'gh-mcp' }, docs: { url: 'https://docs.example' } },
    diffTool: 'terminal',
  }),
  collectedJson('.agentnomad/plugins.json', {
    marketplaces: [{ name: 'tools', add: 'a/tools' }],
    plugins: [
      { id: 'fmt@tools', scope: 'user', commandSource: false },
      { id: 'lint@tools', scope: 'user', commandSource: false },
    ],
    skipped: [{ what: 'mine@local-mkt', reason: 'its marketplace is a local folder' }],
  }),
  collectedJson('.agentnomad/plugin-versions.json', {
    plugins: [{ id: 'fmt@tools', scope: 'user', version: '1.0.0' }],
  }),
  collectedJson('.agentnomad/programs.json', { programs: [] }),
  collected('.agentnomad/local-marketplaces/local-mkt.json', '{"name":"local-mkt"}'),
  collected('.agentnomad/plugin-dirs/0.json', '{"name":"one"}'),
  collected('.agentnomad/home/bin/notify.sh', 'notify', true),
  collected('.agentnomad/home/.config/ccstatusline/settings.json', '{}'),
  collected('.agentnomad/home/docs/team.md', 'team'),
  collected('.agentnomad/account-skills/poems/SKILL.md', 'poems'),
  collected('.agentnomad/account-plugins/cards.json', '{}'),
  collected('.agentnomad/plugin-data/fmt-tools/cache.txt', 'data'),
  collected('.agentnomad/plugin-store/probe_skills-dir-e89169932969.json', '{}'),
  collectedJson('.agentnomad/env.json', { variables: { GITHUB_TOKEN: 'secret', OTHER: 'x' } }),
  collected('from-a-newer-version.bin', new Uint8Array([0, 1, 2])),
];

const PROJECT: CollectedFile[] = [
  collected('CLAUDE.md', 'project'),
  collected('AGENTS.md', 'agents'),
  collected('docs/api.md', 'imported'),
  collected('.worktreeinclude', '.env'),
  collectedJson('.mcp.json', { mcpServers: { db: { command: 'db' }, web: { command: 'web' } } }),
  collectedJson('.claude/settings.json', { model: 'opus', hooks: { Stop: [] } }),
  collectedJson('.claude/settings.local.json', { model: 'haiku' }),
  collected('.claude/skills/deploy/SKILL.md', 'deploy'),
  collected('scripts/check.sh', 'check', true),
  collectedJson('.agentnomad/claude-json-project.json', {
    mcpServers: { mine: { command: 'mine' } },
    enabledMcpjsonServers: ['db'],
    disabledMcpjsonServers: ['web'],
  }),
  collected('.agentnomad/auto-memory/MEMORY.md', 'notes'),
];

const split = (files: readonly CollectedFile[]) => splitSetup(CLAUDE_CODE_ITEMS, files);
const allIds = (files: readonly CollectedFile[]) => split(files).items.map((item) => item.id);

/** The setup without the things in `ids`. */
function without(files: readonly CollectedFile[], ...ids: string[]) {
  const from = split(files);
  const take = new Set(from.items.map((item) => item.id).filter((id) => !ids.includes(id)));
  return joinSetups([{ from, take }]);
}

describe.each([
  ['global', GLOBAL],
  ['project', PROJECT],
])('a %s setup as single things', (_name, files) => {
  it('every file is in a thing, and all things together are the setup byte for byte', () => {
    const from = split(files);
    const covered = new Set(from.items.flatMap((item) => paths(item.files)));
    expect(files.filter((file) => !covered.has(file.path))).toEqual([]);
    const joined = joinSetups([{ from, take: new Set(allIds(files)) }]);
    const byPath = (a: CollectedFile, b: CollectedFile) => (a.path < b.path ? -1 : 1);
    expect([...joined].sort(byPath)).toEqual([...files].sort(byPath));
  });

  it('ids are unique and every thing is under a known group', () => {
    const from = split(files);
    expect(new Set(allIds(files)).size).toBe(from.items.length);
    const groups = CLAUDE_CODE_ITEMS.groups.map((group) => group.id);
    expect(from.items.filter((item) => !groups.includes(item.group))).toEqual([]);
  });

  it('each thing taken out and put back gives the same setup, and nothing else changes', () => {
    for (const id of allIds(files)) {
      const less = without(files, id);
      expect(allIds(less)).toEqual(allIds(files).filter((other) => other !== id));
      const back = joinSetups([
        { from: split(files), take: new Set([id]) },
        { from: split(less), take: new Set(allIds(less)) },
      ]);
      // Lists may come back in another order, so the things are compared, not the files.
      const things = (setup: readonly CollectedFile[]) =>
        new Map(split(setup).items.map((item) => [item.id, item.files]));
      const [before, after] = [things(files), things(back)];
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      for (const [other, parts] of before)
        expect({ id, other, same: sameFiles(parts, after.get(other) ?? []) }).toEqual({
          id,
          other,
          same: true,
        });
    }
  });
});

describe('what goes together in a Claude Code setup', () => {
  const groupOf = (id: string) => split(GLOBAL).items.find((item) => item.id === id)?.group;

  it('lists each skill, agent, server, plugin and setting under its group', () => {
    expect(groupOf('skills/review')).toBe('skills');
    expect(groupOf('agents/tester.md')).toBe('skills');
    expect(groupOf('commands/git')).toBe('skills');
    expect(groupOf('mcp/github')).toBe('tools');
    expect(groupOf('plugins/fmt@tools')).toBe('plugins');
    expect(groupOf('settings/model')).toBe('basics');
    expect(groupOf('settings/diffTool')).toBe('basics');
    expect(groupOf('settings/theme')).toBe('look');
    expect(groupOf('themes/sea.json')).toBe('look');
    expect(groupOf('memory/auto/E--app')).toBe('private');
    expect(groupOf('env/GITHUB_TOKEN')).toBe('private');
  });

  it('a mod in skills/ is under plugins, with its on/off setting', () => {
    const mod = split(GLOBAL).items.find((item) => item.id === 'skills/probe');
    expect(mod).toMatchObject({ group: 'plugins', label: 'probe (mod)' });
    const less = without(GLOBAL, 'skills/probe');
    expect(paths(less).filter((path) => path.startsWith('skills/probe'))).toEqual([]);
    expect(text(less, 'settings.json')).not.toContain('probe@skills-dir');
  });

  it('hooks and the status line go with every script they run', () => {
    const hooks = split(GLOBAL).items.find((item) => item.id === 'hooks');
    expect(hooks?.osSpecific).toBe(true);
    expect(paths(hooks?.files ?? []).sort()).toEqual([
      '.agentnomad/home/.config/ccstatusline/settings.json',
      '.agentnomad/home/bin/notify.sh',
      '.agentnomad/programs.json',
      'hooks/stop.sh',
      'settings.json',
    ]);
  });

  it('removed skills in an older saved copy are no thing to choose, and go when it is joined', () => {
    const from = split([
      collected('skills/.trash/1796-a/brag/SKILL.md', '# brag'),
      collected('skills/mine/SKILL.md', '# mine'),
    ]);
    expect(from.items.map((item) => item.id)).toEqual(['skills/mine']);
    const joined = joinSetups([{ from, take: new Set(['skills/mine']) }]);
    expect(paths(joined)).toEqual(['skills/mine/SKILL.md']);
  });

  it('.claude/AGENTS.md is an instruction file like the others', () => {
    expect(split([collected('.claude/AGENTS.md', '# Team')]).items).toMatchObject([
      { id: 'instructions/.claude/AGENTS.md', group: 'basics' },
    ]);
  });

  it('taking one MCP server out leaves the other and the preferences', () => {
    expect(json(without(GLOBAL, 'mcp/github'), '.agentnomad/claude.json')).toEqual({
      mcpServers: { docs: { url: 'https://docs.example' } },
      diffTool: 'terminal',
    });
  });

  it('taking one plugin out keeps the marketplace another one needs', () => {
    const less = without(GLOBAL, 'plugins/fmt@tools');
    expect(json(less, '.agentnomad/plugins.json')).toMatchObject({
      marketplaces: [{ name: 'tools', add: 'a/tools' }],
      plugins: [{ id: 'lint@tools', scope: 'user', commandSource: false }],
    });
    expect(paths(less)).not.toContain('.agentnomad/plugin-versions.json');
    const settings = json(less, 'settings.json');
    expect(settings).toHaveProperty('extraKnownMarketplaces.tools');
    expect(settings).not.toHaveProperty('pluginConfigs');
    expect(settings).not.toHaveProperty(['enabledPlugins', 'fmt@tools']);
  });

  it('a plugin source by its other name goes with its plugin as well', () => {
    const source = { tools: { source: { source: 'github', repo: 'a/tools' } } };
    const files = [
      collectedJson('settings.json', {
        enabledPlugins: { 'fmt@tools': true },
        additionalMarketplaces: source,
      }),
    ];
    expect(split(files).items.map((item) => item.id)).toEqual(['plugins/fmt@tools']);
  });

  it('taking both plugins out takes their marketplace too', () => {
    const less = without(GLOBAL, 'plugins/fmt@tools', 'plugins/lint@tools');
    expect(text(less, '.agentnomad/plugins.json')).not.toContain('a/tools');
    expect(json(less, 'settings.json')).not.toHaveProperty('extraKnownMarketplaces.tools');
  });

  it('one saved value can go while the other stays, and a label never shows the value', () => {
    expect(json(without(GLOBAL, 'env/GITHUB_TOKEN'), '.agentnomad/env.json')).toEqual({
      variables: { OTHER: 'x' },
    });
    expect(
      split(GLOBAL)
        .items.map((item) => item.label)
        .join(),
    ).not.toContain('secret');
  });

  it("a project's server goes with its approval, and personal settings stay apart", () => {
    const less = without(PROJECT, 'mcp/db', 'settings.local/model');
    expect(json(less, '.agentnomad/claude-json-project.json')).toEqual({
      mcpServers: { mine: { command: 'mine' } },
      disabledMcpjsonServers: ['web'],
    });
    expect(json(less, '.mcp.json')).toEqual({ mcpServers: { web: { command: 'web' } } });
    expect(json(less, '.claude/settings.json')).toMatchObject({ model: 'opus' });
    expect(paths(less)).not.toContain('.claude/settings.local.json');
  });

  it.each(['{ not json', '[]', '{}', '{"mcpServers":{"a":{}},"n":12345678901234567890}'])(
    'a settings file that cannot be split (%s) stays whole',
    (raw) => {
      const files = [collected('settings.json', raw), collected('.mcp.json', raw)];
      const from = split(files);
      const joined = joinSetups([{ from, take: new Set(from.items.map((item) => item.id)) }]);
      expect(joined).toHaveLength(files.length);
      expect(joined).toEqual(expect.arrayContaining(files));
    },
  );
});

describe('what never travels alone', () => {
  it('env with the script CLAUDE_ENV_FILE names', () => {
    const files = [
      collectedJson('settings.json', { env: { CLAUDE_ENV_FILE: '~/.claude/env.sh' } }),
      collected('env.sh', 'export A=1'),
    ];
    const env = split(files).items.find((item) => item.id === 'settings/env');
    expect(paths(env?.files ?? []).sort()).toEqual(['env.sh', 'settings.json']);
  });

  it('a server of your own with that it is turned off', () => {
    const files = [
      collectedJson('.agentnomad/claude-json-project.json', {
        mcpServers: { db: { command: 'x' } },
        disabledMcpServers: ['db', 'other'],
      }),
    ];
    const db = split(files).items.find((item) => item.id === 'mcp-local/db');
    expect(text(db?.files ?? [], '.agentnomad/claude-json-project.json')).toContain(
      'disabledMcpServers',
    );
    const less = without(files, 'mcp-local/db');
    expect(text(less, '.agentnomad/claude-json-project.json')).not.toContain('"db"');
  });
});
