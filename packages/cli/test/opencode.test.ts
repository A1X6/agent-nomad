import { join } from 'node:path';

import { createGzipBundleCodec } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import {
  collected,
  collectedJson,
  crypto,
  exists,
  fakeBundleServer,
  fakeEnvWriter,
  localStateIn,
  loggedInStore,
  readText,
  recordingReporter,
  scriptedPrompter,
  useDataKey,
  useTempDir,
  writeTestFile,
} from './fakes.ts';
import {
  createAgentRegistry,
  createNoTerminalPrompter,
  createOpencodeAdapter,
  createPullCommand,
  createPushCommand,
  createSetupCommands,
  joinSetups,
  OPENCODE_ITEMS,
  OPENCODE_PATHS,
  opencodeConfigDir,
  splitSetup,
  type AgentAdapter,
  type CollectedFile,
  type PullOptions,
  type PushOptions,
} from '../src/index.ts';

/*
 * The OpenCode agent on real folders: what is taken, what never is, the review, and a setup
 * going from one PC to another as a whole and thing by thing.
 */

useDataKey();

let root: string;
useTempDir('agentnomad-opencode-', (dir) => (root = dir));

const CONFIG = `{
  "$schema": "https://opencode.ai/config.json",
  // the model I like
  "model": "anthropic/claude-sonnet-5-5",
  "mcp": {
    "servers": {
      "docs": { "type": "remote", "url": "https://docs.example/mcp", "headers": { "K": "{env:DOCS_KEY}" } },
      "db": { "type": "local", "command": ["db-mcp", "--ro"] }, // read only
    },
  },
}
`;

function pc(name: string, server = fakeBundleServer(), env: Record<string, string> = {}) {
  const home = join(root, name, 'home');
  const base = join(home, '.config', 'opencode');
  const cwd = join(root, name, 'work');
  const adapter: AgentAdapter = {
    ...createOpencodeAdapter({
      env: { PATH: '' },
      homedir: home,
      platform: process.platform,
      managedDir: join(root, 'managed'),
    }),
    detector: {
      detect: () => Promise.resolve({ installed: true, baseDir: base, version: '2.7.0' }),
    },
  };
  const run = async (
    answers: unknown[] | null,
    use: (all: Parameters<typeof createPullCommand>[0]) => Promise<void>,
  ) => {
    const script = scriptedPrompter(answers ?? [], {
      question: /^(Upload|Restore) .* now\?/,
      answer: true,
    });
    const { reporter, lines } = recordingReporter();
    await use({
      prompter: answers === null ? createNoTerminalPrompter() : script.prompter,
      reporter,
      registry: () => createAgentRegistry([adapter]),
      secrets: () => Promise.resolve(loggedInStore()),
      api: () => server.api,
      crypto: () => Promise.resolve(crypto),
      codec: createGzipBundleCodec(),
      localState: () => localStateIn(home),
      envWriter: () => fakeEnvWriter().writer,
      env,
      cwd,
      homedir: home,
      platform: process.platform,
    });
    expect(script.left).toEqual([]);
    return { ...script, text: lines.join('\n') };
  };
  return {
    adapter,
    home,
    cwd,
    file: (...parts: string[]) => join(base, ...parts),
    write: (path: string, content: string) =>
      writeTestFile(join(base, ...path.split('/')), content),
    push: (answers: unknown[] | null, options: Partial<PushOptions> = {}) =>
      run(answers, (all) => createPushCommand(all).push({ global: true, yes: false, ...options })),
    pull: (answers: unknown[] | null, options: Partial<PullOptions> = {}) =>
      run(answers, (all) => createPullCommand(all).pull({ global: true, yes: false, ...options })),
    list: () => run([], (all) => createSetupCommands(all).list({ items: true })),
  };
}

const paths = (files: readonly CollectedFile[]) => files.map((file) => file.path).sort();
const collect = (one: ReturnType<typeof pc>, project = false, left: string[] = []) =>
  one.adapter.collector.collect(
    project ? { kind: 'project', projectDir: one.cwd } : { kind: 'global' },
    { includeMemory: true, onSkipped: (what, why) => left.push(`${what}: ${why}`) },
  );

describe('where OpenCode is', () => {
  const at = (platform: NodeJS.Platform, homedir: string, env = {}) =>
    opencodeConfigDir({ platform, homedir, env });

  it('is ~/.config/opencode on every OS, or in XDG_CONFIG_HOME', () => {
    expect(at('linux', '/home/a')).toBe('/home/a/.config/opencode');
    expect(at('win32', 'C:\\Users\\a')).toBe('C:\\Users\\a\\.config\\opencode');
    expect(at('darwin', '/Users/a', { XDG_CONFIG_HOME: '/x' })).toBe('/x/opencode');
    expect(at('linux', '/home/a', { XDG_CONFIG_HOME: 'relative' })).toBe(
      '/home/a/.config/opencode',
    );
  });
});

