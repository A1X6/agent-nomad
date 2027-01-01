import { describe, expect, it } from 'vitest';

import { CLAUDE, CODEX, convert, OPENCODE } from './convert-setups.ts';
import { collected, collectedJson, paths, text } from './fakes.ts';
import type { CollectedFile } from '../src/index.ts';

/*
 * A converted setup is never looser than the one it is from, and what does not come along is named.
 * Each case is one a reading of the agents' docs found (Claude Code 2.1.358, OpenCode 2.7.0, Codex
 * 0.180.0).
 */

const C2O = { from: CLAUDE, to: OPENCODE } as const;
const C2X = { from: CLAUDE, to: CODEX } as const;
const O2C = { from: OPENCODE, to: CLAUDE } as const;
const O2X = { from: OPENCODE, to: CODEX } as const;
const X2C = { from: CODEX, to: CLAUDE } as const;

interface Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: string;
}
const claude = (permissions: unknown) => collectedJson('settings.json', { permissions });
const opencode = (...rules: string[]) =>
  collectedJson('opencode.json', {
    permissions: rules.map((rule) => {
      const [action, resource, effect] = rule.split(' | ');
      return { action, resource, effect };
    }),
  });
const agent = (lines: string) =>
  collected('agents/a.md', `---\nname: a\ndescription: d\n${lines}\n---\nA`);
const settings = (files: readonly CollectedFile[]) =>
  (JSON.parse(text(files, 'settings.json')) as { permissions: Record<string, string[]> })
    .permissions;
const rulesOf = (files: readonly CollectedFile[]) =>
  (JSON.parse(text(files, 'opencode.json')) as { permissions: Rule[] }).permissions.map(
    (rule) => `${rule.action} | ${rule.resource} | ${rule.effect}`,
  );
const agentRules = (files: readonly CollectedFile[]) =>
  [
    ...text(files, 'agents/a.md').matchAll(/action: (.*)\n {4}resource: (.*)\n {4}effect: (.*)/g),
  ].map((match) => match.slice(1).join(' | ').replaceAll('"', ''));

describe('a skill only the user starts', () => {
  const skill = (top: string) => [collected('skills/s/SKILL.md', `---\nname: s\n${top}\n---\nS`)];

  it.each([
    'metadata: {opencode/autoinvoke: false}\ndescription: d',
    'disable-model-invocation: true\ndescription: d',
    'license: x',
  ])('stays so from OpenCode: %j', (top) => {
    expect(text(convert(skill(top), O2C).files, 'skills/s/SKILL.md')).toContain(
      'disable-model-invocation: true',
    );
    expect(text(convert(skill(top), O2X).files, 'skills/s/agents/openai.yaml')).toContain(
      'allow_implicit_invocation: false',
    );
  });

  it('one the model may start stays one', () => {
    const files = skill('description: d\nmetadata: {opencode/autoinvoke: true}');
    expect(text(convert(files, O2C).files, 'skills/s/SKILL.md')).not.toContain('disable');
    expect(paths(convert(files, O2X).files)).toEqual(['skills/s/SKILL.md']);
  });

  it.each(['yes', 'On', '"true"', '1'])('stays so from Claude Code, written as %s', (value) => {
    const files = skill(`description: d\ndisable-model-invocation: ${value}`);
    expect(text(convert(files, C2O).files, 'skills/s/SKILL.md')).toContain(
      'disable-model-invocation: true',
    );
    expect(paths(convert(files, C2X).files)).toContain('skills/s/agents/openai.yaml');
  });
});

