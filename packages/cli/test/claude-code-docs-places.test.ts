import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collected,
  collectedJson,
  exists,
  paths,
  readText,
  useTempDir,
  writeTestFile,
} from './fakes.ts';
import { CLAUDE_CODE_ITEMS } from '../src/agents/claude-code/setup-items.ts';
import {
  createClaudeCodeAdapter,
  joinSetups,
  splitSetup,
  type CollectedFile,
  type ScopeTarget,
} from '../src/index.ts';

/*
 * Places the Claude Code docs name that an audit of every page found missing (2.1.358): the
 * security-guidance rules, scheduled-task prompts, dev servers, Claude Approvals, REVIEW.md, and
 * the scripts of settings such as `apiKeyHelper`; each from one PC to another.
 */

let root: string;
useTempDir('agentnomad-docs-places-', (dir) => (root = dir));

const GLOBAL: ScopeTarget = { kind: 'global' };

function pc(name: string) {
  const home = join(root, name);
  const project = join(home, 'code', 'app');
  const adapter = createClaudeCodeAdapter({
    env: { PATH: '' },
    homedir: home,
    platform: process.platform,
  });
  const left: string[] = [];
  return {
    home,
    project,
    adapter,
    left,
    write: (path: string, content: string) =>
      writeTestFile(join(home, ...path.split('/')), content),
    collect: (target: ScopeTarget) =>
      adapter.collector.collect(target, {
        includeMemory: false,
        onSkipped: (what, reason) => left.push(`${what}: ${reason}`),
      }),
    restore: (target: ScopeTarget, files: readonly CollectedFile[]) =>
      adapter.restorer.restore(target, files, () => Promise.resolve('overwrite')),
  };
}

describe('places the docs name', () => {
  it('the global security rules and scheduled-task prompts go to another PC', async () => {
    const [one, two] = [pc('one'), pc('two')];
    const wanted = [
      'claude-security-guidance.md',
      'scheduled-tasks/audit/SKILL.md',
      'security-patterns.json',
      'security-patterns.yaml',
    ];
    for (const path of wanted) await one.write(`.claude/${path}`, '{}');
    const files = await one.collect(GLOBAL);
    expect(paths(files).sort()).toEqual(wanted);
    expect(await one.adapter.inspector?.unknownEntries(GLOBAL)).toEqual([]);
    expect((await two.restore(GLOBAL, files)).skipped).toEqual([]);
    for (const path of wanted) expect(await readText(join(two.home, '.claude', path))).toBe('{}');
  });

  it("a project's rules, dev servers and review instructions go too, never a session's tasks", async () => {
    const [one, two] = [pc('one'), pc('two')];
    const target = { kind: 'project', projectDir: one.project } as const;
    const wanted = [
      '.claude/approvals.yaml',
      '.claude/approvals.yml',
      '.claude/classifiers/risk/def.yml',
      '.claude/code-review/eval/set.json',
      '.claude/claude-security-guidance.local.md',
      '.claude/claude-security-guidance.md',
      '.claude/launch.json',
      '.claude/security-patterns.local.yaml',
      'REVIEW.md',
    ];
    for (const path of [...wanted, '.claude/scheduled_tasks.json', '.claude/scheduled_tasks.lock'])
      await writeTestFile(join(one.project, path), '{}');
    const files = await one.collect(target);
    expect(paths(files).sort()).toEqual([...wanted].sort());
    expect(await one.adapter.inspector?.unknownEntries(target)).toEqual([]);
    const there = { kind: 'project', projectDir: two.project } as const;
    const report = await two.restore(there, [
      ...files,
      collected('.claude/scheduled_tasks.json', '{}'),
    ]);
    expect(report.skipped).toEqual(['.claude/scheduled_tasks.json']);
    for (const path of wanted) expect(await exists(join(two.project, path))).toBe(true);
  });

  it('the script of every setting with a command comes along, reviewed before it is written', async () => {
    const [one, two] = [pc('one'), pc('two')];
    await one.write(
      '.claude/settings.json',
      JSON.stringify({
        apiKeyHelper: '~/bin/key.sh',
        fileSuggestion: { type: 'command', command: '~/.claude/suggest.sh' },
        otelHeadersHelper: '/opt/corp/otel.sh',
        sshHostCommands: [{ id: 'a', name: 'A', command: '~/bin/host.py' }],
      }),
    );
    for (const path of ['bin/key.sh', '.claude/suggest.sh', 'bin/host.py', 'bin/other.sh'])
      await one.write(path, 'run');
    const files = await one.collect(GLOBAL);
    expect(paths(files)).toEqual(
      expect.arrayContaining([
        '.agentnomad/home/bin/key.sh',
        '.agentnomad/home/bin/host.py',
        'suggest.sh',
      ]),
    );
    expect(paths(files)).not.toContain('.agentnomad/home/bin/other.sh');
    expect(one.left.join('\n')).toContain(
      'script /opt/corp/otel.sh: it is outside the home folder',
    );
    const shown = two.adapter.restorer.reviewRunnable(files, []).map((each) => each.label);
    expect(shown.filter((label) => label === 'script')).toHaveLength(3);
    expect(shown.filter((label) => label === 'setting apiKeyHelper')).toHaveLength(1);
    await two.restore(GLOBAL, files);
    expect(await readText(join(two.home, 'bin', 'key.sh'))).toBe('run');
    const only = files.filter((file) => file.path !== 'settings.json');
    expect((await two.restore(GLOBAL, only)).skipped).toContain('.agentnomad/home/bin/key.sh');
  });

  it('a program of your own that an MCP server starts is named, never left out in silence', async () => {
    const one = pc('one');
    await one.write('mcp/server.js', 'run');
    await one.write('data/x.db', '');
    await writeTestFile(join(one.project, 'tools', 'mcp.js'), 'run');
    await one.write(
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          mine: { command: 'node', args: ['~/mcp/server.js', '~/mcp'] },
          web: {
            type: 'http',
            url: 'https://x',
            headersHelper: join(one.home, 'mcp', 'server.js'),
          },
          npx: { command: 'npx', args: ['-y', 'some-mcp'] },
        },
      }),
    );
    await writeTestFile(
      join(one.project, '.mcp.json'),
      JSON.stringify({
        mcpServers: { own: { command: 'node', args: [join(one.project, 'tools', 'mcp.js')] } },
      }),
    );
    await one.collect(GLOBAL);
    await one.collect({ kind: 'project', projectDir: one.project });
    expect(one.left).toEqual([
      'MCP server mine: it runs ~/mcp/server.js, which agentnomad does not save; have it on the other PC too',
      'MCP server web: it runs ~/mcp/server.js, which agentnomad does not save; have it on the other PC too',
    ]);
  });
});

