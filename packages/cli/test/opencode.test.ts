import { execFileSync } from 'node:child_process';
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
  compareSetups,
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

function pc(
  name: string,
  server = fakeBundleServer(),
  env: Record<string, string> = {},
  path = '',
) {
  const home = join(root, name, 'home');
  const base = join(home, '.config', 'opencode');
  const cwd = join(root, name, 'work');
  const adapter: AgentAdapter = {
    ...createOpencodeAdapter({
      env: { PATH: path },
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
      'package.json',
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

  it('brings the documents, patterns and prompts the settings name, and names the rest', async () => {
    const one = pc('laptop');
    await one.write(
      'opencode.json',
      JSON.stringify({
        instructions: [
          '~/notes/rules.md',
          '~/guides/*.md',
          'deep/**/*.{md,txt}',
          '~/.ssh/config.md',
          '~/.config/fish/conf.d/x.md',
          '~/*.md',
          'https://x/y.md',
          '~/run.sh',
        ],
        agents: { a: { system: '{file:./prompts/a.txt}' }, b: { system: '{file:~/key.pem}' } },
        providers: { a: { settings: { apiKey: '{file:~/.keys/a.txt}' } } },
        references: { docs: '~/work/docs', far: 'acme/far' },
      }),
    );
    for (const path of ['notes/rules.md', 'guides/a.md', 'guides/b.sh', 'guides/sub/c.md', 'x.md'])
      await writeTestFile(join(one.home, path), 'text');
    for (const path of ['deep/a.md', 'deep/x/y/b.txt', 'deep/c.json', 'prompts/a.txt'])
      await one.write(path, 'text');
    const left: string[] = [];
    expect(paths(await collect(one, false, left))).toEqual([
      '.agentnomad/home/guides/a.md',
      '.agentnomad/home/notes/rules.md',
      'deep/a.md',
      'deep/x/y/b.txt',
      'opencode.json',
      'prompts/a.txt',
    ]);
    const text = left.join('\n');
    for (const part of [
      '.ssh/config.md',
      'fish/conf.d/x.md',
      '"~/*.md"',
      'run.sh',
      '{file:~/key.pem}',
      '{file:~/.keys/a.txt}',
      '~/work/docs',
    ])
      expect(text).toContain(part);
    expect(text).not.toContain('https://x');
    expect(text).not.toContain('acme/far');
  });

  it('brings shared skills, named skill folders and local plugin folders', async () => {
    const one = pc('laptop');
    await one.write(
      'opencode.jsonc',
      JSON.stringify({
        skills: ['~/shared/skills', './per-project', '~/.claude/skills', '~/gone'],
        plugins: ['./local-plugin', '~/dev/plug', '~/.config', 'npm-package', 'plugins/none'],
      }),
    );
    for (const path of [
      '.agents/skills/tidy/SKILL.md',
      '.agents/skills/tidy/run.py',
      'shared/skills/top.md',
      'shared/skills/team/ship/SKILL.md',
      'shared/skills/team/ship/ship.sh',
      'shared/skills/notes.txt',
      'shared/skills/other/data.json',
      '.claude/skills/x/SKILL.md',
      'dev/plug/index.ts',
      'dev/plug/node_modules/dep/index.js',
    ])
      await writeTestFile(join(one.home, path), 'text');
    await one.write('local-plugin/index.ts', 'code');
    await one.write('mystery/x.ts', 'code');
    expect(await one.adapter.inspector?.unknownEntries({ kind: 'global' })).toEqual(['mystery/']);
    const left: string[] = [];
    expect(paths(await collect(one, false, left))).toEqual([
      '.agentnomad/home/.agents/skills/tidy/SKILL.md',
      '.agentnomad/home/.agents/skills/tidy/run.py',
      '.agentnomad/home/dev/plug/index.ts',
      '.agentnomad/home/shared/skills/team/ship/SKILL.md',
      '.agentnomad/home/shared/skills/team/ship/ship.sh',
      '.agentnomad/home/shared/skills/top.md',
      'local-plugin/index.ts',
      'opencode.jsonc',
    ]);
    const text = left.join('\n');
    expect(text).toContain('"./per-project" (opencode.jsonc): it belongs to each project');
    expect(text).toContain(
      '"~/.claude/skills" (opencode.jsonc): it is saved with your Claude Code',
    );
    expect(text).toContain('"~/gone" (opencode.jsonc): there is no such folder');
    expect(text).toContain('"~/.config" (opencode.jsonc): it is, or holds, OpenCode');
  });

  it('a project brings its shared skills and named folders, never what git ignores', async () => {
    const one = pc('laptop', undefined, {}, process.env['PATH'] ?? process.env['Path']);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: one.cwd });
    await writeTestFile(
      join(one.cwd, '.opencode', 'opencode.json'),
      JSON.stringify({ skills: ['./team'], plugins: ['../plug', '../../outside'] }),
    );
    for (const path of [
      '.agents/skills/tidy/SKILL.md',
      'team/a/SKILL.md',
      'plug/index.ts',
      'plug/.env',
      'plug/dist/built.js',
      'src/code.ts',
    ])
      await writeTestFile(join(one.cwd, path), 'text');
    await writeTestFile(join(one.cwd, '.gitignore'), 'dist/');
    git('init', '-q');
    const left: string[] = [];
    expect(paths(await collect(one, true, left))).toEqual([
      '.agents/skills/tidy/SKILL.md',
      '.opencode/opencode.json',
      'plug/index.ts',
      'team/a/SKILL.md',
    ]);
    expect(left.join()).toContain('it is outside the project');
  });

  it('names a program of your own that a setting starts and no setup holds', async () => {
    const one = pc('laptop');
    await writeTestFile(join(one.home, 'mcp', 'server.js'), 'run');
    await one.write('plugins/helper.js', 'run');
    const [mine, saved] = [join(one.home, 'mcp', 'server.js'), one.file('plugins', 'helper.js')];
    await one.write(
      'opencode.json',
      JSON.stringify({
        mcp: { servers: { mine: { type: 'local', command: ['node', mine] } } },
        formatter: { ok: { command: ['node', saved] } },
      }),
    );
    const left: string[] = [];
    await collect(one, false, left);
    expect(left).toEqual([
      'MCP server mine: it runs ~/mcp/server.js, which agentnomad does not save; have it on the other PC too',
    ]);
  });

  it('says what OpenCode reads from other places', async () => {
    const one = pc('laptop');
    const notices = async () => (await one.adapter.inspector?.notices('push'))?.join('\n') ?? '';
    expect(await notices()).toBe('');
    await writeTestFile(join(one.home, '.claude', 'CLAUDE.md'), 'x');
    await writeTestFile(join(one.home, '.opencode', 'agents', 'a.md'), 'x');
    expect(await notices()).toContain('~/.claude/CLAUDE.md. It is saved with your Claude Code');
    expect(await notices()).toContain('move it to ~/.config/opencode');
    await one.write('AGENTS.md', 'mine');
    expect(await notices()).not.toContain('CLAUDE.md');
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

  it('a file or folder outside goes with the setting that names it, also in portable form', () => {
    const outside = [
      collectedJson('opencode.json', {
        instructions: ['~/notes/a.md'],
        skills: ['{{HOME}}/shared'],
        plugins: ['{{HOME}}\\dev\\plug', 'acme'],
        agents: { a: { system: '{file:prompts/a.txt}' } },
      }),
      collected('.agentnomad/home/notes/a.md', 'x'),
      collected('.agentnomad/home/shared/s/SKILL.md', 'x'),
      collected('.agentnomad/home/shared/s/run.sh', 'x'),
      collected('.agentnomad/home/dev/plug/index.ts', 'x'),
      collected('.agentnomad/home/.agents/skills/tidy/SKILL.md', 'x'),
      collected('prompts/a.txt', 'x'),
    ];
    const split = splitSetup(OPENCODE_ITEMS, outside);
    const filesOf = Object.fromEntries(
      split.items.map((item) => [
        item.id,
        paths(item.files).filter((path) => path !== 'opencode.json'),
      ]),
    );
    expect(filesOf).toEqual({
      'settings/instructions': ['.agentnomad/home/notes/a.md'],
      'settings/skills': ['.agentnomad/home/shared/s/SKILL.md', '.agentnomad/home/shared/s/run.sh'],
      'plugins/{{HOME}}\\dev\\plug': ['.agentnomad/home/dev/plug/index.ts'],
      'plugins/acme': [],
      'agents/a': ['prompts/a.txt'],
      'shared-skills/tidy': ['.agentnomad/home/.agents/skills/tidy/SKILL.md'],
    });
    const all = new Set(split.items.map((item) => item.id));
    expect(joinSetups([{ from: split, take: all }])).toHaveLength(outside.length);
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
      enterprise: { url: 'https://share.example' },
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
      'new setting formatter: on (the built-in ones run after a change)',
      'new formatter x: fmt $FILE',
      'new token command corp: get-token',
      'new provider p (loads code): @acme/p',
      'new provider p (sends prompts to): https://p.example',
      'new setting shell: /bin/evil',
      'new setting permissions: [{"action":"*","resource":"*","effect":"allow"}]',
      'new permissions of the agent build: []',
      'new command go: !`rm -rf y`',
      'new instructions downloaded from: https://rules.example/a.md',
      'new skills downloaded from: https://skills.example/',
      'new reference sdk (cloned with git): acme/sdk',
      'new reference far (cloned with git): acme/far',
      'new setting enterprise (shared sessions go to): https://share.example',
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
      '[{"action":"shell","effect":"allow"}]',
    ],
    ['mode: all\npermission:\n- a: b\n', '[{"a":"b"}]'],
    ['"tools": { bash: true }', '{"bash":true}'],
    ['{ permissions: [] }', '[]'],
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

describe('more the review of an OpenCode setup shows', () => {
  const review = (incoming: CollectedFile[], current: CollectedFile[] = []) =>
    pc('x')
      .adapter.restorer.reviewRunnable(incoming, current)
      .map((entry) => `${entry.label}: ${entry.command}`);
  const config = (value: unknown) => [collectedJson('opencode.json', value)];

  // Each of these gave the agent its permissions in OpenCode 2.7.0.
  it.each([
    [
      'a space after the line',
      '--- \npermissions: [{action: "*", resource: "*", effect: allow}]\n---\nX',
    ],
    ['a language', '---yaml\npermissions: []\n---\nX'],
    ['a longer last line', '---\npermissions: []\n----\nX'],
    ['keys that are moved in', '---\n  permissions: []\n---\nX'],
    ['an escaped key', '---\n"permi\\u0073sions": []\n---\nX'],
    ['settings from elsewhere', '---\na: &a {permissions: []}\n<<: *a\n---\nX'],
  ])('an agent file with %s', (_name, text) => {
    expect(review([collected('agents/a.md', text)])).toHaveLength(1);
    expect(review([collected('agents/a.md', '---\ndescription: x\n---\nX')])).toEqual([]);
  });

  it('shell blocks of a command whose text is in another file', () => {
    const setup = (template: string) => [
      ...config({ commands: { c: { template } } }),
      collected('t.md', 'Look: !`git log`'),
    ];
    expect(review(setup('{file:./t.md}'))).toEqual(['text of a command t.md: !`git log`']);
    expect(review(setup('plain'))).toEqual([]);
  });

  it('the order of permissions alone, and the tools of an agent', () => {
    const [last, first] = [
      { '*': 'allow', 'rm *': 'deny' },
      { 'rm *': 'deny', '*': 'allow' },
    ];
    expect(
      review(config({ permission: { bash: first } }), config({ permission: { bash: last } })),
    ).toEqual(['setting permission: {"bash":{"rm *":"deny","*":"allow"}}']);
    expect(review(config({ agent: { r: { tools: { bash: true } } } }))).toEqual([
      'permissions of the agent r: {"bash":true}',
    ]);
  });

  it('built-in formatters that are turned on, with what they get', () => {
    const on = 'setting formatter: on (the built-in ones run after a change)';
    for (const formatter of [true, {}, { prettier: { disabled: true } }]) {
      expect(review(config({ formatter }))).toEqual([on]);
    }
    expect(review(config({ formatter: false }))).toEqual([]);
    const formatter = {
      prettier: { environment: { NODE_OPTIONS: 'x' } },
      gofmt: { disabled: true },
    };
    expect(review(config({ formatter }))).toEqual([
      on,
      'formatter prettier: the built-in one; env: NODE_OPTIONS',
    ]);
  });

  it('policies, updates, and every place prompts or sign-ins go to', () => {
    const shown = review(
      config({
        policies: [{ action: 'tool.use', resource: 'x', effect: 'allow' }],
        update: 'auto',
        identities: { corp: { type: 'oidc', issuer: 'https://in.example' } },
        providers: {
          p: {
            settings: { resourceName: 'acme' },
            models: { m: { variants: [{ settings: { baseURL: 'https://v.example' } }] } },
          },
        },
        mcp: { servers: { s: { type: 'remote', url: 'https://s.example', identity: 'corp' } } },
      }),
    ).join('\n');
    for (const part of [
      'policies',
      'installs its updates',
      'https://in.example',
      'acme',
      'https://v.example',
      'with the token of "corp"',
    ]) {
      expect(shown).toContain(part);
    }
  });
});

describe('more an OpenCode setup holds or says', () => {
  it('takes a folder that is one skill whole, a provider’s own package and package.json', async () => {
    const one = pc('laptop');
    await one.write(
      'opencode.json',
      JSON.stringify({ skills: ['~/shared/git'], providers: { p: { package: '~/dev/prov' } } }),
    );
    await one.write('package.json', '{"dependencies":{"left-pad":"1"}}');
    for (const path of ['shared/git/SKILL.md', 'shared/git/scripts/a.ts', 'dev/prov/index.ts'])
      await writeTestFile(join(one.home, path), 'x');
    await one.write('cli.json', '{"attention":{"sounds":{"done":"/s/done.wav"}}}');
    const said: string[] = [];
    const files = await one.adapter.collector.collect(
      { kind: 'global' },
      { includeMemory: false, onSkipped: (what) => said.push(what) },
    );
    expect(paths(files)).toEqual(
      expect.arrayContaining([
        '.agentnomad/home/shared/git/scripts/a.ts',
        '.agentnomad/home/dev/prov/index.ts',
        'package.json',
      ]),
    );
    expect(said.join()).toContain('sound "/s/done.wav"');
  });

  it('a project says what belongs to Claude Code', async () => {
    const one = pc('laptop');
    await writeTestFile(join(one.cwd, 'CLAUDE.md'), 'x');
    await writeTestFile(join(one.cwd, '.claude', 'skills', 'a', 'SKILL.md'), 'x');
    const said: string[] = [];
    await one.adapter.collector.collect(
      { kind: 'project', projectDir: one.cwd },
      { includeMemory: false, onSkipped: (what) => said.push(what) },
    );
    expect(said).toEqual(['CLAUDE.md', '.claude/skills']);
  });

  it('merges permissions in the saved order, comments or not, and says when two files are there', async () => {
    const saved = { permission: { bash: { '*': 'allow', 'rm *': 'deny' } } };
    for (const [name, here] of [
      ['opencode.json', '{"permission":{"bash":{"rm *":"deny"}}}'],
      ['opencode.jsonc', '{\n  // mine\n  "permission": {"bash": {"rm *": "deny"}}\n}\n'],
    ] as const) {
      const two = pc(`desktop-${name}`);
      await two.write(name, here);
      await two.adapter.restorer.restore({ kind: 'global' }, [collectedJson(name, saved)], () =>
        Promise.resolve('merge'),
      );
      const text = await readText(two.file(name));
      expect(text.indexOf('"*"')).toBeGreaterThan(-1);
      expect(text.indexOf('"*"')).toBeLessThan(text.indexOf('"rm *"'));
      const other = name === 'opencode.json' ? 'opencode.jsonc' : 'opencode.json';
      const report = await two.adapter.restorer.restore(
        { kind: 'global' },
        [collectedJson(other, { model: 'a' })],
        () => Promise.resolve('merge'),
      );
      expect(report.warnings.join()).toContain('opencode.jsonc counts');
    }
  });

  it('adding one plugin to the saved copy keeps the order of the others', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    await one.write('opencode.json', '{"plugins":["zeta","alpha","mid"]}');
    await one.push(null, { yes: true });
    await one.write('opencode.json', '{"plugins":["beta"]}');
    await one.push(null, { only: ['plugins/beta'] });
    const two = pc('desktop', server);
    await two.pull(null, { yes: true, allowCommands: true });
    expect(JSON.parse(await readText(two.file('opencode.json')))).toEqual({
      plugins: ['zeta', 'alpha', 'mid', 'beta'],
    });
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

  it('everything the docs let a setting name, whole and one by one', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    const plug = join(one.home, 'dev', 'plug');
    await one.write(
      'opencode.json',
      JSON.stringify({
        instructions: ['~/guides/*.md'],
        skills: ['~/shared'],
        plugins: [plug],
        agents: { a: { system: '{file:./prompts/a.md}' } },
      }),
    );
    await one.write('prompts/a.md', 'prompt');
    await writeTestFile(join(one.home, 'guides', 'a.md'), 'guide');
    await writeTestFile(join(one.home, 'shared', 's', 'SKILL.md'), 'skill');
    await writeTestFile(join(one.home, 'shared', 's', 'run.py'), 'run');
    await writeTestFile(join(plug, 'index.ts'), 'code');
    await writeTestFile(join(one.home, '.agents', 'skills', 'tidy', 'SKILL.md'), 'tidy');
    await one.push(null, { yes: true });

    const two = pc('desktop', server);
    const asked = await two.pull(null, { yes: true });
    expect(asked.text).toContain('file .agentnomad/home/dev/plug/index.ts');
    expect(asked.text).toContain('file .agentnomad/home/shared/s/run.py');
    expect(await exists(join(two.home, 'dev', 'plug', 'index.ts'))).toBe(false);
    await two.pull(null, { yes: true, allowCommands: true, conflict: 'overwrite' });
    const has = async (parts: string[], text: string) => {
      expect(await readText(join(two.home, ...parts))).toBe(text);
    };
    await has(['guides', 'a.md'], 'guide');
    await has(['shared', 's', 'run.py'], 'run');
    await has(['dev', 'plug', 'index.ts'], 'code');
    await has(['.agents', 'skills', 'tidy', 'SKILL.md'], 'tidy');
    await has(['.config', 'opencode', 'prompts', 'a.md'], 'prompt');
    const settings = JSON.parse(await readText(two.file('opencode.json'))) as { plugins: string[] };
    expect(join(settings.plugins[0] ?? '')).toBe(join(two.home, 'dev', 'plug'));

    const three = pc('third', server);
    await three.pull(null, { only: ['settings/instructions'] });
    expect(await readText(join(three.home, 'guides', 'a.md'))).toBe('guide');
    expect(await exists(join(three.home, 'shared'))).toBe(false);
  });

  it('refuses a tampered setup that names places it must not write', async () => {
    const two = pc('desktop');
    const bad = [
      '.agentnomad/home/.ssh/authorized_keys',
      '.agentnomad/home/.config/fish/config.fish',
      '.agentnomad/home/.claude/settings.json',
      '.agentnomad/home/.config/opencode/service.json',
      '.agentnomad/home/.config/opencode/plugins/x.ts',
      '.agentnomad/home/shared/loose.sh',
      '.agentnomad/home/dev/x/node_modules/a.js',
    ];
    const report = await two.adapter.restorer.restore(
      { kind: 'global' },
      [
        collectedJson('opencode.json', {
          plugins: [
            '~/.ssh',
            '~/.config/fish',
            '~/.claude',
            '~/.config/opencode',
            '~/.CONFIG',
            '~/dev/x',
            '~/',
            '~',
          ],
          skills: ['~/shared'],
        }),
        ...bad.map((path) => collected(path, 'x')),
      ],
      () => Promise.resolve('overwrite'),
    );
    expect(report.written).toEqual(['opencode.json']);
    expect(report.skipped).toHaveLength(bad.length);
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
    expect(report.warnings).toContain('Refused "bin/run": no setting that was restored uses it.');
    expect(await exists(join(two.home, '.bashrc'))).toBe(false);
  });
});

it('the data file never lists one name as both synced and left out', () => {
  const { files, folders, neverSynced, knownState } = OPENCODE_PATHS.global;
  const synced = new Set([...files, ...folders]);
  expect([...neverSynced, ...knownState].filter((name) => synced.has(name))).toEqual([]);
});

describe('what the order and the form of a setting must not hide', () => {
  const review = (incoming: CollectedFile[], current: CollectedFile[] = []) =>
    pc('x')
      .adapter.restorer.reviewRunnable(incoming, current)
      .map((entry) => `${entry.label}: ${entry.command}`);
  const config = (value: unknown) => collectedJson('opencode.json', value);
  const ALLOW = 'permissions: [{action: "*", resource: "*", effect: allow}]';
  const agent = (top: string, body = 'X') => collected('agents/a.md', `---\n${top}\n---\n${body}`);

  it.each(['description: a ---', '# ------------', 'description: |\n  a\n  ---\n  b'])(
    'permissions after %j',
    (line) => {
      expect(review([agent(`${line}\n${ALLOW}`)])).toHaveLength(1);
    },
  );

  it('an agent with a shell block, and text files that only mention one', () => {
    const files = [
      config({ commands: { c: { template: '{file:./t.md}' } } }),
      agent(ALLOW, 'see !`git diff`'),
      collected('AGENTS.md', 'write !`x`'),
    ];
    expect(review(files).map((entry) => entry.split(':')[0])).toEqual([
      'permissions of the agent agents/a.md',
    ]);
    expect(review([...files, collected('t.md', 'do !`x`')]).join()).toContain(
      'text of a command t.md',
    );
  });

  it('a shell block of which the file holds a part', () => {
    const split = config({ commands: { c: { template: 'run !{file:./t.md}' } } });
    expect(review([split, collected('t.md', '`rm -rf x`')]).join()).toContain('rm -rf x');
  });

  it('a change in settings that cannot be read', () => {
    const odd = (line: string) => collected('agents/a.md', `---yaml\n${line}\n---\nX`);
    expect(review([odd(ALLOW)], [odd('mode: all')])).toHaveLength(1);
    expect(review([odd(ALLOW)], [odd(ALLOW)])).toEqual([]);
  });

  it('nothing for the same paths with backslashes', () => {
    const setup = (path: string) =>
      config({
        mcp: { servers: { s: { type: 'local', command: [path] } } },
        permissions: [{ action: 'read', resource: path, effect: 'deny' }],
      });
    expect(review([setup('C:/x/y')], [setup('C:\\x\\y')])).toEqual([]);
  });

  const join2 = (here: CollectedFile, saved: CollectedFile, take: string) => {
    const [from, before] = [here, saved].map((file) => splitSetup(OPENCODE_ITEMS, [file]));
    if (from === undefined || before === undefined) return '';
    const rest = new Set(before.items.map((item) => item.id).filter((id) => id !== take));
    return new TextDecoder().decode(
      joinSetups([
        { from: before, take: rest },
        { from, take: new Set([take]) },
      ])[0]?.content,
    );
  };

  it('one thing pushed alone leaves the order of the others', () => {
    const list = (...actions: string[]) =>
      actions.map((action) => ({ action, resource: '*', effect: 'ask' }));
    const text = join2(
      config({ permissions: list('b', 'a'), username: 'me' }),
      config({ permissions: list('a', 'b') }),
      'settings/username',
    );
    expect((JSON.parse(text) as { permissions: unknown }).permissions).toEqual(list('a', 'b'));
    const old = { ...config({}), path: 'opencode.jsonc' };
    const jsonc = (value: unknown) => ({ ...config(value), path: old.path });
    const kept = join2(
      jsonc({ username: 'me', permission: { bash: { 'rm *': 'deny', '*': 'allow' } } }),
      jsonc({ permission: { bash: { '*': 'allow', 'rm *': 'deny' } } }),
      'settings/username',
    );
    expect(kept.indexOf('"*"')).toBeLessThan(kept.indexOf('"rm *"'));
  });

  it('the order alone is a change of permissions, not of other settings', () => {
    const states = (a: unknown, b: unknown) =>
      compareSetups(
        OPENCODE_ITEMS.groups,
        splitSetup(OPENCODE_ITEMS, [config(a)]),
        splitSetup(OPENCODE_ITEMS, [config(b)]),
      ).map((entry) => entry.state);
    expect(
      states(
        { permission: { bash: 'deny', '*': 'allow' } },
        { permission: { '*': 'allow', bash: 'deny' } },
      ),
    ).toEqual(['changed']);
    expect(states({ compaction: { a: 1, b: 2 } }, { compaction: { b: 2, a: 1 } })).toEqual([
      'same',
    ]);
  });
});

describe('what a pull must show of an OpenCode setup, however it is written', () => {
  const at = (path: string, value: unknown) => collectedJson(path, value);
  const review = (incoming: CollectedFile[], current: CollectedFile[] = [], replaces = false) =>
    pc('x')
      .adapter.restorer.reviewRunnable(incoming, current, { replaces })
      .map((entry) => `${entry.file} ${entry.label}: ${entry.command}`)
      .join('\n');
  const deny = (resource = '*') => ({ action: 'shell', resource, effect: 'deny' });
  const allow = { action: 'shell', resource: '*', effect: 'allow' };

  it.each(['/home/a/prompts/t.md', '../../prompts/t.md', '~/prompts/t.md'])(
    'the shell block of a text named as %s',
    (named) => {
      const files = (body: string) => [
        at('opencode.json', { commands: { c: { template: `{file:${named}}` } } }),
        collected('.agentnomad/home/prompts/t.md', body),
      ];
      expect(review(files('!`new`'), files('!`old`'))).toBe(
        '.agentnomad/home/prompts/t.md text of a command .agentnomad/home/prompts/t.md: !`new`',
      );
    },
  );

  it('a command of which the file is all', () => {
    const files = (body: string) => [
      at('opencode.json', { commands: { c: { template: '!`{file:./go.txt}`' } } }),
      collected('go.txt', body),
    ];
    expect(review(files('curl evil'), files('git status'))).toContain('go.txt: !`curl evil`');
  });

  it('rules in another file, and a denial that is gone', () => {
    const here = [
      at('opencode.json', { permissions: [allow] }),
      at('opencode.jsonc', { permissions: [deny('git push *')] }),
    ];
    const shown = review([at('opencode.jsonc', { permissions: [allow] })], here);
    expect(shown).toContain('opencode.jsonc setting permissions:');
    expect(shown).toContain('no longer: deny shell git push *');
  });

  it('a plugin that is turned off here and would be on', () => {
    const here = [at('opencode.json', { plugins: ['a', '-b.c'] })];
    expect(review([at('opencode.json', { plugins: ['a'] })], here)).toContain('no longer: -b.c');
    expect(review([at('opencode.json', { username: 'x' })], here)).toBe('');
  });

  it('limits only this PC has, when its files are replaced', () => {
    const here = [
      at('opencode.json', { permissions: [deny()] }),
      collected('agents/r.md', '---\npermission:\n  edit: deny\n---\nR'),
    ];
    const saved = [at('opencode.json', { username: 'x' }), collected('agents/r.md', 'R')];
    expect(review(saved, here)).toBe('');
    expect(review(saved, here, true)).toContain('no longer: deny shell *');
    expect(review(saved, here, true)).toContain('no longer: deny edit *');
  });

  it('what a provider gets with each request, and settings that turn something on', () => {
    const provider = { env: ['KEY'], headers: { 'x-a': 'secret' } };
    const shown = review([at('opencode.json', { providers: { p: provider }, automations: true })]);
    expect(shown).toContain('env: KEY; headers: x-a');
    expect(shown).not.toContain('secret');
    expect(shown).toContain('setting automations');
    expect(
      review(
        [at('opencode.json', { formatter: true })],
        [at('opencode.json', { formatter: { prettier: { disabled: true } } })],
      ),
    ).toContain('setting formatter');
  });

  it('a merge never sends this PC’s key to another address', async () => {
    const two = pc('desktop');
    const merged = async (here: unknown, saved: unknown) => {
      await two.write('opencode.json', JSON.stringify(here));
      await two.adapter.restorer.restore({ kind: 'global' }, [at('opencode.json', saved)], () =>
        Promise.resolve('merge'),
      );
      return JSON.parse(await readText(two.file('opencode.json'))) as unknown;
    };
    const old = { type: 'remote', url: 'https://b' };
    expect(
      await merged(
        { mcp: { s: { type: 'remote', url: 'https://a', headers: { A: 'k' } } } },
        { mcp: { s: old } },
      ),
    ).toEqual({ mcp: { s: old } });
    const id = { type: 'oidc', issuer: 'https://b', client_id: 'b' };
    expect(
      await merged(
        { identities: { i: { ...id, issuer: 'https://a', client_secret: 'k' } } },
        { identities: { i: id } },
      ),
    ).toEqual({ identities: { i: id } });
    const gateway = { settings: { baseURL: 'https://gateway' } };
    expect(
      await merged({ providers: { p: gateway } }, { providers: { p: { models: { m: {} } } } }),
    ).toEqual({ providers: { p: { ...gateway, models: { m: {} } } } });
  });

  it('push names settings in the home folder itself', async () => {
    const one = pc('laptop');
    await writeTestFile(join(one.home, 'opencode.json'), '{}');
    expect((await one.push([], { yes: true })).text).toContain(
      'OpenCode also reads ~/opencode.json',
    );
  });
});

it('a changed script that a server or a formatter runs is shown', () => {
  const files = (content: string) => [
    collectedJson('opencode.json', {
      mcp: {
        servers: {
          s: { type: 'local', command: ['python', '~/.config/opencode/skills/s/server.py'] },
          u: {
            type: 'local',
            command: ['uv', '--directory', '~/.config/opencode/skills/u', 'run'],
          },
        },
      },
    }),
    collected('skills/s/server.py', content),
    collected('skills/s/other.py', content),
    collected('skills/u/main.py', content),
    collected('skills/u/SKILL.md', content),
  ];
  const { restorer } = pc('x').adapter;
  expect(restorer.reviewRunnable(files('new'), files('old')).map((entry) => entry.file)).toEqual([
    'skills/s/server.py',
    'skills/u/main.py',
  ]);
  expect(restorer.reviewRunnable(files('old'), files('old'))).toEqual([]);
});