describe('permissions to OpenCode, where the last rule that matches wins', () => {
  it('a denial that is saved already goes behind a rule that allows', () => {
    const saved = [opencode('shell | rm * | deny', 'shell | * | allow')];
    const { files } = convert([claude({ deny: ['Bash(rm *)'] })], { ...C2O, saved });
    expect(rulesOf(files)).toEqual(['shell | * | allow', 'shell | rm * | deny']);
  });

  it('says when saved rules allow what would be asked about, by any name', () => {
    const saved = [opencode('gh_* | * | allow')];
    const { partly } = convert([claude({ ask: ['mcp__gh__create'] })], { ...C2O, saved });
    expect(partly).toContain('allow some of what it asks about');
  });

  it.each([
    ['mcp__gh__create', 'mcp__gh', 'gh_create | * | ask'],
    ['mcp__gh', 'mcp__gh__create', 'gh_create | * | ask'],
  ])('a subagent is asked about %s when it has %s', (ask, tools, rule) => {
    const { files } = convert([claude({ ask: [ask] }), agent(`tools: Read, ${tools}`)], C2O);
    expect(agentRules(files).at(-1)).toBe(rule);
  });

  it('a saved rule that asks about everything counts for the tools it has, and gives it no more', () => {
    const { files } = convert([agent('tools: Bash')], { ...C2O, saved: [opencode('* | * | ask')] });
    expect(agentRules(files)).toEqual(['* | * | deny', 'shell | * | allow', 'shell | * | ask']);
  });

  it.each([
    ['Read(//**/.env)', 'read | .env | deny'],
    ['Read(~/**/secrets/**)', 'read | secrets/* | deny'],
    ['Edit(~/.ssh)', 'edit | ~/.ssh/* | deny'],
    ['Edit(.github)', 'edit | */.github/* | deny'],
    ['Read(secrets/)', 'read | secrets/* | deny'],
    ['Read(//c/Users/x/**)', 'read | C:/Users/x/* | deny'],
    ['Read(.env)', 'edit | .env | deny'],
  ])('%s holds for every path it is about', (rule, expected) => {
    expect(rulesOf(convert([claude({ deny: [rule] })], C2O).files)).toContain(expected);
  });

  it.each(['Read([Ss]ecret.txt)', 'Read(!ok.pem)', 'PowerShell', 'NotebookEdit'])(
    '%s has no equal, so it is named',
    (rule) => {
      const { files, partly } = convert([claude({ deny: [rule] })], C2O);
      expect(partly).toMatch(/yourself there/);
      expect(files).toEqual([]);
    },
  );
});

describe('what a subagent may use', () => {
  it('one tool less of a server stays so, there and back', () => {
    const { files } = convert([agent('tools: mcp__gh\ndisallowedTools: mcp__gh__drop')], C2O);
    expect(agentRules(files)).toEqual(['* | * | deny', 'gh_* | * | allow', 'gh_drop | * | deny']);
    const servers = collectedJson('opencode.json', {
      mcp: { servers: { gh: { type: 'local', command: ['gh'] } } },
    });
    const back = text(convert([...files, servers], O2C).files, 'agents/a.md');
    expect(back).toContain('tools: mcp__gh\n');
    expect(back).toContain('disallowedTools: mcp__gh__drop');
  });

  it('one kept from every server by a pattern is not converted, and named', () => {
    for (const way of [C2O, C2X]) {
      const { files, stays, partly } = convert([agent('disallowedTools: mcp__*')], way);
      expect(files).toEqual([]);
      expect(stays + partly).toContain('may not use mcp__*');
    }
  });

  it('notebooks alone do not let it change every file', () => {
    const { files, partly } = convert([agent('tools: Read, NotebookEdit')], C2O);
    expect(agentRules(files)).not.toContain('edit | * | allow');
    expect(partly).toContain('NotebookEdit');
  });

  it('without the shell or edits it has none of the tools for them', () => {
    const { files } = convert(
      [
        agent(
          'permissions:\n  - {action: shell, resource: "*", effect: deny}\n  - {action: edit, resource: "*", effect: deny}',
        ),
      ],
      O2C,
    );
    expect(text(files, 'agents/a.md')).toContain(
      'disallowedTools: Bash, PowerShell, Monitor, Edit, Write, NotebookEdit',
    );
  });

  it('a denial of some files is named', () => {
    const rules =
      '- {action: "*", resource: "*", effect: deny}\n  - {action: read, resource: "*", effect: allow}\n  - {action: read, resource: "*.env", effect: deny}';
    expect(convert([agent(`permissions:\n  ${rules}`)], O2C).partly).toContain('deny read *.env');
  });

  it('a file without a name is no agent in Claude Code', () => {
    const { files, stays, partly } = convert(
      [collected('agents/README.md', 'About my agents.')],
      C2O,
    );
    expect(files).toEqual([]);
    expect(stays + partly).toContain('it is no agent');
  });
});

describe('commands and their shell', () => {
  it('a pattern that ends in :* keeps its meaning in Claude Code', () => {
    const { deny } = settings(convert([opencode('shell | npm run deploy:* | deny')], O2C).files);
    expect(deny).toEqual(['Bash(npm run deploy*)']);
    // One that allows would allow more than it says.
    const { files, partly } = convert([opencode('shell | npm run test:* | allow')], O2C);
    expect(files).toEqual([]);
    expect(partly).toContain('set "allow shell npm run test:*" yourself');
  });

  it('says what runs or is read in another way there', () => {
    const command = [collected('commands/c.md', 'See @src/app.ts and !`git push`')];
    const there = convert(command, C2O).partly;
    expect(there).toContain('names with @ are plain text');
    expect(there).toContain('run there without asking');
    expect(convert(command, O2C).partly).toContain('only if you allow them');
    const rules = convert([claude({ deny: ['Bash(git push *)'] })], C2X).partly;
    expect(rules).toContain('only for commands it can take apart');
  });

  it('an agent of Claude Code itself is no agent there', () => {
    const { files, partly } = convert(
      [collected('commands/c.md', '---\ncontext: fork\nagent: Explore\n---\nLook')],
      C2O,
    );
    expect(text(files, 'commands/c.md')).not.toMatch(/^agent:/m);
    expect(partly).toContain('agent Explore');
  });
});

