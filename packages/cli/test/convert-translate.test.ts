import { describe, expect, it } from 'vitest';

import { collected, collectedJson, paths, text } from './fakes.ts';
import {
  createClaudeCodeAdapter,
  createOpencodeAdapter,
  isConvertible,
  splitSetup,
  translateSetup,
  type AgentAdapter,
  type CollectedFile,
  type Convertible,
} from '../src/index.ts';

/*
 * One agent's saved setup as the other's: what comes along, in the other's own words, and what is
 * named because it cannot. The rules are from both agents' docs (Claude Code 2.1.358, OpenCode
 * 2.7.0).
 */

const here = { env: {}, homedir: process.cwd(), platform: process.platform };
const convertible = (adapter: AgentAdapter): Convertible => {
  if (!isConvertible(adapter)) throw new Error(`${adapter.id} has no translator`);
  return adapter;
};
const CLAUDE = convertible(createClaudeCodeAdapter(here));
const OPENCODE = convertible(createOpencodeAdapter(here));

function convert(
  from: Convertible,
  to: Convertible,
  files: readonly CollectedFile[],
  { scope, saved = [] }: { scope?: 'global' | 'project'; saved?: readonly CollectedFile[] } = {},
) {
  const result = translateSetup({
    from,
    to,
    scope: scope ?? 'global',
    source: splitSetup(from.items, files),
    wanted: () => true,
    saved,
  });
  const say = (notes: typeof result.partly) => notes.map((note) => `${note.label}: ${note.reason}`);
  return { files: result.files, partly: say(result.partly), stays: say(result.stays) };
}
const toOpencode = (files: readonly CollectedFile[], options = {}) =>
  convert(CLAUDE, OPENCODE, files, options);
const toClaude = (files: readonly CollectedFile[], options = {}) =>
  convert(OPENCODE, CLAUDE, files, options);
const json = (files: readonly CollectedFile[], path: string): unknown =>
  JSON.parse(text(files, path));

