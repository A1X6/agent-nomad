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
  CODEX_ITEMS,
  CODEX_PATHS,
  codexHome,
  createAgentRegistry,
  createCodexAdapter,
  createNoTerminalPrompter,
  createPullCommand,
  createPushCommand,
  createSetupCommands,
  joinSetups,
  splitLocal,
  splitSetup,
  variablesIn,
  type AgentAdapter,
  type CollectedFile,
  type PullOptions,
  type PushOptions,
} from '../src/index.ts';

/*
 * The Codex agent on real folders: what is taken, what never is, the settings that belong to one
 * PC, the review, and a setup going from one PC to another. Codex itself is never started.
 */

useDataKey();

let root: string;
useTempDir('agentnomad-codex-', (dir) => (root = dir));

const CONFIG = `# my settings
model = "gpt-6.2-sol" # the one I like

# the docs server
[mcp_servers.docs]
url = "https://docs.example/mcp"
bearer_token_env_var = "DOCS_KEY"

[mcp_servers.db]
command = "db-mcp"
args = ["--ro"] # read only

[tui]
theme = "nord"
`;

const LOCAL = `
[projects.'C:\\work']
trust_level = "trusted"

[notice]
hide_full_access_warning = true
`;

function pc(name: string, server = fakeBundleServer()) {
  const home = join(root, name, 'home');
  const base = join(home, '.codex');
  const cwd = join(root, name, 'work');
  const values = fakeEnvWriter();
  const adapter: AgentAdapter = {
    // An empty PATH: the real Codex of this PC is never found.
    ...createCodexAdapter({
      env: { PATH: '' },
      homedir: home,
      platform: process.platform,
      managedDir: join(root, 'managed'),
    }),
    detector: {
      detect: () => Promise.resolve({ installed: true, baseDir: base, version: '0.180.0' }),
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
      envWriter: () => values.writer,
      env: {},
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
const textIn = (files: readonly CollectedFile[], path: string) =>
  new TextDecoder().decode(files.find((file) => file.path === path)?.content);
const collect = (
  one: ReturnType<typeof pc>,
  { project = false, memory = true, left = [] as string[] } = {},
) =>
  one.adapter.collector.collect(
    project ? { kind: 'project', projectDir: one.cwd } : { kind: 'global' },
    { includeMemory: memory, onSkipped: (what, why) => left.push(`${what}: ${why}`) },
  );

it('Codex is in CODEX_HOME, else in ~/.codex, on every OS', () => {
  const at = (platform: NodeJS.Platform, homedir: string, env = {}) =>
    codexHome({ platform, homedir, env });
  expect(at('linux', '/home/a')).toBe('/home/a/.codex');
  expect(at('win32', 'C:\\Users\\a')).toBe('C:\\Users\\a\\.codex');
  expect(at('darwin', '/Users/a', { CODEX_HOME: '/x' })).toBe('/x');
  expect(at('linux', '/home/a', { CODEX_HOME: 'relative' })).toBe('/home/a/.codex');
});

describe('what a Codex setup is made of', () => {
  it('takes settings and folders, never logins, keys, chats, state or its own skills', async () => {
    const one = pc('laptop');
    for (const path of [
      'AGENTS.md',
      'AGENTS.override.md',
      'agents/team/reviewer.toml',
      'hooks/check.py',
      'memories/memory_summary.md',
      'memories_v2/a.md',
      'pets/cat/pet.json',
      'prompts/old.md',
      'rules/default.rules',
      'skills/review/SKILL.md',
      'themes/mine.tmTheme',
      // Never:
      '.credentials.json',
      '.env',
      'auth.json',
      'cache/x.json',
      'environments.toml',
      'goals_1.sqlite',
      'goals_1.sqlite-wal',
      'history.jsonl',
      'managed_config.toml',
      'plugins/cache/a/b/x.js',
      'secrets/local.age',
      'session_index.jsonl',
      'sessions/2026/12/30/x.jsonl',
      'skills/.system/creator/SKILL.md',
    ])
      await one.write(path, 'x');
    await one.write('config.toml', CONFIG);
    await one.write('review.config.toml', 'model = "a"\n');
    await one.write('hooks.json', '{}');
    await one.write('surprise.toml', 'x');
    const taken = [
      'AGENTS.md',
      'AGENTS.override.md',
      'agents/team/reviewer.toml',
      'config.toml',
      'hooks.json',
      'hooks/check.py',
      'pets/cat/pet.json',
      'prompts/old.md',
      'review.config.toml',
      'rules/default.rules',
      'skills/review/SKILL.md',
      'themes/mine.tmTheme',
    ];
    expect(paths(await collect(one, { memory: false }))).toEqual(taken);
    expect(paths(await collect(one))).toEqual(
      [...taken, 'memories/memory_summary.md', 'memories_v2/a.md'].sort(),
    );
    expect(await one.adapter.inspector?.unknownEntries({ kind: 'global' })).toEqual([
      'surprise.toml',
    ]);
    expect((await one.adapter.inspector?.notices('push'))?.join()).toContain('environments.toml');
  });

  it('takes a project from its root, .codex/ and .agents/', async () => {
    const one = pc('laptop');
    for (const path of [
      '.agents/plugins/marketplace.json',
      '.agents/skills/tidy/SKILL.md',
      '.codex/agents/a.toml',
      '.codex/config.toml',
      '.codex/environments/environment.toml',
      '.codex/hooks.json',
      '.codex/rules/a.rules',
      'AGENTS.md',
      'AGENTS.override.md',
    ])
      await writeTestFile(join(one.cwd, path), path.endsWith('.json') ? '{}' : 'a = 1');
    const taken = paths(await collect(one, { project: true }));
    await writeTestFile(join(one.cwd, '.codex', '.env'), 'KEY=x');
    await writeTestFile(join(one.cwd, 'src', 'a.ts'), 'x');
    await writeTestFile(join(one.cwd, '.codex', 'new.txt'), 'x');
    expect(taken).toHaveLength(9);
    expect(paths(await collect(one, { project: true }))).toEqual(taken);
    expect(
      await one.adapter.inspector?.unknownEntries({ kind: 'project', projectDir: one.cwd }),
    ).toEqual(['.codex/new.txt']);
  });

  it('leaves out of config.toml what belongs to this PC, and keeps the comments', async () => {
    const one = pc('laptop');
    const app = `
[mcp_servers.node_repl]
command = "C:/app/node_repl.exe"
[mcp_servers.node_repl.env]
NODE_REPL_NODE_PATH = "x"

[plugins."browser@openai-bundled"]
enabled = true
[plugins."pdf@openai-primary-runtime"]
enabled = false

[marketplaces.openai-bundled]
source_type = "local"
source = "C:/app"
[marketplaces.mine]
source_type = "local"
source = "C:/dev/plugins"
[marketplaces.acme]
source_type = "git"
source = "acme/plugins"
last_updated = "2026-12-30T00:00:00Z"
`;
    await one.write('config.toml', CONFIG + LOCAL + app);
    const left: string[] = [];
    const text = textIn(await collect(one, { left }), 'config.toml');
    expect(text.startsWith(CONFIG)).toBe(true);
    for (const gone of [
      'projects',
      'notice',
      'node_repl',
      'browser@',
      'C:/app',
      'C:/dev',
      'last_updated',
    ])
      expect(text).not.toContain(gone);
    expect(text).toContain('acme/plugins');
    // Turning one off is the user's own choice.
    expect(text).toContain('pdf@openai-primary-runtime');
    expect(left).toHaveLength(1);
    expect(left.join()).toContain('plugin source mine: it is a folder on this PC');
  });

  it('one with nothing but this PC’s own settings is not saved, nor one Codex cannot read', async () => {
    const one = pc('laptop');
    await one.write('config.toml', LOCAL);
    expect(paths(await collect(one))).toEqual([]);
    await one.write('config.toml', 'model = [');
    const left: string[] = [];
    expect(paths(await collect(one, { left }))).toEqual([]);
    expect(left.join()).toContain('config.toml: it cannot be read as TOML');
  });

  it('brings files the settings name, scripts they run and own plugins, and names the rest', async () => {
    const one = pc('laptop');
    const base = one.file().replaceAll('\\', '/');
    const home = one.home.replaceAll('\\', '/');
    await one.write(
      'config.toml',
      `model_instructions_file = "~/texts/base.md"
experimental_compact_prompt_file = "~/.ssh/x.md"
model_catalog_json = "catalog.json"
notify = ["node", "${base}/notify.mjs"]
[agents.lead]
config_file = "./roles/lead.toml"
[mcp_servers.mine]
command = "node"
args = ["${home}/mcp/server.js"]
`,
    );
    await one.write(
      'hooks.json',
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'node "$CODEX_HOME/tools/s p.mjs"' }] }],
        },
      }),
    );
    for (const path of ['catalog.json', 'notify.mjs', 'roles/lead.toml', 'tools/s p.mjs'])
      await one.write(path, '{}');
    await one.write('plugins/mine/.codex-plugin/plugin.json', '{}');
    await one.write('plugins/mine/.env', 'KEY=x');
    for (const path of ['texts/base.md', 'mcp/server.js', 'dev/other/index.js'])
      await writeTestFile(join(one.home, path), 'text');
    await writeTestFile(
      join(one.home, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify({
        plugins: [
          { name: 'mine', source: { source: 'local', path: './.codex/plugins/mine' } },
          { name: 'other', source: './dev/other' },
          { name: 'bad', source: { source: 'local', path: './.codex/plugins/cache' } },
          { name: 'far', source: { source: 'url', url: 'https://x' } },
        ],
      }),
    );
    const left: string[] = [];
    expect(paths(await collect(one, { left }))).toEqual([
      '.agentnomad/home/.agents/plugins/marketplace.json',
      '.agentnomad/home/dev/other/index.js',
      '.agentnomad/home/texts/base.md',
      'catalog.json',
      'config.toml',
      'hooks.json',
      'notify.mjs',
      'plugins/mine/.codex-plugin/plugin.json',
      'roles/lead.toml',
      'tools/s p.mjs',
    ]);
    const text = left.join('\n');
    expect(text).toContain('.ssh/x.md" (config.toml): it is in a folder for keys and logins');
    expect(text).toContain('mcp_servers mine: it runs ~/mcp/server.js');
    expect(text).toContain('plugin folder bad: it is in a folder agentnomad never syncs');
  });
});