describe('hooks between Claude Code and Codex', () => {
  const table = (matcher: string, more: object = {}, event = 'PreToolUse') =>
    collectedJson('settings.json', {
      hooks: { [event]: [{ matcher, hooks: [{ type: 'command', command: 'x', ...more }] }] },
    });
  const matcherIn = (file: string): string | undefined => /"matcher": "([^"]*)"/.exec(file)?.[1];

  it.each([
    ['^mcp__gh__', 'mcp__gh__.*'],
    ['^mcp__gh__drop$', 'mcp__gh__drop'],
    ['mcp__gh__.*', 'mcp__gh__.*'],
    ['mcp__gh__drop', 'mcp__gh__drop'],
  ])('the matcher %s still matches the same tools', (matcher, expected) => {
    expect(matcherIn(text(convert([table(matcher)], C2X).files, 'hooks.json'))).toBe(expected);
  });

  it('a name with a hyphen is a pattern in Codex, not in Claude Code', () => {
    const hooks = collectedJson('hooks.json', {
      hooks: {
        PreToolUse: [{ matcher: 'mcp__brave-search', hooks: [{ type: 'command', command: 'x' }] }],
      },
    });
    expect(matcherIn(text(convert([hooks], X2C).files, 'settings.json'))).toBe(
      'mcp__brave-search.*',
    );
  });

  it('says what Codex does with an answer "ask", a long last hook, and scripts of their own', () => {
    expect(convert([table('Bash')], C2X).partly).toContain('answers "ask" lets the command go on');
    expect(convert([table('', { timeout: 30 }, 'SessionEnd')], C2X).partly).toContain(
      'at most 3 seconds',
    );
    const script = collected('hooks/a.sh', 'cd "$CLAUDE_PROJECT_DIR"');
    const files = [table('Bash', { command: '~/.claude/hooks/a.sh' }), script];
    expect(convert(files, C2X).partly).toContain('hooks/a.sh uses variables only this agent sets');
  });
});

describe('what else is named, or written so that it works', () => {
  it('a server Codex would refuse for its name, and what an OpenCode server loses', () => {
    const server = collectedJson('.agentnomad/claude.json', {
      mcpServers: { 'my server': { command: 'x' } },
    });
    expect(convert([server], C2X).stays).toContain('in the name of a server');
    const remote = collectedJson('opencode.json', {
      mcp: { servers: { s: { type: 'remote', url: 'https://x/${T}', oauth: false } } },
    });
    const { partly } = convert([remote], O2C);
    expect(partly).toContain('oauth = false');
    expect(partly).toContain('${NAME}');
  });

  it('a document with a space in its name is imported', () => {
    const { files } = convert(
      [
        collectedJson('opencode.json', { instructions: ['docs/My Guide.md'] }),
        collected('docs/My Guide.md', 'Guide'),
      ],
      { ...O2C, scope: 'project' },
    );
    expect(files.map((file) => new TextDecoder().decode(file.content))).toContain(
      '@../../docs/My\\ Guide.md\n',
    );
  });

  it('which of CLAUDE.md and AGENTS.md is read', () => {
    const project = { scope: 'project' } as const;
    const saved = [collected('CLAUDE.md', 'mine')];
    const agents = [collected('AGENTS.md', 'theirs')];
    expect(convert(agents, { ...O2C, ...project, saved }).partly).toContain('@AGENTS.md');
    const imports = [collected('CLAUDE.md', '@AGENTS.md')];
    expect(convert(agents, { ...O2C, ...project, saved: imports }).partly).toBe('');
    expect(convert([...agents, ...saved], { ...C2O, ...project }).partly).toContain(
      'does not read it beside a CLAUDE.md',
    );
  });

  it('one word for all permissions of version 1, and a color Claude Code does not have', () => {
    expect(convert([collectedJson('opencode.json', { permission: 'ask' })], O2C).partly).toContain(
      'ask * *',
    );
    expect(convert([agent('color: "#123456"')], O2C).partly).toContain('color #123456');
  });
});