describe('Claude Code to OpenCode', () => {
  it('instructions, rules and imported files are read in every session', () => {
    const { files, partly } = toOpencode([
      collected('CLAUDE.md', 'Be brief. @~/team/style.md'),
      collected('.agentnomad/home/team/style.md', 'style'),
      collected('rules/tests.md', 'Test first.'),
      collected('rules/api/rest.md', '---\npaths: src/api/**\n---\nUse REST.'),
      collected('rules/all.md', '@~/team/style.md\n'),
    ]);
    expect(text(files, 'AGENTS.md')).toBe('Be brief. @~/team/style.md');
    expect(text(files, 'rules/api/rest.md')).toBe('Use REST.\n');
    expect(json(files, 'opencode.json')).toEqual({
      instructions: [
        '~/.config/opencode/rules/api/rest.md',
        '~/team/style.md',
        '~/.config/opencode/rules/tests.md',
      ],
    });
    expect(text(files, '.agentnomad/home/team/style.md')).toBe('style');
    expect(partly).toEqual(['api (rule): it is only for some files; there it counts everywhere']);
  });

  it("a command's arguments count from 1 there, not from 0", () => {
    const { files, partly } = toOpencode([
      collected(
        'commands/git/fix.md',
        '---\ndescription: Fix: an issue\narguments: [issue, branch]\nmodel: opus\n---\nFix $0 on $1, $issue, $ARGUMENTS[1], $branch: $ARGUMENTS !`git log $0`',
      ),
      collected('commands/cost.md', 'It costs \\$1.00'),
      collected('commands/deep.md', '---\ncontext: fork\nagent: rev\n---\n```!\nls\n```'),
    ]);
    expect(text(files, 'commands/git/fix.md')).toBe(
      '---\ndescription: "Fix: an issue"\n---\n\nFix $1 on $2, $1, $2, $2: $ARGUMENTS !`git log $1`\n',
    );
    expect(text(files, 'commands/deep.md')).toBe('---\nagent: rev\nsubagent: true\n---\n\n!`ls`\n');
    expect(partly).toEqual([
      'git (command): left out: model',
      'cost (command): a plain $1 or $ARGUMENTS in its text counts as an argument there',
      'deep (command): its !`commands` run there without asking, whatever your permissions say',
      'git (command): the last of its $1, $2, … takes all that is left there',
      'git (command): its !`commands` run there without asking, whatever your permissions say',
    ]);
  });

  it('a subagent keeps its tools, and never gets more', () => {
    const { files, partly, stays } = toOpencode([
      collected(
        'agents/rev.md',
        '---\nname: reviewer\ndescription: Use when: reviewing\ntools: Read, Grep, WebFetch, Bash(git *), mcp__gh__search, TodoWrite\nmaxTurns: 8\ncolor: red\nmodel: opus\n---\nReview.',
      ),
      collected(
        'agents/safe.md',
        '---\nname: safe\ndescription: d\ndisallowedTools: [Bash, Write]\n---\nS',
      ),
      collected('agents/plan.md', '---\nname: plan\ndescription: d\n---\nP'),
    ]);
    const reviewer = text(files, 'agents/reviewer.md');
    expect(reviewer).toContain(
      'description: "Use when: reviewing"\nmode: subagent\ncolor: "#ef4444"\nsteps: 8',
    );
    const rules = [...reviewer.matchAll(/action: (.*)\n {4}resource: (.*)\n {4}effect: (.*)/g)].map(
      (match) => match.slice(1).join(' ').replaceAll('"', ''),
    );
    expect(rules).toEqual([
      '* * deny',
      'read * allow',
      'grep * allow',
      'webfetch * allow',
      'shell * allow',
      'gh_search * allow',
      'read *.env ask',
      'read *.env.* ask',
      'execute * allow',
    ]);
    expect(text(files, 'agents/safe.md')).toMatch(
      /action: shell[\s\S]*deny[\s\S]*action: edit[\s\S]*deny/,
    );
    expect(partly).toEqual([
      'rev (agent): no tools like TodoWrite there',
      'rev (agent): left out: model',
      'safe (agent): there it may not change files in any way',
    ]);
    expect(stays).toEqual([
      'plan (agent): OpenCode has an agent called plan of its own; give yours another name',
    ]);
    expect(paths(files)).not.toContain('agents/plan.md');
  });

  it("a subagent's tools never allow what the setup asks about or denies", () => {
    const agent = collected(
      'agents/a.md',
      '---\nname: a\ndescription: d\ntools: Bash, Read\n---\nA',
    );
    const settings = collectedJson('settings.json', {
      permissions: { ask: ['Bash(git push *)', 'WebSearch'], deny: ['Bash(rm *)', 'Edit(x)'] },
    });
    const saved = [
      collectedJson('opencode.json', {
        permissions: [{ action: 'shell', resource: 'sudo *', effect: 'deny' }],
      }),
    ];
    const { files } = toOpencode([agent, settings], { saved });
    const rules = [
      ...text(files, 'agents/a.md').matchAll(/action: (.*)\n {4}resource: (.*)\n {4}effect: (.*)/g),
    ].map((match) => match.slice(1).join(' ').replaceAll('"', ''));
    // The last rule that matches wins, and an agent's rules come after the setup's own.
    const last = (action: string, resource: string) =>
      rules.findLastIndex((rule) => rule === `${action} ${resource}`);
    const allowed = last('shell', '* allow');
    expect(allowed).toBeGreaterThan(-1);
    for (const rule of ['sudo * deny', 'git push * ask', 'rm * deny'])
      expect(last('shell', rule)).toBeGreaterThan(allowed);
    // It has no web search, so asking about it must not give it one.
    expect(rules).not.toContain('websearch * ask');
    // Read back, it is a plain list of tools again.
    const back = toClaude(files);
    expect(text(back.files, 'agents/a.md')).toContain('tools: Bash, Read');
    expect(back.partly.join()).not.toContain('a (agent)');
  });

  it('servers, with their variables and the values saved for them', () => {
    const { files, partly, stays } = toOpencode([
      collectedJson('.agentnomad/claude.json', {
        mcpServers: {
          gh: { command: 'npx', args: ['-y', 'gh-mcp'], env: { TOKEN: '${GH_TOKEN}' }, timeout: 5 },
          docs: {
            type: 'http',
            url: '${DOCS:-https://docs.example}/mcp',
            headers: { Authorization: 'Bearer ${DOCS_KEY}' },
            oauth: { clientId: 'c', callbackPort: 8080 },
          },
          old: { type: 'sse', url: 'https://old.example' },
        },
      }),
      collectedJson('.agentnomad/env.json', {
        variables: { GH_TOKEN: 'secret', DOCS_KEY: 'k', UNUSED: 'x' },
      }),
    ]);
    expect(json(files, 'opencode.json')).toEqual({
      mcp: {
        servers: {
          gh: {
            type: 'local',
            command: ['npx', '-y', 'gh-mcp'],
            environment: { TOKEN: '{env:GH_TOKEN}' },
          },
          docs: {
            type: 'remote',
            url: '{env:DOCS}/mcp',
            headers: { Authorization: 'Bearer {env:DOCS_KEY}' },
            oauth: { client_id: 'c', callback_port: 8080 },
          },
        },
      },
    });
    expect(json(files, '.agentnomad/env.json')).toEqual({
      variables: { DOCS_KEY: 'k', GH_TOKEN: 'secret' },
    });
    expect(partly).toEqual([
      'gh: left out: timeout',
      'docs: set DOCS yourself: OpenCode has no default for a variable',
    ]);
    expect(stays).toEqual(['old: it uses the sse connection, which not every agent has']);
  });

  it('what asks or is denied stays so; "allow" is not needed, and nothing is guessed', () => {
    const { files, partly } = toOpencode([
      collectedJson('settings.json', {
        permissions: {
          allow: ['Bash(npm run *)', 'Read'],
          ask: ['Bash(git push:*)', 'WebFetch(domain:example.com)'],
          deny: [
            'Read(.env)',
            'Edit(//etc/**)',
            'Read(~/.aws/**)',
            'mcp__gh',
            'Agent(model:opus)',
            'Bash',
          ],
          defaultMode: 'plan',
        },
      }),
    ]);
    const { permissions } = json(files, 'opencode.json') as {
      permissions: Record<string, string>[];
    };
    expect(permissions.map((rule) => Object.values(rule).join(' '))).toEqual([
      'shell git push * ask',
      'webfetch *://example.com ask',
      'webfetch *://example.com?* ask',
      ...['read', 'edit'].flatMap((action) =>
        ['.env', '.env/*', '*/.env', '*/.env/*'].map((path) => `${action} ${path} deny`),
      ),
      'edit /etc/* deny',
      'read ~/.aws/* deny',
      'edit ~/.aws/* deny',
      'gh_* * deny',
      'shell * deny',
    ]);
    expect(partly).toEqual([
      'permissions: set "deny Agent(model:opus)" yourself there',
      'permissions: left out: defaultMode',
      'permissions: its "allow" rules are not needed: OpenCode allows what no rule asks about or denies',
      'permissions: OpenCode checks a file of the open project by its path inside it: a rule for a folder (~/x) does not count while that folder is the open one',
      'permissions: searching (grep) and commands can still show what is in files it may not read',
    ]);
  });

  it('skills, also those of the claude.ai account, with what does nothing there', () => {
    const { files, partly, stays } = toOpencode([
      collected(
        'skills/review/SKILL.md',
        '---\nname: review\ndescription: d\nallowed-tools: Read\n---\nRun !`ls`',
      ),
      collected('skills/review/run.sh', '#!/bin/sh', true),
      collected('.agentnomad/account-skills/poems/SKILL.md', 'Poems.'),
      collected('skills/probe/.claude-plugin/plugin.json', '{"name":"probe"}'),
    ]);
    expect(paths(files).sort()).toEqual([
      'skills/poems/SKILL.md',
      'skills/review/SKILL.md',
      'skills/review/run.sh',
    ]);
    expect(files.find((file) => file.path.endsWith('run.sh'))?.executable).toBe(true);
    expect(partly).toEqual([
      'review: its settings allowed-tools do nothing there',
      'review: its !`commands` and $arguments are plain text there',
    ]);
    expect(stays).toEqual(['probe (plugin): plugins and mods are written for one agent']);
  });

  it('names everything that is only for Claude Code', () => {
    const { files, stays } = toOpencode([
      collectedJson('settings.json', {
        model: 'opus',
        theme: 'dark',
        cleanupPeriodDays: 5,
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] },
      }),
      collected('keybindings.json', '{}'),
      collected('workflows/a.js', 'x'),
      collected('agent-memory/rev/MEMORY.md', 'x'),
    ]);
    expect(files).toEqual([]);
    expect(stays).toHaveLength(7);
    expect(stays.join('\n')).toContain('model: agents name models differently');
  });

  it('a project: its files go where OpenCode looks in a project', () => {
    const { files, stays } = toOpencode(
      [
        collected('CLAUDE.md', 'Project rules.'),
        collected('CLAUDE.local.md', 'mine'),
        collected('.claude/rules/a.md', 'A'),
        collected('.claude/skills/s/SKILL.md', 'S'),
        collected('.claude/commands/c.md', 'C'),
        collectedJson('.mcp.json', { mcpServers: { x: { command: 'x' } } }),
        collectedJson('.agentnomad/claude-json-project.json', {
          mcpServers: { private: { command: 'p' } },
        }),
        collectedJson('.claude/settings.json', { permissions: { deny: ['Edit(/dist/**)'] } }),
      ],
      { scope: 'project' },
    );
    expect(paths(files).sort()).toEqual([
      '.opencode/commands/c.md',
      '.opencode/rules/a.md',
      '.opencode/skills/s/SKILL.md',
      'AGENTS.md',
      'opencode.json',
    ]);
    expect(json(files, 'opencode.json')).toEqual({
      mcp: { servers: { x: { type: 'local', command: ['x'] } } },
      instructions: ['.opencode/rules/a.md'],
      permissions: [{ action: 'edit', resource: 'dist/*', effect: 'deny' }],
    });
    expect(stays).toHaveLength(2);
  });

  it('a project with both files keeps AGENTS.md as the main one', () => {
    const both = (claude: string) =>
      toOpencode([collected('AGENTS.md', 'Main.'), collected('CLAUDE.md', claude)], {
        scope: 'project',
      }).files;
    expect(paths(both('@AGENTS.md\n'))).toEqual(['AGENTS.md']);
    const more = both('More.');
    expect(text(more, 'AGENTS.md')).toBe('Main.');
    expect(json(more, 'opencode.json')).toEqual({ instructions: ['CLAUDE.md'] });
  });

  it('never loosens what OpenCode has saved: what asks goes before it, what denies after', () => {
    const rule = (resource: string, effect: string) => ({ action: 'shell', resource, effect });
    const list = (own: unknown[], permissions: object) => {
      const saved = [collectedJson('opencode.json', { permissions: own })];
      const source = [collectedJson('settings.json', { permissions })];
      const { files, partly } = toOpencode(source, { saved });
      return {
        list: (json(files, 'opencode.json') as { permissions: unknown }).permissions,
        partly,
      };
    };
    // Claude Code asks about rm, OpenCode denies it: it stays denied.
    expect(list([rule('rm *', 'deny')], { ask: ['Bash(rm *)'] }).list).toEqual([
      rule('rm *', 'ask'),
      rule('rm *', 'deny'),
    ]);
    // The other way round it is denied from now on.
    expect(list([rule('rm *', 'ask')], { deny: ['Bash(rm *)'] }).list).toEqual([
      rule('rm *', 'ask'),
      rule('rm *', 'deny'),
    ]);
    const open = list([rule('*', 'allow')], { ask: ['Bash(rm *)'] });
    expect(open.partly.join()).toContain('allow some of what it asks about');
  });

  it('two of one name: the first comes along, the other is named', () => {
    const { files, partly } = toClaude([
      collected('agents/x.md', 'One.'),
      collected('modes/x.md', 'Two.'),
    ]);
    expect(paths(files)).toEqual(['agents/x.md']);
    expect(partly.join()).toContain('another one with this name');
  });

  it('adds to the lists OpenCode has saved, in the file they are in', () => {
    const saved = [
      collected(
        'opencode.jsonc',
        '{ // mine\n "instructions": ["~/mine.md"], "permissions": [{"action":"shell","resource":"rm *","effect":"deny"}] }',
      ),
    ];
    const source = [
      collected('rules/a.md', 'A'),
      collectedJson('settings.json', { permissions: { deny: ['Bash(rm *)', 'WebSearch'] } }),
    ];
    const { files } = toOpencode(source, { saved });
    expect(json(files, 'opencode.jsonc')).toEqual({
      instructions: ['~/mine.md', '~/.config/opencode/rules/a.md'],
      permissions: [
        { action: 'shell', resource: 'rm *', effect: 'deny' },
        { action: 'websearch', resource: '*', effect: 'deny' },
      ],
    });
  });
});

