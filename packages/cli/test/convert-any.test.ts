import { join } from 'node:path';

import { settingsText } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import { collected, collectedJson, useTempDir } from './fakes.ts';
import {
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpencodeAdapter,
  isConvertible,
  splitSetup,
  translateSetup,
  type AgentAdapter,
  type CollectedFile,
  type Convertible,
} from '../src/index.ts';

/*
 * Conversions of setups made at random, some of them messy: whatever is in them, a conversion
 * never fails, writes only what the other agent's pull takes, finds nothing to do a second time,
 * and never loses a thing without saying so.
 */

let root: string;
useTempDir('agentnomad-convert-any-', (dir) => (root = dir));

const convertible = (adapter: AgentAdapter): Convertible => {
  if (!isConvertible(adapter)) throw new Error('no translator');
  return adapter;
};
const here = { env: {}, homedir: process.cwd(), platform: process.platform };
const CLAUDE = convertible(createClaudeCodeAdapter(here));
const OPENCODE = convertible(createOpencodeAdapter(here));
const CODEX = convertible(createCodexAdapter(here));
const CREATE = {
  'claude-code': createClaudeCodeAdapter,
  opencode: createOpencodeAdapter,
  codex: createCodexAdapter,
};

/** The same numbers for the same seed, so a failure can be run again. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)] as T;
  return { next, pick, some: <T>(from: readonly T[]) => from.filter(() => next() < 0.4) };
}

const TEXTS = [
  '',
  'Plain text.',
  '---\ndescription: Use when: x\n---\nFix $0, $1, $ARGUMENTS and \\$1. !`ls`',
  '---\nname: a b/../c\ntools: [Read, "Bash(git *)", mcp__x__y, Nope]\nmaxTurns: 3\n---\nHi',
  '---\n[not: yaml\n---\nBroken',
  '---\ndisallowedTools: Bash\npermissions:\n  - {action: "*", resource: "*", effect: deny}\n  - {action: shell, resource: "git *", effect: allow}\n---\nX',
  '\uFEFF---\r\ndescription: win\r\n---\r\nLines\r\n',
  'ünï ✓ \u0000 $',
  '@~/x.md\n',
];
const RULES = [
  'Bash',
  'Bash(rm *)',
  'Bash(git push:*)',
  'Read(./.env)',
  'Read(//etc/**)',
  'Edit(a*b/c)',
  'WebFetch(domain:*.x.io)',
  'mcp__a__*',
  'Weird((x)',
  '',
  'Agent(x)',
  'Read(**/secrets/**)',
];
const SERVERS = [
  { command: 'npx', args: ['-y', '${A:-b}'], env: { K: '${K}', N: 5 } },
  { type: 'http', url: 'https://x/${P}', headers: { H: '${K}' }, headersHelper: 'x' },
  { type: 'sse', url: 'https://x' },
  { command: 5 },
  'nonsense',
  { type: 'local', command: ['a', '{env:K}'], environment: { Z: '{env:Z}' } },
  { type: 'remote', url: 'https://x', oauth: false },
  { type: 'local', command: 'one text' },
];
const OC_RULES = [
  { action: '*', resource: '*', effect: 'ask' },
  { action: 'shell', resource: 'rm *', effect: 'deny' },
  { action: 'read', resource: 'a?b/*', effect: 'deny' },
  { action: 'edit', resource: '~/x/*', effect: 'ask' },
  { action: 'x_y', resource: '*', effect: 'deny' },
  { action: 'shell', resource: 'git *', effect: 'allow' },
  { action: 5 },
  null,
];

/** Hooks as both Claude Code and Codex write them, and some neither can use. */
const HOOKS = [
  { matcher: 'Bash', hooks: [{ type: 'command', command: '~/.codex/hooks/a.sh' }] },
  { matcher: 'Read|Edit', hooks: [{ command: 'x', timeout: 5, async: true }] },
  { hooks: [{ type: 'mcp_tool', server: 'a' }] },
  { hooks: [{ type: 'command', command: '"$HOME/.claude/hooks/b.py" y', statusMessage: 'z' }] },
  { matcher: '(a|b)c', hooks: [{ type: 'command', command: 'x' }] },
  'nonsense',
];