describe('saved settings in more than one file, or from version 1', () => {
  const at = (path: string, ...rules: string[]) => ({ ...opencode(...rules), path });
  const rulesAt = (files: readonly CollectedFile[], path: string) =>
    (JSON.parse(text(files, path)) as { permissions: Rule[] }).permissions.map(
      (rule) => `${rule.action} | ${rule.resource} | ${rule.effect}`,
    );

  it('what asks goes before all of them, what denies after all of them', () => {
    const saved = [
      at('opencode.json', 'shell | a | deny'),
      at('opencode.jsonc', 'shell | * | allow'),
    ];
    const rules = claude({ ask: ['Bash(b)'], deny: ['Bash(c)'] });
    const { files } = convert([rules], { ...C2O, saved });
    expect(rulesAt(files, 'opencode.json')).toEqual(['shell | b | ask', 'shell | a | deny']);
    expect(rulesAt(files, 'opencode.jsonc')).toEqual(['shell | * | allow', 'shell | c | deny']);
    const again = convert([rules], { ...C2O, saved: files });
    expect(again.files.map((file) => text([file], file.path))).toEqual(
      files.map((file) => text([file], file.path)),
    );
  });

  it('the rules of version 1 stay in the list that takes their place', () => {
    const saved = [collectedJson('opencode.json', { permission: { bash: { 'rm *': 'deny' } } })];
    const { files } = convert([claude({ deny: ['Bash(c)'] })], { ...C2O, saved });
    expect(rulesOf(files)).toEqual(['shell | rm * | deny', 'shell | c | deny']);
    const tools = [collectedJson('opencode.json', { tools: { bash: false, write: true } })];
    expect(
      rulesOf(convert([claude({ ask: ['Bash(c)'] })], { ...C2O, saved: tools }).files),
    ).toEqual(['shell | c | ask', 'shell | * | deny', 'edit | * | allow']);
  });

  it('an ask for a server with * in both names is not lost', () => {
    const saved = [opencode('*_drop | * | ask')];
    const { files } = convert([agent('tools: mcp__gh')], { ...C2O, saved });
    expect(agentRules(files)).toContain('gh_* | * | ask');
  });
});

describe('paths and tools as each agent writes them', () => {
  it('a Windows path', () => {
    const { deny } = settings(convert([opencode('read | C:/keys/* | deny')], O2C).files);
    expect(deny).toEqual(['Read(//c/keys/**)']);
    expect(rulesOf(convert([claude({ deny: ['Edit(//c/keys/**)'] })], C2O).files)).toContain(
      'edit | C:/keys/* | deny',
    );
    expect(convert([claude({ deny: ['Read(C:/keys/**)'] })], C2O).partly).toContain('yourself');
  });

  it('a file anywhere on a drive is one in the open project too', () => {
    const rules = rulesOf(convert([claude({ deny: ['Edit(//c/**/.env)'] })], C2O).files);
    expect(rules).toEqual(expect.arrayContaining(['edit | .env | deny', 'edit | */.env | deny']));
  });

  it('a rule for PowerShell is written only where Bash is not denied, or there is one', () => {
    const ask = [opencode('shell | git push * | ask')];
    expect(settings(convert(ask, O2C).files)['ask']).toEqual([
      'Bash(git push *)',
      'PowerShell(git push *)',
    ]);
    const deny = [opencode('shell | rm * | deny')];
    expect(settings(convert(deny, O2C).files)['deny']).toEqual(['Bash(rm *)']);
    const saved = [claude({ ask: ['PowerShell(x *)'] })];
    expect(settings(convert(deny, { ...O2C, saved }).files)['deny']).toEqual([
      'Bash(rm *)',
      'PowerShell(rm *)',
    ]);
  });

  it('a tool that is only part of an action gives or takes no more than itself', () => {
    const { files, partly } = convert([agent('tools: Read, PowerShell')], C2O);
    expect(agentRules(files)).not.toContain('shell | * | allow');
    expect(partly).toContain('no tools like PowerShell');
    expect(convert([agent('disallowedTools: Monitor')], C2O).partly).toContain('Monitor');
    expect(convert([claude({ deny: ['Write'] })], C2O).partly).toContain('every change of a file');
  });
});