describe('OpenCode to Claude Code', () => {
  it('instructions, and documents the settings name', () => {
    const { files, partly } = toClaude([
      collected('AGENTS.md', 'Be brief.'),
      collectedJson('opencode.json', {
        instructions: [
          '~/team/style.md',
          '~/other/style.txt',
          'https://x.example/a.md',
          '~/.config/opencode/rules/t.md',
        ],
      }),
      collected('.agentnomad/home/team/style.md', 'style'),
      collected('.agentnomad/home/other/style.txt', 'other'),
      collected('rules/t.md', 'T'),
    ]);
    expect(text(files, 'CLAUDE.md')).toBe('Be brief.');
    expect(text(files, 'rules/t.md')).toBe('T');
    const rules = files.filter(
      (file) => file.path.startsWith('rules/') && !file.path.endsWith('t.md'),
    );
    expect(rules.map((file) => text(files, file.path)).sort()).toEqual([
      '@~/other/style.txt\n',
      '@~/team/style.md\n',
    ]);
    expect(new Set(paths(files)).size).toBe(files.length);
    expect(partly).toEqual(['instructions: not from the web: https://x.example/a.md']);
  });

  it('commands from files and settings, with arguments from 0', () => {
    const { files, partly } = toClaude([
      collected(
        'commands/team/cmp.md',
        '---\ndescription: d\nagent: rev\nsubagent: true\n---\nCompare $1 with $2. Costs $0.',
      ),
      collectedJson('opencode.json', {
        commands: { one: { template: 'Explain $1 {file:./p/x.txt}', agent: 'plan', model: 'a/b' } },
      }),
      collected('p/x.txt', 'well'),
    ]);
    expect(text(files, 'commands/team/cmp.md')).toBe(
      '---\ndescription: d\ncontext: fork\nagent: rev\n---\n\nCompare $0 with $1. Costs \\$0.\n',
    );
    // Its only argument takes all that is typed in OpenCode.
    expect(text(files, 'commands/one.md')).toBe('Explain $ARGUMENTS well\n');
    expect(partly).toEqual([
      'one (command): in OpenCode its last $1, $2, … takes all that is left; there it is one word',
      'one (command): left out: model, agent plan',
      'team/cmp (command): in OpenCode its last $1, $2, … takes all that is left; there it is one word',
    ]);
  });

  it('agents: a list of tools, tools taken away, and rules a list cannot say', () => {
    const rule = (action: string, resource: string, effect: string) => ({
      action,
      resource,
      effect,
    });
    const { files, partly, stays } = toClaude([
      collectedJson('opencode.jsonc', {
        mcp: { servers: { 'my-gh': { type: 'local', command: ['x'] } } },
        agents: {
          only: {
            description: 'o',
            mode: 'subagent',
            system: 'O',
            steps: 5,
            color: '#ef4444',
            permissions: [
              rule('*', '*', 'deny'),
              rule('read', '*', 'allow'),
              rule('my-gh_*', '*', 'allow'),
            ],
          },
          less: {
            mode: 'primary',
            system: 'L',
            permissions: [rule('edit', '*', 'deny'), rule('shell', 'git push *', 'ask')],
          },
          build: { model: 'a/b' },
        },
      }),
      collected('agent/old.md', '---\ndescription: x\n---\nOld.'),
    ]);
    expect(text(files, 'agents/only.md')).toBe(
      '---\nname: only\ndescription: o\ntools: Read, mcp__my-gh\nmaxTurns: 5\ncolor: red\n---\n\nO\n',
    );
    expect(text(files, 'agents/less.md')).toContain('disallowedTools: Edit, Write');
    expect(paths(files)).toContain('agents/old.md');
    expect(partly).toEqual([
      'less (agent): its permissions "ask shell git push *"',
      'less (agent): there it is a subagent, not a main one',
      'old (agent): there it is a subagent, not a main one',
    ]);
    expect(stays).toEqual(["build (agent): it changes one of OpenCode's own agents"]);
  });

  it('servers, but none that is off or reads a key file', () => {
    const { files, stays, partly } = toClaude([
      collectedJson('opencode.json', {
        mcp: {
          servers: {
            a: { type: 'local', command: ['npx', 'a'], environment: { K: '{env:K}' }, cwd: 'x' },
            b: { type: 'remote', url: 'https://b', oauth: { client_id: 'c', client_secret: 's' } },
            off: { type: 'local', command: ['off'], disabled: true },
            key: { type: 'remote', url: 'https://k', headers: { A: '{file:~/k}' } },
          },
          v1: { type: 'local', command: ['v1'], enabled: true },
        },
      }),
    ]);
    expect(json(files, '.agentnomad/claude.json')).toEqual({
      mcpServers: {
        a: { type: 'stdio', command: 'npx', args: ['a'], env: { K: '${K}' } },
        b: { type: 'http', url: 'https://b', oauth: { clientId: 'c' } },
        v1: { type: 'stdio', command: 'v1' },
      },
    });
    expect(partly).toEqual(['a: left out: cwd', 'b: left out: oauth.client_secret']);
    expect(stays).toHaveLength(2);
  });

  it('permissions, and names an exception instead of making anything looser', () => {
    const rules = (permissions: unknown) =>
      toClaude([collectedJson('opencode.json', { permissions })]);
    const rule = (action: string, resource: string, effect: string) => ({
      action,
      resource,
      effect,
    });
    const plain = rules([
      rule('shell', 'git push *', 'ask'),
      rule('read', '*.env', 'deny'),
      rule('edit', 'packages/docs/*.mdx', 'deny'),
      rule('edit', '/etc/*', 'deny'),
      rule('webfetch', 'https://x.example/*', 'deny'),
      rule('shell', '*', 'allow'),
      rule('external_directory', '*', 'ask'),
      rule('read', 'a*b/c', 'deny'),
    ]);
    expect(json(plain.files, 'settings.json')).toEqual({
      permissions: {
        deny: [
          // `*` goes through every folder of the disk in OpenCode.
          'Read(//**/*.env)',
          'Edit(packages/docs/**/*.mdx)',
          'Edit(//etc/**)',
          'WebFetch(domain:x.example)',
        ],
      },
    });
    // The last rule allows every command, so "ask" before it counts for nothing in OpenCode.
    expect(plain.partly).toContain('permissions: set "ask shell git push *" yourself there');
    expect(plain.partly).toContain('permissions: set "ask external_directory *" yourself there');
    expect(plain.partly).toContain('permissions: set "deny read a*b/c" yourself there');

    const exception = rules([rule('shell', '*', 'deny'), rule('shell', 'git status *', 'allow')]);
    expect(exception.files).toEqual([]);
    expect(exception.partly).toHaveLength(2);
    const old = toClaude([
      collectedJson('opencode.json', { permission: { bash: { 'rm *': 'deny' }, edit: 'ask' } }),
    ]);
    expect(json(old.files, 'settings.json')).toEqual({
      permissions: {
        ask: ['Edit', 'Write', 'NotebookEdit'],
        deny: ['Bash(rm *)'],
      },
    });
  });

  it('skills from every place OpenCode has them', () => {
    const { files } = toClaude([
      collectedJson('opencode.json', { skills: ['~/shared'] }),
      collected('skills/flat.md', 'flat'),
      collected('skills/group/deep/SKILL.md', 'deep'),
      collected('.agentnomad/home/.agents/skills/tidy/SKILL.md', 'tidy'),
      collected('.agentnomad/home/.agents/skills/tidy/run.py', 'run'),
      collected('.agentnomad/home/shared/named/SKILL.md', 'named'),
    ]);
    expect(paths(files).sort()).toEqual([
      'skills/deep/SKILL.md',
      'skills/flat/SKILL.md',
      'skills/named/SKILL.md',
      'skills/tidy/SKILL.md',
      'skills/tidy/run.py',
    ]);
  });
});