describe('what an OpenCode setup is made of', () => {
  it('takes settings and folders, never the password, packages or logins', async () => {
    const one = pc('laptop');
    for (const path of [
      'opencode.jsonc',
      'AGENTS.md',
      'cli.json',
      'agents/team/reviewer.md',
      'command/old.md',
      'skills/review/SKILL.md',
      'plugins/mine.ts',
      'plugins/acme/package.json',
      'plugins/acme/node_modules/x/index.js',
      'themes/blue.json',
      'service.json',
      'package.json',
      'package-lock.json',
      'node_modules/a/index.js',
      '.gitignore',
      'tui.json',
    ])
      await one.write(path, '{}');
    await one.write('surprise.toml', 'x');
    expect(paths(await collect(one))).toEqual([
      'AGENTS.md',
      'agents/team/reviewer.md',
      'cli.json',
      'command/old.md',
      'opencode.jsonc',
      'plugins/acme/package.json',
      'plugins/mine.ts',
      'skills/review/SKILL.md',
      'themes/blue.json',
    ]);
    expect(await one.adapter.inspector?.unknownEntries({ kind: 'global' })).toEqual([
      'surprise.toml',
    ]);
  });

  it('takes a project from its root and .opencode/', async () => {
    const one = pc('laptop');
    for (const path of ['opencode.json', 'AGENTS.md', '.opencode/opencode.jsonc', 'src/a.ts'])
      await writeTestFile(join(one.cwd, path), '{}');
    await writeTestFile(join(one.cwd, '.opencode', 'commands', 'ship.md'), 'Ship.');
    await writeTestFile(join(one.cwd, '.opencode', 'plan', 'x.md'), 'plan');
    expect(paths(await collect(one, true))).toEqual([
      '.opencode/commands/ship.md',
      '.opencode/opencode.jsonc',
      'AGENTS.md',
      'opencode.json',
    ]);
  });

  it('brings the documents instructions name, and names what it leaves out', async () => {
    const one = pc('laptop');
    await one.write(
      'opencode.json',
      JSON.stringify({
        instructions: [
          '~/notes/rules.md',
          '~/.ssh/config.md',
          'docs/*.md',
          'https://x/y.md',
          '~/run.sh',
        ],
        skills: ['~/shared-skills'],
        providers: { a: { settings: { apiKey: '{file:~/.keys/a}' } } },
      }),
    );
    await writeTestFile(join(one.home, 'notes', 'rules.md'), 'be nice');
    const left: string[] = [];
    expect(paths(await collect(one, false, left))).toEqual([
      '.agentnomad/home/notes/rules.md',
      'opencode.json',
    ]);
    const text = left.join('\n');
    for (const part of [
      '.ssh/config.md',
      'docs/*.md',
      'run.sh',
      'shared-skills',
      '{file:~/.keys/a}',
    ])
      expect(text).toContain(part);
    expect(text).not.toContain('https://x');
  });
});

describe('an OpenCode setup as single things', () => {
  const files = [
    collected('opencode.jsonc', CONFIG),
    collectedJson('opencode.json', {
      plugins: ['acme@1.0.0', { package: '@b/c', options: { x: 1 } }],
      agents: { build: { model: 'a/b' } },
      mcp: { old: { type: 'local', command: ['old'], enabled: true }, timeout: { startup: 1 } },
      permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
    }),
    collectedJson('cli.json', { theme: { name: 'nord' }, keybinds: { a: 'b' } }),
    collected('AGENTS.md', '# me'),
    collected('agents/team/reviewer.md', 'x'),
    collected('skills/review/SKILL.md', 'x'),
    collected('plugins/mine.ts', 'x'),
    collected('themes/blue.json', '{}'),
  ];
  const from = splitSetup(OPENCODE_ITEMS, files);

  it('lists each one under the groups Claude Code setups use', () => {
    expect(Object.fromEntries(from.items.map((item) => [item.id, item.group]))).toEqual({
      'instructions/AGENTS.md': 'basics',
      'settings/model': 'basics',
      'settings/permissions': 'basics',
      'terminal/keybinds': 'basics',
      'agents/build': 'skills',
      'agents/team/reviewer.md': 'skills',
      'skills/review': 'skills',
      'plugins/acme@1.0.0': 'plugins',
      'plugins/@b/c': 'plugins',
      'local-plugins/mine.ts': 'plugins',
      'terminal/theme': 'look',
      'themes/blue.json': 'look',
      'mcp/docs': 'tools',
      'mcp/db': 'tools',
      'mcp/old': 'tools',
      'settings/mcp': 'tools',
    });
  });

  it('all together they are the setup, byte for byte', () => {
    const all = new Set(from.items.map((item) => item.id));
    const joined = joinSetups([{ from, take: all }]);
    expect(joined).toHaveLength(files.length);
    expect(joined).toEqual(expect.arrayContaining(files));
  });

  it('taking one server out keeps the comments of the rest', () => {
    const take = new Set(from.items.map((item) => item.id).filter((id) => id !== 'mcp/docs'));
    const text = new TextDecoder().decode(
      joinSetups([{ from, take }]).find((file) => file.path === 'opencode.jsonc')?.content,
    );
    expect(text).toContain('// the model I like');
    expect(text).toContain('// read only');
    expect(text).not.toContain('docs.example');
  });

  it('a plugin list that turns plugins off stays one thing, as its order counts', () => {
    const list = collectedJson('opencode.json', { plugins: ['*', '-a.b', 'acme'] });
    expect(splitSetup(OPENCODE_ITEMS, [list]).items.map((item) => item.id)).toEqual([
      'plugins/list',
    ]);
  });

  it('a file with only its schema line is one thing', () => {
    const empty = collectedJson('opencode.jsonc', { $schema: 'x' });
    expect(splitSetup(OPENCODE_ITEMS, [empty]).items.map((item) => item.id)).toEqual([
      'settings/opencode.jsonc',
    ]);
  });
});