function claudeSetup(seed: number): CollectedFile[] {
  const { pick, some, next } = random(seed);
  const names = ['a', 'b-c', 'dir/x'];
  return [
    ...some(['CLAUDE.md', 'keybindings.json', 'loop.md', 'hooks/x.sh', 'odd.bin']).map((path) =>
      collected(path, pick(TEXTS)),
    ),
    ...['rules', 'commands', 'agents'].flatMap((folder) =>
      some(names).map((name) => collected(`${folder}/${name}.md`, pick(TEXTS))),
    ),
    ...some(['a', 'plan', 'x.y']).map((name) => collected(`skills/${name}/SKILL.md`, pick(TEXTS))),
    collected('skills/nothing/readme.txt', 'x'),
    ...(next() < 0.8
      ? [
          collectedJson('settings.json', {
            permissions: {
              allow: some(RULES),
              ask: some(RULES),
              deny: some(RULES),
              defaultMode: 'plan',
            },
            model: 'opus',
            x: null,
          }),
        ]
      : [collected('settings.json', '{ broken')]),
    collectedJson('.agentnomad/claude.json', {
      mcpServers: Object.fromEntries(
        some(SERVERS).map((server, index) => [
          pick(['s', 'my server', 'x.y', '__proto__x']) + String(index),
          server,
        ]),
      ),
    }),
    collectedJson('.agentnomad/env.json', { variables: { K: 'v', Z: 'z' } }),
  ];
}

function opencodeSetup(seed: number): CollectedFile[] {
  const { pick, some, next } = random(seed);
  const names = ['a', 'b-c', 'dir/x', 'plan'];
  return [
    ...some(['AGENTS.md', 'cli.json', 'plugins/x.ts', 'themes/t.json']).map((path) =>
      collected(path, pick(TEXTS)),
    ),
    ...['commands', 'agents', 'agent', 'modes'].flatMap((folder) =>
      some(names).map((name) => collected(`${folder}/${name}.md`, pick(TEXTS))),
    ),
    ...some([
      'skills/a/SKILL.md',
      'skills/flat.md',
      'skills/g/h/SKILL.md',
      '.agentnomad/home/.agents/skills/t/SKILL.md',
    ]).map((path) => collected(path, pick(TEXTS))),
    next() < 0.85
      ? collectedJson(pick(['opencode.json', 'opencode.jsonc']), {
          permissions: some(OC_RULES),
          instructions: some(['~/x.md', 'https://x/y.md', 5]),
          agents: {
            j: { system: '{file:gone.md}', permissions: some(OC_RULES) },
            k: { system: 'k', steps: 2 },
          },
          commands: { c: { template: pick(TEXTS) }, bad: 3 },
          mcp: {
            servers: Object.fromEntries(
              some(SERVERS).map((server, index) => [`s${String(index)}`, server]),
            ),
            old: pick(SERVERS),
            timeout: { startup: 1 },
          },
        })
      : collected('opencode.json', '{ "a": [ '),
    collected('.agentnomad/home/x.md', 'doc'),
    collectedJson('.agentnomad/env.json', { variables: { K: 'v', Z: 'z' } }),
  ];
}

const RULE_FILES = [
  'prefix_rule(pattern=["rm"], decision="forbidden")\n',
  '# hi\nprefix_rule(\n  pattern = ["gh", ["pr", \'issue\']],\n  decision = "prompt",\n  match = ["gh pr x"],\n)\nprefix_rule(pattern=["ls"])',
  'def x():\n  pass',
  'prefix_rule(pattern=[], decision="odd")',
  '',
];
const CODEX_SERVERS = [
  { command: 'npx', args: ['-y', '${A}'], env: { N: 'x' }, env_vars: ['K', { name: 'Z' }] },
  { url: 'https://x', bearer_token_env_var: 'K', env_http_headers: { H: 'Z' }, scopes: ['a'] },
  { url: 'https://x', enabled: false },
  { url: 'https://y', http_headers: { A: 'b' }, oauth: { client_id: 'c', client_secret: 'd' } },
  { args: [] },
];

function codexSetup(seed: number): CollectedFile[] {
  const { pick, some, next } = random(seed);
  const files = (folder: string, end: string, texts: readonly string[]) =>
    some(['a', 'b-c', 'dir/x', 'worker']).map((name) =>
      collected(`${folder}/${name}${end}`, pick(texts)),
    );
  const each = (paths: readonly string[], texts: readonly string[]) =>
    some(paths).map((path) => collected(path, pick(texts)));
  return [
    ...each(['AGENTS.md', 'AGENTS.override.md', 'themes/t.tmTheme', 'hooks/a.sh'], TEXTS),
    ...files('prompts', '.md', TEXTS).filter((file) => !file.path.includes('dir/')),
    ...files('agents', '.toml', [
      'name = "r"\ndescription = "d"\ndeveloper_instructions = """\nhi\n"""\nmodel = "m"\n',
      'developer_instructions = "x"\n[features]\nshell_tool = false\n',
      'broken = [',
      '',
    ]),
    ...files('rules', '.rules', RULE_FILES),
    ...each(
      ['skills/a/SKILL.md', 'skills/g/SKILL.md', '.agentnomad/home/.agents/skills/t/SKILL.md'],
      TEXTS,
    ),
    ...each(
      ['skills/a/agents/openai.yaml', 'skills/g/agents/openai.yaml'],
      ['policy:\n  allow_implicit_invocation: false\n', 'a: [', 'x: 1\n'],
    ),
    ...(next() < 0.5 ? [collectedJson('hooks.json', { hooks: { PreToolUse: some(HOOKS) } })] : []),
    collected(
      'config.toml',
      next() < 0.85
        ? settingsText('config.toml', {
            model: 'm',
            sandbox_mode: pick(['read-only', 'workspace-write']),
            web_search: pick(['disabled', 'live']),
            mcp_servers: Object.fromEntries(
              some(CODEX_SERVERS).map((server, index) => [`s${String(index)}`, server]),
            ),
            ...(next() < 0.3 && { hooks: { Stop: some(HOOKS.slice(0, 5)) } }),
          })
        : 'a = [',
    ),
    collectedJson('.agentnomad/env.json', { variables: { K: 'v', Z: 'z' } }),
  ];
}