describe('there and back', () => {
  const setup = [
    collected('CLAUDE.md', 'Be brief.'),
    collected('rules/tests.md', 'Test first.\n'),
    collected('skills/review/SKILL.md', '---\nname: review\ndescription: d\n---\nReview.\n'),
    collected('commands/fix.md', '---\ndescription: d\n---\n\nFix $0 on $1.\n'),
    collected(
      'agents/rev.md',
      '---\nname: rev\ndescription: d\ntools: Read, Grep\nmaxTurns: 3\ncolor: blue\n---\n\nReview.\n',
    ),
    collectedJson('.agentnomad/claude.json', {
      mcpServers: { gh: { type: 'stdio', command: 'npx', args: ['gh'], env: { T: '${T}' } } },
    }),
  ];

  it('gives the same setup again', () => {
    const back = toClaude(toOpencode(setup).files);
    expect(back.partly).toEqual([
      'fix (command): in OpenCode its last $1, $2, … takes all that is left; there it is one word',
    ]);
    expect(back.stays).toEqual([]);
    for (const { path } of setup) {
      if (path.endsWith('.json')) expect(json(back.files, path)).toEqual(json(setup, path));
      else expect(text(back.files, path)).toBe(text(setup, path));
    }
    expect(back.files).toHaveLength(setup.length);
  });
});