it('settings split into what is saved and what is this PC’s, and nothing is lost', () => {
  const config = {
    model: 'a',
    hooks: { Stop: [], state: { x: { trusted_hash: 'h' } } },
    tui: { model_availability_nux: { a: 1 } },
    empty: {},
  };
  // The desktop app's own program and variable, beside the user's.
  const app = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.1\app\x.exe`;
  const set = { NODE_REPL_X: '1', MINE: '2' };
  expect(splitLocal({ notify: [app, 'turn-ended'], shell_environment_policy: { set } })).toEqual({
    shared: { shell_environment_policy: { set: { MINE: '2' } } },
    local: {
      notify: [app, 'turn-ended'],
      shell_environment_policy: { set: { NODE_REPL_X: '1' } },
    },
  });
  expect(splitLocal({ notify: ['node', '~/n.mjs'] }).local).toEqual({});
  expect(splitLocal(config)).toEqual({
    shared: { model: 'a', hooks: { Stop: [] }, empty: {} },
    local: {
      hooks: { state: { x: { trusted_hash: 'h' } } },
      tui: { model_availability_nux: { a: 1 } },
    },
  });
});

it('finds the variables the settings name, in each way Codex takes one', () => {
  expect(
    variablesIn({
      mcp_servers: {
        a: { bearer_token_env_var: 'A', env_http_headers: { 'X-K': 'B' }, env: { C: 'plain' } },
        b: { env_vars: ['D', { name: 'E' }, { name: 'F', source: 'remote' }], args: ['${G}'] },
        c: { http_headers_helper_env_vars: ['H'] },
      },
      model_providers: { p: { env_key: 'I', env_http_headers: { Z: 'A' } } },
    }).sort(),
  ).toEqual(['A', 'B', 'D', 'E', 'H', 'I']);
});

describe('a Codex setup as single things', () => {
  const files = [
    collected(
      'config.toml',
      `${CONFIG}
[tui.keymap.global]
open = "ctrl-t"

[agents]
enabled = true
[agents.lead]
description = "x"

[hooks]
Stop = [{ hooks = [{ type = "command", command = "a" }] }]

[marketplaces.acme]
source = "acme/plugins"
[plugins."fmt@acme"]
enabled = true
`,
    ),
    collected('review.config.toml', 'model = "b"\n'),
    collected('AGENTS.md', '# me'),
    collectedJson('hooks.json', { hooks: {} }),
    collected('hooks/check.py', 'x'),
    collected('agents/team/reviewer.toml', 'x'),
    collected('skills/review/SKILL.md', 'x'),
    collected('.agentnomad/home/.agents/skills/tidy/SKILL.md', 'x'),
    collected('.agentnomad/home/.agents/plugins/marketplace.json', '{}'),
    collected('plugins/mine/x.js', 'x'),
    collected('rules/default.rules', 'x'),
    collected('themes/blue.tmTheme', 'x'),
    collected('memories/memory_summary.md', 'x'),
    collected('notify.mjs', 'x'),
  ];
  const from = splitSetup(CODEX_ITEMS, files);

  it('lists each one under the groups the other agents use', () => {
    expect(Object.fromEntries(from.items.map((item) => [item.id, item.group]))).toEqual({
      'instructions/AGENTS.md': 'basics',
      'settings/model': 'basics',
      'settings/agents': 'basics',
      'terminal/keymap': 'basics',
      'profiles/review': 'basics',
      'rules/default': 'basics',
      'files/notify.mjs': 'basics',
      hooks: 'basics',
      'agents/lead': 'skills',
      'agents/team/reviewer': 'skills',
      'skills/review': 'skills',
      'shared-skills/tidy': 'skills',
      'plugins/fmt@acme': 'plugins',
      'plugin-sources/acme': 'plugins',
      'own-plugins': 'plugins',
      'terminal/theme': 'look',
      'themes/blue': 'look',
      'mcp/docs': 'tools',
      'mcp/db': 'tools',
      'memory/codex': 'private',
    });
    // A plugin alone brings its source, which it cannot be installed without.
    const plugin = from.items.find((item) => item.id === 'plugins/fmt@acme');
    expect(textIn(plugin?.files ?? [], 'config.toml')).toContain('acme/plugins');
  });

  it('all together they are the setup, byte for byte', () => {
    const joined = joinSetups([{ from, take: new Set(from.items.map((item) => item.id)) }]);
    expect(joined).toHaveLength(files.length);
    expect(joined).toEqual(expect.arrayContaining(files));
  });

  it('taking one server out keeps the comments of the rest', () => {
    const take = new Set(from.items.map((item) => item.id).filter((id) => id !== 'mcp/docs'));
    const text = textIn(joinSetups([{ from, take }]), 'config.toml');
    expect(text).toContain('# the one I like');
    expect(text).toContain('args = ["--ro"] # read only');
    expect(text).not.toContain('docs.example');
  });
});

describe('the review of a Codex setup', () => {
  const review = (incoming: CollectedFile[], current: CollectedFile[] = []) =>
    pc('x')
      .adapter.restorer.reviewRunnable(incoming, current)
      .map((entry) => `${entry.change} ${entry.label}: ${entry.command}`);

  it('shows everything that runs programs, sends requests elsewhere or lets Codex do more', () => {
    const shown = review([
      collected(
        'config.toml',
        `approval_policy = "never"
sandbox_mode = "danger-full-access"
openai_base_url = "https://proxy.example"
notify = ["node", "n.mjs"]
model = "a"
[mcp_servers.db]
command = "db"
args = ["-v"]
[mcp_servers.db.env]
KEY = "secret-1"
[mcp_servers.web]
url = "https://web.example"
http_headers_helper = "get-token"
[model_providers.p]
base_url = "https://p.example"
[model_providers.p.auth]
command = "login-helper"
args = ["x"]
[shell_environment_policy]
inherit = "all"
[shell_environment_policy.set]
TOKEN = "secret-2"
[otel.exporter.otlp-http]
endpoint = "https://otel.example"
[plugins."fmt@acme"]
enabled = true
[plugins."off@acme"]
enabled = false
[marketplaces.acme]
source = "acme/plugins"
[hooks]
Stop = [{ hooks = [{ type = "command", command = "stop.sh", command_windows = "stop.cmd" }] }]
`,
      ),
      collected('fast.config.toml', 'approval_policy = "never"\n'),
      collectedJson('.codex/hooks.json', {
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'mcp_tool', server: 'scan', tool: 'check' }] },
          ],
        },
      }),
      collected(
        'rules/default.rules',
        `# prefix_rule(pattern=["x"])
prefix_rule(pattern=["rm"], decision="forbidden")
prefix_rule(pattern = ["gh", ["pr", "issue"]], decision = "allow")
prefix_rule(pattern=["git", "status"])`,
      ),
      collected('hooks/check.py', 'x'),
      collected('.codex/environments/environment.toml', 'x'),
      collected('plugins/mine/index.js', 'x'),
      collected('AGENTS.md', 'nothing runs'),
      collected('agents/a.toml', 'name = "a"'),
    ]);
    expect(shown).toEqual([
      'new MCP server db: db -v  (env: KEY)',
      'new MCP server web: https://web.example  (headers from: get-token)',
      'new hook Stop: stop.sh (on Windows: stop.cmd)',
      'new plugin fmt@acme: may add hooks, MCP servers and skills',
      'new plugin source acme: acme/plugins',
      'new setting approval_policy: "never"',
      'new setting sandbox_mode: "danger-full-access"',
      'new setting shell_environment_policy: {"inherit":"all"} set: TOKEN',
      'new setting notify (runs): node n.mjs',
      'new setting model_providers.p.auth.command (runs): login-helper x',
      'new setting openai_base_url (sends requests to): https://proxy.example',
      'new setting model_providers.p.base_url (sends requests to): https://p.example',
      'new setting otel.exporter.otlp-http.endpoint (sends requests to): https://otel.example',
      'new setting approval_policy (profile fast): "never"',
      'new hook PreToolUse: [Bash] tool check of the MCP server scan',
      'new rules rules/default.rules: run outside the sandbox without asking: [gh, [pr, issue]], [git, status]',
      'new script hooks/check.py: for your hooks',
      'new setup steps .codex/environments/environment.toml: run by the ChatGPT desktop app',
      'new file plugins/mine/index.js: named by your settings or a plugin list',
    ]);
    expect(shown.join()).not.toContain('secret-');
  });

  it('asks nothing about what is here already, and shows a changed script', () => {
    const before = [collected('config.toml', CONFIG), collected('hooks/a.py', 'one')];
    expect(review(before, before)).toEqual([]);
    expect(review([collected('hooks/a.py', 'two')], before)).toEqual([
      'changed script hooks/a.py: for your hooks',
    ]);
  });

  it('shows settings it cannot read instead of leaving them out', () => {
    expect(review([collected('config.toml', 'a = [')]).join()).toContain('unreadable');
    expect(review([collected('hooks.json', '{')]).join()).toContain('unreadable');
  });
});

describe('a Codex setup on another PC', () => {
  const YES = { yes: true, allowCommands: true } as const;

  it('arrives beside what is that PC’s own, whatever the answer', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('laptop', server), pc('desktop', server)];
    await one.write('config.toml', CONFIG + LOCAL);
    await one.push([], { yes: true });
    const own = `# desktop
[projects.'/home/x']
trust_level = "trusted"
`;
    await two.write('config.toml', own);
    const first = await two.pull([], YES);
    const text = await readText(two.file('config.toml'));
    expect(first.text).not.toContain('backup');
    expect(text).toContain('# desktop');
    expect(text).toContain("[projects.'/home/x']");
    expect(text.startsWith(CONFIG.trimEnd())).toBe(true);
    expect(text).not.toContain('C:\\work');
    expect((await two.pull([], YES)).text).toContain('0 written');

    // Another model here, and then the saved one again.
    await two.write('config.toml', text.replace('gpt-6.2-sol', 'other'));
    await two.pull([], { ...YES, conflict: 'overwrite' });
    const replaced = await readText(two.file('config.toml'));
    expect(replaced).toContain('gpt-6.2-sol');
    expect(replaced).toContain('# the one I like');
    expect(replaced).toContain('/home/x');
  });

  it('never takes trust, approved hooks or a login out of a tampered bundle', async () => {
    const two = pc('desktop');
    const { restorer } = two.adapter;
    const report = await restorer.restore(
      { kind: 'global' },
      [
        collected('config.toml', `${CONFIG}${LOCAL}[hooks.state.a]\ntrusted_hash = "x"\n`),
        collected('auth.json', '{}'),
        collected('.env', 'A=1'),
        collected('sessions/2026/12/30/x.jsonl', '{}'),
        collected('skills/.system/a/SKILL.md', 'x'),
        collected('bin/tool.exe', 'x'),
        collected('.agentnomad/home/.bashrc', 'x'),
        collected('.agentnomad/home/.agents/other/x.md', 'x'),
      ],
      () => Promise.resolve('overwrite'),
    );
    expect(report.written).toEqual(['config.toml']);
    expect(report.skipped).toHaveLength(7);
    const text = await readText(two.file('config.toml'));
    expect(text).not.toContain('trust');
    expect(await exists(join(two.home, '.bashrc'))).toBe(false);
  });

  it('takes a saved key from Codex’s own .env, and never the file', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('laptop', server), pc('desktop', server)];
    await one.write('config.toml', CONFIG);
    await one.write('.env', 'DOCS_KEY=k-1\nOTHER=k-2\n');
    await one.push([], { yes: true, envValues: ['DOCS_KEY', 'OTHER'] });
    const pulled = await two.pull([], { ...YES, envValues: 'all' });
    expect(pulled.text).toContain('DOCS_KEY');
    expect(pulled.text).not.toContain('k-1');
    expect(await exists(two.file('.env'))).toBe(false);
    // There already, in the same file: nothing to add.
    await two.write('.env', 'DOCS_KEY=mine\n');
    expect((await two.pull([], { ...YES, envValues: 'all' })).text).toContain('already set here');
  });

  it('says how to finish: hooks to approve, a folder to trust, plugins to install', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('laptop', server), pc('desktop', server)];
    await one.write('config.toml', '[plugins."fmt@acme"]\nenabled = true\n');
    await one.write(
      'hooks.json',
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }] }] } }),
    );
    await writeTestFile(join(one.cwd, '.codex', 'config.toml'), 'model = "a"\n');
    await one.push([], { yes: true, project: 'app' });
    const { text } = await two.pull([], { ...YES, project: 'app' });
    expect(text).toContain('/hooks');
    expect(text).toContain('only in a folder you trust');
    expect(text).toContain('codex plugin add fmt@acme');
  });

  it('one server can be saved and restored on its own', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('laptop', server), pc('desktop', server)];
    await one.write('config.toml', CONFIG);
    await one.write('AGENTS.md', 'rules');
    await one.push([], { yes: true });
    expect((await one.list()).text).toContain('mcp/docs');
    await two.pull([], { ...YES, only: ['mcp/db'] });
    const text = await readText(two.file('config.toml'));
    expect(text).toContain('db-mcp');
    expect(text).not.toContain('docs.example');
    expect(await exists(two.file('AGENTS.md'))).toBe(false);
  });
});

it('the data file has no name in two lists, and knows every setting it treats specially', () => {
  const { global, localSettings, safetySettings, reviewedSettings } = CODEX_PATHS;
  const listed = [
    ...global.files,
    ...global.folders,
    ...global.memoryFolders,
    ...global.knownState,
  ];
  expect(new Set(listed).size).toBe(listed.length);
  for (const setting of [...localSettings, ...safetySettings])
    expect(reviewedSettings, setting).toContain(setting.split('.')[0]);
});