describe('what is said only when it is so', () => {
  it('people named with @ are no files', () => {
    const said = (body: string) => convert([collected('commands/c.md', body)], C2O).partly;
    expect(said('Ask @alice. Then @bob')).toBe('');
    for (const body of ['See @README.md', 'See @src/', 'See @./x']) {
      expect(said(body)).toContain('names with @');
    }
  });

  it('a command of an agent of your own keeps it, also by a name Claude Code has', () => {
    const { files, partly } = convert(
      [
        collected('commands/c.md', '---\ncontext: fork\nagent: Plan\n---\nLook'),
        collected('agents/Plan.md', '---\nname: Plan\ndescription: d\n---\nP'),
      ],
      C2O,
    );
    expect(text(files, 'commands/c.md')).toContain('agent: Plan');
    expect(partly).toBe('');
  });

  it('an agent that cannot come along is under what is not converted', () => {
    const { files, stays } = convert([agent('disallowedTools: mcp__*__drop')], C2O);
    expect(files).toEqual([]);
    expect(stays).toContain('which cannot be said there');
  });

  it('CLAUDE.md beside a converted AGENTS.md, also one that comes along', () => {
    const files = [
      collected('AGENTS.md', 'theirs'),
      collectedJson('opencode.json', { instructions: ['CLAUDE.md'] }),
      collected('CLAUDE.md', 'mine'),
    ];
    expect(convert(files, { ...O2C, scope: 'project' }).partly).toContain('CLAUDE.md is what');
    const saved = [collected('CLAUDE.local.md', 'mine')];
    expect(
      convert([collected('AGENTS.md', 'x')], { ...O2C, scope: 'project', saved }).partly,
    ).toContain('CLAUDE.local.md is what');
  });
});

describe('hooks, as both agents take them', () => {
  const hooks = (event: string, matcher: string, more: object) =>
    collectedJson('.claude/settings.json', {
      hooks: { [event]: [{ matcher, hooks: [{ type: 'command', ...more }] }] },
    });
  const PROJECT = { ...C2X, scope: 'project' } as const;
  const there = (file: CollectedFile) => {
    const { files, partly } = convert([file], PROJECT);
    return { text: text(files, '.codex/hooks.json'), partly };
  };

  it.each(['./.claude/hooks/a.sh', '.claude/hooks/a.sh'])('%s is found', (command) => {
    expect(there(hooks('Stop', '', { command })).text).toContain('/.codex/hooks/a.sh');
    expect(there(hooks('Stop', '', { command: `"${command}" x` })).text).toContain(
      '/.codex/hooks/a.sh',
    );
  });

  it('one that is not found is named', () => {
    const { text: written, partly } = there(hooks('Stop', '', { command: "'.claude/hooks/a.sh'" }));
    expect(written).toContain('.claude/hooks/a.sh');
    expect(partly).toContain('change it there');
  });

  it('async, a fork, names with a comma, and .* for all', () => {
    expect(there(hooks('Stop', '', { command: 'x', async: true })).text).toContain('"async": true');
    expect(there(hooks('SessionStart', 'fork', { command: 'x' })).text).toContain('"fork"');
    expect(there(hooks('PreToolUse', 'Edit, Write', { command: 'x' })).text).toContain(
      'Edit|Write',
    );
    expect(there(hooks('PreToolUse', '.*', { command: 'x' })).text).not.toContain('matcher');
  });

  it('the note on "ask" is only for hooks that can answer so', () => {
    expect(there(hooks('PermissionRequest', 'Bash', { command: 'x' })).partly).toBe('');
  });
});

describe('agents of OpenCode version 1, and ones that cannot be limited there', () => {
  it('keep their limits', () => {
    const { files } = convert([agent('tools:\n  write: false\n  bash: false')], O2C);
    expect(text(files, 'agents/a.md')).toContain(
      'disallowedTools: Edit, Write, NotebookEdit, Bash, PowerShell, Monitor',
    );
    expect(convert([agent('disable: true')], O2C)).toMatchObject({ files: [], partly: '' });
    expect(text(convert([agent('maxSteps: 4')], O2C).files, 'agents/a.md')).toContain(
      'maxTurns: 4',
    );
  });

  it('one setting of version 2 makes the others count for nothing', () => {
    const { files } = convert(
      [
        agent(
          'permissions:\n  - {action: shell, resource: "*", effect: deny}\ntools:\n  read: false',
        ),
      ],
      O2C,
    );
    expect(text(files, 'agents/a.md')).toMatch(/disallowedTools: Bash, PowerShell, Monitor\n/);
  });

  it('one that may not use tools by a pattern does not come along', () => {
    const { files, stays } = convert(
      [agent('permissions:\n  - {action: "web*", resource: "*", effect: deny}')],
      O2C,
    );
    expect(files).toEqual([]);
    expect(stays).toContain('may not use web*');
  });

  it('tools turned off for all', () => {
    const { files } = convert(
      [collectedJson('opencode.json', { tools: { webfetch: false } })],
      O2C,
    );
    expect(settings(files)['deny']).toEqual(['WebFetch']);
  });

  it('a denial nothing allows after it comes along, whatever stands before it', () => {
    const rules = ['shell | * | ask', 'shell | git status * | allow', 'shell | git push * | deny'];
    const { files, partly } = convert([opencode(...rules)], O2C);
    expect(settings(files)).toEqual({ deny: ['Bash(git push *)'] });
    expect(partly).toContain('set "ask shell *" yourself');
  });
});