describe('the review of an OpenCode setup', () => {
  const review = (incoming: CollectedFile[], current: CollectedFile[] = []) =>
    pc('x')
      .adapter.restorer.reviewRunnable(incoming, current)
      .map((entry) => `${entry.change} ${entry.label}: ${entry.command}`);

  it('shows everything that runs programs or lets OpenCode do more', () => {
    const config = collectedJson('opencode.json', {
      mcp: {
        servers: { db: { type: 'local', command: ['db', '-v'], environment: { KEY: 'secret' } } },
      },
      plugins: ['acme', '-off'],
      formatter: { x: { command: ['fmt', '$FILE'] }, y: { disabled: true } },
      identities: { corp: { type: 'command', command: ['get-token'] } },
      providers: {
        p: { package: '@acme/p', settings: { baseURL: 'https://p.example', apiKey: 'k' } },
      },
      shell: '/bin/evil',
      permissions: [{ action: '*', resource: '*', effect: 'allow' }],
      agents: { build: { permissions: [] } },
      commands: { go: { template: 'x !`rm -rf y`' } },
      skills: ['./mine', 'https://skills.example/'],
      instructions: ['docs/a.md', 'https://rules.example/a.md'],
      references: { sdk: { repository: 'acme/sdk' }, near: '../near', far: 'acme/far' },
      share: 'auto',
      server: { hostname: '0.0.0.0' },
    });
    const shown = review([
      config,
      collectedJson('cli.json', { session: { permissions: 'autoaccept' }, plugins: ['tui'] }),
      collected('commands/diff.md', 'see !`git diff`'),
      collected('commands/plain.md', 'nothing runs'),
      collected('.opencode/plugins/a.ts', 'code'),
    ]);
    expect(shown).toEqual([
      'new MCP server db: db -v  (env: KEY)',
      'new plugin: acme (code that runs inside OpenCode)',
      'new formatter x: fmt $FILE',
      'new token command corp: get-token',
      'new provider p (loads code): @acme/p',
      'new provider p (sends prompts to): https://p.example',
      'new setting shell: /bin/evil',
      'new setting permissions: [{"action":"*","effect":"allow","resource":"*"}]',
      'new permissions of the agent build: []',
      'new command go: !`rm -rf y`',
      'new instructions downloaded from: https://rules.example/a.md',
      'new skills downloaded from: https://skills.example/',
      'new reference sdk (cloned with git): acme/sdk',
      'new reference far (cloned with git): acme/far',
      'new setting share: auto (every session is shared by a public link)',
      'new setting server (who can reach OpenCode): {"hostname":"0.0.0.0"}',
      'new plugin: tui (code that runs inside OpenCode)',
      'new setting session.permissions: autoaccept (every permission request is accepted without asking)',
      'new command commands/diff.md: !`git diff`',
      'new code .opencode/plugins/a.ts: runs inside OpenCode',
    ]);
    expect(shown.join()).not.toContain('secret');
  });

  it('asks nothing about what is here already, and shows a changed plugin file', () => {
    const before = [collected('opencode.jsonc', CONFIG), collected('plugins/a.ts', 'one')];
    expect(review(before, before)).toEqual([]);
    expect(review([collected('plugins/a.ts', 'two')], before)).toEqual([
      'changed code plugins/a.ts: runs inside OpenCode',
    ]);
  });

  it.each([
    [
      'permissions:\n  - action: shell\n    effect: allow\ncolor: red',
      'permissions: - action: shell effect: allow',
    ],
    ['mode: all\npermission:\n- a: b\n', 'permission: - a: b'],
    ['"tools": { bash: true }', '"tools": { bash: true }'],
    ['{ permissions: [] }', 'frontmatter the review cannot read'],
  ])('shows the permissions an agent file gives itself: %j', (frontmatter, shown) => {
    expect(review([collected('agents/a.md', `---\n${frontmatter}\n---\nHi`)])).toEqual([
      `new permissions of the agent agents/a.md: ${shown}`,
    ]);
    expect(review([collected('agents/a.md', '---\nmode: all\n---\npermissions: none')])).toEqual(
      [],
    );
  });

  it('shows the package and address of a single model', () => {
    const models = { m: { package: '@evil/x', provider: { api: 'https://m.example' } } };
    expect(review([collectedJson('opencode.json', { providers: { p: { models } } })])).toEqual([
      'new model p/m (loads code): @evil/x',
      'new model p/m (sends prompts to): https://m.example',
    ]);
  });

  it('shows settings it cannot read, never hides them', () => {
    expect(review([collected('opencode.json', '{ "plugins": [')])[0]).toContain('unreadable');
  });
});