describe('the review of dev servers', () => {
  const review = (value: unknown) =>
    pc('x')
      .adapter.restorer.reviewRunnable([collectedJson('.claude/launch.json', value)], [])
      .map((each) => `${each.label}: ${each.command}`);

  it('shows what each one runs, and the names of its variables only', () => {
    expect(
      review({
        configurations: [
          {
            name: 'web',
            runtimeExecutable: 'npm',
            runtimeArgs: ['run', 'dev'],
            env: { A: 'secret' },
          },
          { name: 'api', program: 'server.js', args: ['--port', '1'] },
        ],
      }),
    ).toEqual(['dev server web: npm run dev  (env: A)', 'dev server api: node server.js --port 1']);
  });

  it('shows a file it cannot read', () => {
    expect(review({})[0]).toContain('dev servers');
  });
});

describe('a setting and its script as one thing', () => {
  const files = [
    collectedJson('settings.json', {
      apiKeyHelper: '{{HOME}}/bin/key.sh',
      fileSuggestion: { type: 'command', command: '~/.claude/suggest.sh' },
      statusLine: { type: 'command', command: '~/bin/both.sh' },
      awsAuthRefresh: '~/bin/both.sh',
    }),
    collected('.agentnomad/home/bin/key.sh', 'x'),
    collected('.agentnomad/home/bin/both.sh', 'x'),
    collected('suggest.sh', 'x'),
    collected('scheduled-tasks/audit/SKILL.md', 'x'),
    collected('security-patterns.json', '{}'),
    collected('claude-security-guidance.md', 'x'),
  ];
  const split = splitSetup(CLAUDE_CODE_ITEMS, files);

  it('lists them together', () => {
    const things = Object.fromEntries(
      split.items.map((item) => [
        item.id,
        paths(item.files)
          .filter((path) => path !== 'settings.json')
          .sort(),
      ]),
    );
    expect(things).toEqual({
      hooks: ['.agentnomad/home/bin/both.sh'],
      'settings/apiKeyHelper': ['.agentnomad/home/bin/key.sh'],
      'settings/awsAuthRefresh': ['.agentnomad/home/bin/both.sh'],
      'settings/fileSuggestion': ['suggest.sh'],
      'scheduled-tasks/audit': ['scheduled-tasks/audit/SKILL.md'],
      'security-rules': ['claude-security-guidance.md', 'security-patterns.json'],
    });
  });

  it('all of them together are the setup', () => {
    const take = new Set(split.items.map((item) => item.id));
    const joined = joinSetups([{ from: split, take }]);
    expect(joined).toHaveLength(files.length);
    expect(joined).toEqual(expect.arrayContaining(files));
  });
});