describe('what the saved setup has of the same things stays', () => {
  it('hooks, their scripts and the status line of Claude Code', () => {
    const saved = [
      collectedJson('settings.json', {
        hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.claude/hooks/guard.mjs' }] }] },
        statusLine: { type: 'command', command: '~/.claude/sl.sh' },
      }),
      collected('hooks/guard.mjs', 'guard'),
      collected('sl.sh', 'line'),
    ];
    const hooks = collectedJson('hooks.json', {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.codex/hooks/new.sh' }] }] },
    });
    const { files } = convert([hooks, collected('hooks/new.sh', 'new')], { ...X2C, saved });
    expect(paths(files).sort()).toEqual([
      'hooks/guard.mjs',
      'hooks/new.sh',
      'settings.json',
      'sl.sh',
    ]);
    expect(text(files, 'settings.json')).toContain('sl.sh');
    expect(text(files, 'settings.json')).toContain('guard.mjs');
  });

  it('documents the instructions of OpenCode name', () => {
    const saved = [
      collectedJson('opencode.json', { instructions: ['docs/own.md'] }),
      collected('docs/own.md', 'own'),
    ];
    const { files } = convert([collected('rules/a.md', 'rule')], { ...C2O, saved });
    expect(paths(files).sort()).toEqual(['docs/own.md', 'opencode.json', 'rules/a.md']);
  });

  it('an agent in a file of another name is not doubled', () => {
    const source = [agent('mode: subagent')];
    const mine = { ...agent('tools: Read'), path: 'agents/mine.md' };
    expect(paths(convert(source, { ...O2C, saved: [mine] }).files)).toEqual(['agents/mine.md']);
    const toml = collected('agents/mine.toml', 'name = "a"\ndeveloper_instructions = "x"\n');
    expect(paths(convert(source, { ...O2X, saved: [toml] }).files)).toEqual(['agents/mine.toml']);
  });

  it('says when agents have rules of their own that new ones do not reach', () => {
    const saved = [
      agent(
        'permissions:\n  - {action: "*", resource: "*", effect: deny}\n  - {action: shell, resource: "*", effect: allow}',
      ),
    ];
    expect(convert([claude({ deny: ['Bash(curl *)'] })], { ...C2O, saved }).partly).toContain(
      'the saved agents a have permissions of their own',
    );
  });
});

describe('hooks and servers that must not lose their force', () => {
  const hook = (command: string, matcher = 'Bash') => ({
    hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command }] }] },
  });

  it('a script of the home folder in a project hook stays where it is', () => {
    const project = { scope: 'project' } as const;
    const there = convert(
      [collectedJson('.claude/settings.json', hook('bash ~/.claude/hooks/g.sh'))],
      { ...C2X, ...project },
    );
    expect(text(there.files, '.codex/hooks.json')).toContain('bash ~/.claude/hooks/g.sh');
    expect(there.partly).toContain('stays as it is');
    const back = convert([collectedJson('.codex/hooks.json', hook('bash ~/.codex/hooks/g.sh'))], {
      ...X2C,
      ...project,
    });
    expect(text(back.files, '.claude/settings.json')).toContain('bash ~/.codex/hooks/g.sh');
  });

  it('one for commands sees PowerShell in Claude Code, and is one hook after there and back', () => {
    const { files } = convert([collectedJson('hooks.json', hook('x'))], X2C);
    expect(text(files, 'settings.json')).toContain('"matcher": "Bash|PowerShell"');
    const codex = convert(files, C2X);
    expect(text(codex.files, 'hooks.json')).toContain('"matcher": "Bash"');
    expect(codex.partly).not.toContain('does not see');
    expect(convert(codex.files, { ...X2C, saved: files }).files).toEqual(files);
  });

  it('a server with a dot in its name is named as tools are', () => {
    const setup = collectedJson('opencode.json', {
      mcp: { servers: { 'my.server': { type: 'local', command: ['x'] } } },
      permissions: [{ action: 'my_server_del', resource: '*', effect: 'deny' }],
    });
    expect(settings(convert([setup], O2C).files)['deny']).toEqual(['mcp__my_server__del']);
  });

  it('a server you turned down stays off', () => {
    const setup = [
      collectedJson('.mcp.json', { mcpServers: { db: { command: 'x' } } }),
      collectedJson('.agentnomad/claude-json-project.json', { disabledMcpjsonServers: ['db'] }),
    ];
    const { files, stays } = convert(setup, { ...C2O, scope: 'project' });
    expect(files).toEqual([]);
    expect(stays).toContain('db: it is turned off');
  });

  it('a pattern with two * also matches when nothing follows', () => {
    const { deny } = settings(convert([opencode('shell | git * push * | deny')], O2C).files);
    expect(deny).toEqual(['Bash(git * push *)', 'Bash(git * push)']);
    expect(settings(convert([opencode('read | C:\\secret | deny')], O2C).files)['deny']).toEqual([
      'Read(//c/secret)',
    ]);
  });
});