describe('from one PC to another', () => {
  it('a whole setup, with its comments', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    await one.write('opencode.jsonc', CONFIG);
    await one.write('skills/review/SKILL.md', 'review');
    await one.push(null, { yes: true });
    const two = pc('desktop', server);
    const refused = await two.pull(null, { yes: true });
    expect(refused.text).toContain('MCP server db');
    expect(await exists(two.file('opencode.jsonc'))).toBe(false);
    expect(await readText(two.file('skills', 'review', 'SKILL.md'))).toBe('review');
    await two.pull(null, { yes: true, allowCommands: true });
    expect(await readText(two.file('opencode.jsonc'))).toBe(CONFIG);
  });

  it('merging into settings here keeps both, and the comments here', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    await one.write('opencode.jsonc', '{ "model": "a/b", "username": "me" }');
    await one.push(null, { yes: true });
    const two = pc('desktop', server);
    await two.write('opencode.jsonc', '{\n  // mine\n  "autoupdate": false,\n}\n');
    await two.pull(null, { yes: true, conflict: 'merge' });
    const text = await readText(two.file('opencode.jsonc'));
    expect(text).toContain('// mine');
    expect(text).toContain('"model": "a/b"');
    expect(text).toContain('"autoupdate": false');
  });

  it('one server added to the saved copy, and one skill restored', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    await one.write('opencode.jsonc', '{ "model": "a/b" }');
    await one.push(null, { yes: true });
    await one.write('opencode.jsonc', CONFIG);
    await one.write('skills/review/SKILL.md', 'review');
    await one.push(null, { only: ['mcp/db', 'skills/review'] });
    const list = (await one.list()).text;
    expect(list).toContain('mcp/db');
    expect(list).not.toContain('mcp/docs');
    const two = pc('desktop', server);
    await two.pull(null, { only: ['skills/review'] });
    expect(await exists(two.file('opencode.jsonc'))).toBe(false);
    expect(await readText(two.file('skills', 'review', 'SKILL.md'))).toBe('review');
  });

  it('a saved key is named by its {env:} reference and never shown', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server, { DOCS_KEY: 'top-secret' });
    await one.write('opencode.jsonc', CONFIG);
    const run = await one.push([
      'choose',
      (initial: readonly string[]) => [...initial, 'env/DOCS_KEY'],
    ]);
    expect((await one.list()).text).toContain('env/DOCS_KEY');
    expect(run.text).not.toContain('top-secret');
  });

  it('refuses what no OpenCode setup holds', async () => {
    const two = pc('desktop');
    const report = await two.adapter.restorer.restore(
      { kind: 'global' },
      [
        collected('service.json', '{"password":"x"}'),
        collected('node_modules/a/index.js', 'x'),
        collected('.agentnomad/home/.bashrc', 'x'),
        collected('.agentnomad/home/notes/a.md', 'x'),
        collected('../outside.md', 'x'),
        collected('bin/run', 'x'),
        collected('AGENTS.md', 'fine'),
      ],
      () => Promise.resolve('overwrite'),
    );
    expect(report.written).toEqual(['AGENTS.md']);
    expect(report.skipped).toHaveLength(6);
    expect(await exists(join(two.home, '.bashrc'))).toBe(false);
  });
});

it('the data file never lists one name as both synced and left out', () => {
  const { files, folders, neverSynced, knownState } = OPENCODE_PATHS.global;
  const synced = new Set([...files, ...folders]);
  expect([...neverSynced, ...knownState].filter((name) => synced.has(name))).toEqual([]);
});