const convert = (
  from: Convertible,
  to: Convertible,
  files: readonly CollectedFile[],
  saved: readonly CollectedFile[],
) =>
  translateSetup({
    from,
    to,
    scope: 'global',
    source: splitSetup(from.items, files),
    wanted: () => true,
    saved,
  });
const asText = (files: readonly CollectedFile[]) =>
  Object.fromEntries(files.map((file) => [file.path, new TextDecoder().decode(file.content)]));

const SETUPS = [
  { agent: CLAUDE, setup: claudeSetup },
  { agent: OPENCODE, setup: opencodeSetup },
  { agent: CODEX, setup: codexSetup },
];
const DIRECTIONS = SETUPS.flatMap(({ agent: from, setup: source }) =>
  SETUPS.filter(({ agent }) => agent !== from).map(({ agent: to, setup: other }) => ({
    name: `${from.displayName} to ${to.displayName}`,
    from,
    to,
    source,
    other,
  })),
);

/** Hundreds of setups in one test: a busy CI runner needs more than the usual five seconds. */
const SLOW_PC = 60_000;

describe.each(DIRECTIONS)('any setup, $name', ({ from, to, source, other }) => {
  const seeds = Array.from({ length: 400 }, (_none, index) => index + 1);

  it(
    'converts, with every thing either written or named',
    () => {
      for (const seed of seeds) {
        const files = source(seed);
        const saved = seed % 3 === 0 ? other(seed + 7) : [];
        const result = convert(from, to, files, saved);
        const paths = result.files.map((file) => file.path);
        expect(new Set(paths).size, `seed ${String(seed)}: ${paths.join()}`).toBe(paths.length);
        const named = new Set([...result.partly, ...result.stays].map(({ label }) => label));
        for (const item of splitSetup(from.items, files).items) {
          const read = item.id.startsWith('env/')
            ? null
            : from.translator.read(item, 'global', files);
          if (read !== null && ('reason' in read || read.lost.length > 0))
            expect(named, `seed ${String(seed)}`).toContain(item.label);
        }
      }
    },
    SLOW_PC,
  );

  it(
    'writes only what pull takes, each file as a known thing',
    async () => {
      for (const seed of seeds.slice(0, 60)) {
        const { files } = convert(from, to, source(seed), []);
        const unknown = splitSetup(to.items, files).items.filter((item) =>
          /^files\//.test(item.id),
        );
        expect(
          unknown.map((item) => item.id),
          `seed ${String(seed)}`,
        ).toEqual([]);
        // Claude Code's own file for servers is only merged, and left alone while it runs.
        const plain = files.filter((file) => file.path !== '.agentnomad/claude.json');
        const homedir = join(root, `${to.id}-${String(seed)}`);
        const adapter = CREATE[to.id as keyof typeof CREATE]({
          ...here,
          homedir,
        });
        const report = await adapter.restorer.restore({ kind: 'global' }, plain, () =>
          Promise.resolve('overwrite'),
        );
        expect(report.skipped, `seed ${String(seed)}: ${report.warnings.join()}`).toEqual([]);
        expect(report.written).toHaveLength(
          plain.filter((file) => file.path !== '.agentnomad/env.json').length,
        );
      }
    },
    SLOW_PC,
  );

  it(
    'finds nothing new when run again on its own result',
    () => {
      for (const seed of seeds) {
        const files = source(seed);
        const first = convert(from, to, files, []);
        const again = convert(from, to, files, first.files);
        expect(asText(again.files), `seed ${String(seed)}`).toEqual(asText(first.files));
      }
    },
    SLOW_PC,
  );
});