describe('what the saved OpenCode setup has in its settings', () => {
  const saved = (value: object) => [collectedJson('opencode.json', value)];
  const reviewer = { agents: { a: { system: 'MY PROMPT', permissions: [] } } };

  it('an agent or a command of the same name stays, and is named', () => {
    const { files, stays } = convert([agent('tools: Read')], { ...C2O, saved: saved(reviewer) });
    expect(files).toEqual([]);
    expect(stays).toContain('your saved settings have an agent of this name');
    const command = convert([collected('commands/c.md', 'x')], {
      ...C2O,
      saved: saved({ commands: { c: { template: 'mine' } } }),
    });
    expect(command.files).toEqual([]);
    expect(command.stays).toContain('have a command of this name');
  });

  it('agents with rules of their own are named when a new denial does not reach them', () => {
    const rule = (effect: string) => [{ action: 'shell', resource: '*', effect }];
    const said = (effect: string) =>
      convert([claude({ deny: ['Bash(x)'] })], {
        ...C2O,
        saved: saved({ agents: { build: { permissions: rule(effect) } } }),
      }).partly;
    expect(said('ask')).toContain('the saved agents build have permissions of their own');
    expect(said('allow')).toContain('the saved agents build');
    expect(said('deny')).not.toContain('the saved agents');
  });

  it('a schema line makes no difference', () => {
    const { files } = convert([claude({ deny: ['Bash(x)'] })], {
      ...C2O,
      saved: saved({ $schema: 'https://opencode.ai/config.json', permissions: [] }),
    });
    expect(text(files, 'opencode.json')).toContain('$schema');
  });

  it('denials go into the file that counts last, which is the one in .opencode/', () => {
    const project = [
      { ...opencode('shell | * | allow'), path: '.opencode/opencode.jsonc' },
      opencode('webfetch | * | ask'),
    ];
    const deny = collectedJson('.claude/settings.json', { permissions: { deny: ['Bash(rm *)'] } });
    const { files } = convert([deny], { ...C2O, scope: 'project', saved: project });
    expect(text(files, '.opencode/opencode.jsonc')).toContain('rm *');
    expect(text(files, 'opencode.json')).not.toContain('rm *');
  });
});

describe('an OpenCode agent in several places, and rules that start anew', () => {
  const both = [
    collected('agents/a.md', '---\ndescription: d\nmode: subagent\n---\nPrompt'),
    collectedJson('opencode.json', {
      agents: { a: { permissions: [{ action: 'shell', resource: '*', effect: 'deny' }] } },
    }),
  ];

  it('is one agent with the limits of both', () => {
    const { files, partly } = convert(both, O2C);
    expect(text(files, 'agents/a.md')).toContain('disallowedTools: Bash, PowerShell, Monitor');
    expect(text(files, 'agents/a.md')).toContain('Prompt');
    expect(partly).toBe('');
  });

  it('a denial of everything that is not the first rule still counts', () => {
    const { files } = convert(
      [
        agent(
          'permissions:\n  - {action: read, resource: "*", effect: ask}\n  - {action: "*", resource: "*", effect: deny}\n  - {action: grep, resource: "*", effect: allow}',
        ),
      ],
      O2C,
    );
    expect(text(files, 'agents/a.md')).toMatch(/^tools: Grep$/m);
  });
});

describe('skills and commands of one name', () => {
  const skill = (path: string, body = 'S') =>
    collected(`${path}/s/SKILL.md`, `---\nname: s\ndescription: d\n---\n${body}`);
  const SHARED = '.agentnomad/home/.agents/skills';

  it('a shared skill the saved setup has is not made twice', () => {
    for (const direction of [C2O, C2X]) {
      expect(convert([skill('skills')], { ...direction, saved: [skill(SHARED)] })).toEqual({
        files: [],
        partly: '',
        stays: '',
      });
      expect(
        convert([skill('skills', 'other')], { ...direction, saved: [skill(SHARED)] }).stays,
      ).toContain('which stays');
    }
  });

  it('a skill never hides a command in Claude Code', () => {
    const command = collected('commands/s.md', 'C');
    expect(convert([skill('skills')], { ...O2C, saved: [command] })).toMatchObject({ files: [] });
    const { files, stays } = convert([skill('skills'), command], O2C);
    expect(paths(files)).toEqual(['skills/s/SKILL.md']);
    expect(stays).toContain('hides it');
  });
});

it('what a Codex server may not use, or asks about, comes along', () => {
  const server =
    '[mcp_servers.gh]\ncommand = "x"\ndisabled_tools = ["drop"]\n[mcp_servers.gh.tools.push]\napproval_mode = "prompt"\n';
  const { files, partly } = convert([collected('config.toml', server)], X2C);
  expect(settings(files)).toEqual({ ask: ['mcp__gh__push'], deny: ['mcp__gh__drop'] });
  expect(partly).toBe('');
});

describe('what Codex asks about for a whole server, and denials for a saved one', () => {
  const server = (more: string) =>
    collected('config.toml', `[mcp_servers.gh]\ncommand = "x"\n${more}\n`);

  it('asks for all tools where only writing ones ask, and names what it cannot say', () => {
    const { files } = convert([server('default_tools_approval_mode = "writes"')], X2C);
    expect(settings(files)).toEqual({ ask: ['mcp__gh'] });
    for (const more of [
      'default_tools_approval_mode = "approve"',
      '[mcp_servers.gh.tools.a]\napproval_mode = "prompt"\noutput_token_limit = 5',
    ]) {
      expect(convert([server(more)], X2C).partly).toMatch(/left out: (default_tools_|tools)/);
    }
  });

  it('a denial goes into the saved server when that only says more, and is named when it differs', () => {
    const source = [
      collectedJson('.agentnomad/claude.json', { mcpServers: { gh: { command: 'x' } } }),
      claude({ deny: ['mcp__gh__drop'] }),
    ];
    const more = convert(source, { ...C2X, saved: [server('startup_timeout_sec = 30')] });
    expect(text(more.files, 'config.toml')).toContain('startup_timeout_sec = 30');
    expect(text(more.files, 'config.toml')).toMatch(/disabled_tools = \[ ?"drop" ?\]/);
    expect(more.partly).not.toContain('only when they are replaced');
    const other = collected('config.toml', '[mcp_servers.gh]\ncommand = "y"\n');
    expect(convert(source, { ...C2X, saved: [other] }).partly).toContain(
      '"deny gh drop" is in the settings of that server',
    );
  });
});

describe('one name in two OpenCode settings files', () => {
  const two = (first: unknown, second: unknown) => [
    collectedJson('opencode.json', first),
    collectedJson('opencode.jsonc', second),
  ];

  it('the last server counts', () => {
    const mcp = (more: object) => ({
      mcp: { servers: { db: { type: 'local', command: ['db'], ...more } } },
    });
    const { files, stays } = convert(two(mcp({}), mcp({ disabled: true })), O2C);
    expect(files).toEqual([]);
    expect(stays).toContain('it is turned off');
  });

  it('an agent has the limits of both', () => {
    const rules = [{ action: 'edit', resource: '*', effect: 'deny' }];
    const { files, partly } = convert(
      two({ agents: { a: { system: 'P' } } }, { agents: { a: { permissions: rules } } }),
      O2C,
    );
    expect(text(files, 'agents/a.md')).toContain('disallowedTools: Edit, Write, NotebookEdit');
    expect(partly).not.toContain('another one with this name');
  });

  it('a command in a file takes the place of one in the settings', () => {
    const { files, stays } = convert(
      [
        collected('commands/c.md', 'file'),
        collectedJson('opencode.json', { commands: { c: { template: 'settings' } } }),
      ],
      O2C,
    );
    expect(text(files, 'commands/c.md')).toBe('file\n');
    expect(stays).toContain('takes its place');
  });
});

it('a document CLAUDE.md imports already is not imported twice', () => {
  const setup = [
    collected('CLAUDE.md', 'Be brief. @notes/style.md and @~/other.md'),
    collected('notes/style.md', 'style'),
    collected('.agentnomad/home/other.md', 'other'),
  ];
  const back = convert(convert(setup, C2O).files, O2C).files;
  expect(paths(back).sort()).toEqual(paths(setup).sort());
});

it('files a person denies in two ways keep the wider one', () => {
  const two = [opencode('read | .env | deny', 'read | */.env | deny')];
  expect(settings(convert(two, O2C).files)['deny']).toEqual(['Read(.env)', 'Read(//**/.env)']);
  // As a conversion writes it, it is the project's again.
  const back = convert(convert([claude({ deny: ['Read(.env)'] })], C2O).files, O2C).files;
  expect(settings(back)['deny']).not.toContain('Read(//**/.env)');
});
