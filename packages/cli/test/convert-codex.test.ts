import { settingsFormatOf } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import { collected, collectedJson, paths, text } from './fakes.ts';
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
 * Codex setups from and to the other agents: what comes along, in the other's own words, and what
 * is named because it cannot. The rules are from the agents' docs (Codex 0.180.0, Claude Code
 * 2.1.358, OpenCode 2.7.0).
 */

const here = { env: {}, homedir: process.cwd(), platform: process.platform };
const convertible = (adapter: AgentAdapter): Convertible => {
  if (!isConvertible(adapter)) throw new Error(`${adapter.id} has no translator`);
  return adapter;
};
const CLAUDE = convertible(createClaudeCodeAdapter(here));
const OPENCODE = convertible(createOpencodeAdapter(here));
const CODEX = convertible(createCodexAdapter(here));

interface Options {
  readonly from?: Convertible;
  readonly to?: Convertible;
  readonly scope?: 'global' | 'project';
  readonly saved?: readonly CollectedFile[];
}

function convert(files: readonly CollectedFile[], { from, to, scope, saved = [] }: Options) {
  const [source, target] = [from ?? CLAUDE, to ?? CODEX];
  const result = translateSetup({
    from: source,
    to: target,
    scope: scope ?? 'global',
    source: splitSetup(source.items, files),
    wanted: () => true,
    saved,
  });
  const say = (notes: typeof result.partly) => notes.map((note) => `${note.label}: ${note.reason}`);
  return {
    files: result.files,
    partly: say(result.partly).join('\n'),
    stays: say(result.stays).join('\n'),
  };
}
const toCodex = (files: readonly CollectedFile[], options: Options = {}) => convert(files, options);
const fromCodex = (files: readonly CollectedFile[], options: Options = {}) =>
  convert(files, { from: CODEX, to: CLAUDE, ...options });
const json = (files: readonly CollectedFile[], path: string): unknown =>
  JSON.parse(text(files, path));
const toml = (files: readonly CollectedFile[], path: string) =>
  settingsFormatOf(path).parse(text(files, path));

describe('to Codex', () => {
  it('instructions, rules and imports become one AGENTS.md', () => {
    const { files, partly } = toCodex([
      collected('CLAUDE.md', 'Be brief. @~/team/style.md\n'),
      collected('.agentnomad/home/team/style.md', 'Write plainly.\n'),
      collected('rules/tests.md', '---\npaths: src/**\n---\nTest first.'),
    ]);
    expect(paths(files)).toEqual(['AGENTS.md']);
    expect(text(files, 'AGENTS.md')).toBe(
      'Be brief. @~/team/style.md\n\nWrite plainly.\n\nTest first.\n',
    );
    expect(partly).toContain('it is only for some files');
    expect(partly).toContain('the other instruction files are written into this one');
  });

  it('says when Codex would not read all of it, or another file instead', () => {
    const big = [collected('CLAUDE.md', 'x'.repeat(40_000))];
    expect(toCodex(big).partly).toContain('it is 40 KB and Codex reads 32 KB of it');
    const saved = [
      collected('config.toml', 'project_doc_max_bytes = 100000\n'),
      collected('AGENTS.override.md', 'mine'),
    ];
    const { partly } = toCodex(big, { saved });
    expect(partly).not.toContain('32 KB');
    expect(partly).toContain('AGENTS.override.md is what Codex reads instead');
  });

  it('a skill has what Codex needs, and is started only by the user when it says so', () => {
    const { files } = toCodex([
      collected('skills/deploy/SKILL.md', '# Ship it\nSteps.'),
      collected(
        'skills/tidy/SKILL.md',
        '---\ndescription: d\ndisable-model-invocation: true\n---\nTidy.',
      ),
      collected('skills/tidy/run.sh', '#!/bin/sh'),
    ]);
    expect(text(files, 'skills/deploy/SKILL.md')).toBe(
      '---\ndescription: Ship it\n---\n\n# Ship it\nSteps.\n',
    );
    expect(text(files, 'skills/tidy/agents/openai.yaml')).toBe(
      'policy:\n  allow_implicit_invocation: false\n',
    );
    expect(text(files, 'skills/tidy/run.sh')).toBe('#!/bin/sh');
  });

  it('a command is a skill only the user starts; one with single arguments is named', () => {
    const { files, partly } = toCodex([
      collected('commands/git/save.md', '---\ndescription: Save it\n---\nSave: $ARGUMENTS'),
      collected('commands/fix.md', 'Fix $0 on $1'),
      collected('commands/tidy.md', 'Tidy'),
      collected('skills/tidy/SKILL.md', '---\ndescription: d\n---\nTidy.'),
    ]);
    expect(text(files, 'skills/git-save/SKILL.md')).toBe(
      '---\nname: git-save\ndescription: Save it\nmetadata:\n  from-command: git/save\n---\n\nSave: (the text given with this skill)\n',
    );
    expect(paths(files)).toEqual([
      'skills/git-save/SKILL.md',
      'skills/git-save/agents/openai.yaml',
      'skills/tidy/SKILL.md',
    ]);
    expect(partly).toContain('start it with $git-save');
    expect(partly).toContain('fix (command): not converted: it takes single arguments ($1)');
    expect(partly).toContain('tidy (command): not converted: there is another skill');
    // Back again it is the command it was.
    const back = fromCodex(files);
    expect(text(back.files, 'commands/git/save.md')).toBe(
      '---\ndescription: Save it\n---\n\nSave: $ARGUMENTS\n',
    );
  });

  it('an agent with a list of tools never comes along with more', () => {
    const agent = (name: string, more: string) =>
      collected(
        `agents/${name}.md`,
        `---\nname: ${name}\ndescription: d\n${more}---\nBe 'strict'.`,
      );
    const { files, partly } = toCodex([
      agent('free', 'maxTurns: 3\n'),
      agent('reader', 'tools: Read, Grep\n'),
      agent('quiet', 'disallowedTools: Bash\n'),
      agent('careful', 'disallowedTools: Bash, Edit\n'),
      agent('worker', ''),
    ]);
    expect(paths(files)).toEqual(['agents/free.toml', 'agents/quiet.toml']);
    expect(text(files, 'agents/free.toml')).toContain("'''\nBe 'strict'.\n'''");
    expect(toml(files, 'agents/quiet.toml')).toEqual({
      name: 'quiet',
      description: 'd',
      developer_instructions: "Be 'strict'.\n",
      features: { shell_tool: false },
    });
    expect(partly).toContain('reader (agent): not converted: Codex cannot limit an agent');
    expect(partly).toContain('careful (agent): not converted');
    expect(partly).toContain('worker (agent): Codex has an agent called worker');
    expect(partly).toContain('free (agent): left out: its limit of steps');
  });

  it('servers keep their keys where Codex takes them, and the rest is named', () => {
    const { files, partly } = toCodex([
      collectedJson('.agentnomad/claude.json', {
        mcpServers: {
          db: { command: 'db', args: ['-v'], env: { KEY: '${KEY}', MODE: 'ro', URL: 'x/${HOST}' } },
          web: {
            type: 'http',
            url: 'https://web/mcp',
            headers: {
              Authorization: 'Bearer ${TOKEN}',
              'X-A': '1',
              'X-B': '${B}',
              'X-C': 'c-${B}',
            },
            oauth: { clientId: 'id', callbackPort: 99, scopes: 'a b' },
          },
          argued: { command: 'x', args: ['--key', '${KEY}'] },
          placed: { type: 'http', url: 'https://${HOST}/mcp' },
          old: { type: 'sse', url: 'https://x' },
        },
      }),
      collectedJson('.agentnomad/env.json', {
        variables: { KEY: 'k', TOKEN: 't', B: 'b', HOST: 'h' },
      }),
    ]);
    expect(toml(files, 'config.toml')).toEqual({
      mcp_servers: {
        db: { command: 'db', args: ['-v'], env_vars: ['KEY', 'URL'], env: { MODE: 'ro' } },
        web: {
          url: 'https://web/mcp',
          bearer_token_env_var: 'TOKEN',
          http_headers: { 'X-A': '1' },
          env_http_headers: { 'X-B': 'B' },
          scopes: ['a', 'b'],
          oauth: { client_id: 'id', callback_port: 99 },
        },
      },
    });
    // Only the values Codex uses go with it.
    expect(json(files, '.agentnomad/env.json')).toEqual({
      variables: { KEY: 'k', TOKEN: 't', B: 'b' },
    });
    expect(partly).toContain('db: set URL yourself: Codex cannot make it from HOST');
    expect(partly).toContain('its header X-C is left out');
    expect(partly).toContain('argued: not converted: Codex cannot fill in KEY in a command');
    expect(partly).toContain('placed: not converted: Codex cannot fill in HOST in an address');
  });

  it('what asks or denies comes along or is named; what allows never does', () => {
    const { files, partly } = toCodex(
      [
        collectedJson('settings.json', {
          permissions: {
            allow: ['Bash(npm test)'],
            ask: ['Bash(git push *)', 'mcp__gh__merge'],
            deny: ['Bash(rm *)', 'Bash(curl * | sh)', 'Read(.env)', 'WebSearch', 'mcp__gh__drop'],
          },
        }),
      ],
      {
        saved: [
          collected('config.toml', '[mcp_servers.gh]\nurl = "https://gh"\n'),
          collected('rules/default.rules', 'prefix_rule(pattern=["rm"], decision="forbidden")\n'),
        ],
      },
    );
    expect(text(files, 'rules/converted.rules')).toBe(
      'prefix_rule(pattern = ["git", "push"], decision = "prompt")\n',
    );
    expect(toml(files, 'config.toml')).toEqual({
      web_search: 'disabled',
      mcp_servers: {
        gh: {
          url: 'https://gh',
          tools: { merge: { approval_mode: 'prompt' } },
          disabled_tools: ['drop'],
        },
      },
    });
    expect(partly).toContain('"allow" rules are left out');
    expect(partly).toContain('set "deny shell curl * | sh" yourself');
    expect(partly).toContain('set "deny read **/.env" yourself');
  });

  it('hooks come along with their scripts, and what would not work the same is said', () => {
    const { files, partly } = toCodex([
      collectedJson('settings.json', {
        statusLine: { type: 'command', command: '~/.claude/line.sh' },
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash|Read',
              hooks: [
                { type: 'command', command: 'python3 "$HOME/.claude/hooks/guard.py"', timeout: 5 },
              ],
            },
            { matcher: 'Edit', hooks: [{ type: 'command', command: '~/.claude/check.sh' }] },
            { matcher: 'Read', hooks: [{ type: 'command', command: 'x' }] },
          ],
          Notification: [{ hooks: [{ type: 'command', command: 'x' }] }],
          Stop: [
            {
              hooks: [
                { type: 'prompt', prompt: 'x' },
                { type: 'command', command: 'x', once: true },
              ],
            },
            { hooks: [{ type: 'command', command: 'cd $CLAUDE_PROJECT_DIR && x' }] },
          ],
        },
      }),
      collected('hooks/guard.py', 'g'),
      collected('check.sh', 'c'),
    ]);
    expect(json(files, 'hooks.json')).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command',
                command: 'python3 "{{HOME}}/.codex/hooks/guard.py"',
                timeout: 5,
              },
            ],
          },
          {
            matcher: 'Edit',
            hooks: [{ type: 'command', command: '{{HOME}}/.codex/hooks/check.sh' }],
          },
        ],
      },
    });
    expect(text(files, 'hooks/guard.py')).toBe('g');
    expect(text(files, 'hooks/check.sh')).toBe('c');
    for (const part of [
      'does not see Read there',
      '"Read" matches nothing there',
      'Codex the patch as text',
      'a Notification hook stays',
      'its setting once is not in both',
      'a variable only this agent sets',
      'the status line is a program',
    ])
      expect(partly).toContain(part);
  });

  it('a project’s hooks find their scripts from any folder of it, on Windows too', () => {
    const { files } = toCodex(
      [
        collectedJson('.claude/settings.json', {
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh now' },
                ],
              },
            ],
          },
        }),
        collected('.claude/hooks/a.sh', 'a'),
      ],
      { scope: 'project' },
    );
    expect(json(files, '.codex/hooks.json')).toEqual({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: '"$(git rev-parse --show-toplevel)"/.codex/hooks/a.sh now',
                commandWindows: '.codex/hooks/a.sh now',
              },
            ],
          },
        ],
      },
    });
    expect(paths(files)).toContain('.codex/hooks/a.sh');
    const back = fromCodex(files, { scope: 'project' });
    expect(json(back.files, '.claude/settings.json')).toEqual({
      hooks: {
        Stop: [
          {
            hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh now' }],
          },
        ],
      },
    });
  });

  it('keeps the hooks that are saved, wherever they are', () => {
    const stop = { hooks: [{ type: 'command', command: 'mine' }] };
    const source = [collectedJson('settings.json', { hooks: { Stop: [stop] } })];
    const inFile = toCodex(source, {
      saved: [
        collectedJson('hooks.json', { hooks: { Stop: [stop], SessionStart: [stop] } }),
        collected('hooks/x.sh', 'x'),
      ],
    });
    expect(json(inFile.files, 'hooks.json')).toEqual({
      hooks: { Stop: [stop], SessionStart: [stop] },
    });
    expect(text(inFile.files, 'hooks/x.sh')).toBe('x');
    const inConfig = toCodex(source, {
      saved: [collected('config.toml', '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "a"\n')],
    });
    expect(paths(inConfig.files)).toEqual(['config.toml']);
    expect(toml(inConfig.files, 'config.toml')).toEqual({
      hooks: { Stop: [{ hooks: [{ command: 'a' }] }, stop] },
    });
  });
});

describe('from Codex', () => {
  it('the instructions Codex reads, not the ones it passes over', () => {
    const files = [collected('AGENTS.md', 'base'), collected('AGENTS.override.md', 'now')];
    const read = fromCodex(files);
    expect(text(read.files, 'CLAUDE.md')).toBe('now');
    expect(read.stays).toContain('AGENTS.md (instructions): Codex reads AGENTS.override.md');
    const empty = fromCodex([collected('AGENTS.md', 'base'), collected('AGENTS.override.md', ' ')]);
    expect(text(empty.files, 'CLAUDE.md')).toBe('base');
  });

  it('skills, old prompts and agents', () => {
    const { files, stays, partly } = fromCodex([
      collected('skills/a/SKILL.md', '---\nname: a\ndescription: d\n---\nA'),
      collected('skills/a/agents/openai.yaml', 'policy:\n  allow_implicit_invocation: false\n'),
      collected('.agentnomad/home/.agents/skills/b/SKILL.md', '---\ndescription: d\n---\nB'),
      collected('prompts/fix.md', '---\ndescription: Fix\n---\nFix $1 in $2 for $$5: $ARGUMENTS'),
      collected('prompts/pr.md', 'Stage $FILES'),
      collected(
        'agents/team/rev.toml',
        'name = "rev"\ndescription = "Reviews"\nmodel = "m"\ndeveloper_instructions = """\nBe strict.\n"""\n',
      ),
      collected('config.toml', '[agents.lead]\ndescription = "x"\n'),
    ]);
    expect(text(files, 'skills/a/SKILL.md')).toBe(
      '---\ndisable-model-invocation: true\nname: a\ndescription: d\n---\nA',
    );
    expect(paths(files)).not.toContain('skills/a/agents/openai.yaml');
    expect(text(files, 'skills/b/SKILL.md')).toContain('B');
    expect(text(files, 'commands/fix.md')).toBe(
      '---\ndescription: Fix\n---\n\nFix $0 in $1 for \\$5: $ARGUMENTS\n',
    );
    expect(text(files, 'agents/rev.md')).toBe(
      '---\nname: rev\ndescription: Reviews\n---\n\nBe strict.\n',
    );
    expect(partly).toContain('rev (agent): left out: model');
    expect(stays).toContain('it takes arguments by name (FILES)');
    expect(stays).toContain('lead (agent): it is defined in config.toml');
  });

  it('servers, with keys as the others write them', () => {
    const source = [
      collected(
        'config.toml',
        `[mcp_servers.db]
command = "db"
args = ["-v"]
env_vars = ["KEY"]
startup_timeout_sec = 20
[mcp_servers.db.env]
MODE = "ro"
[mcp_servers.web]
url = "https://web"
bearer_token_env_var = "TOKEN"
env_http_headers = { X-B = "B" }
scopes = ["a", "b"]
[mcp_servers.off]
url = "https://off"
enabled = false
`,
      ),
    ];
    const claude = fromCodex(source);
    expect(json(claude.files, '.agentnomad/claude.json')).toEqual({
      mcpServers: {
        db: { type: 'stdio', command: 'db', args: ['-v'], env: { MODE: 'ro', KEY: '${KEY}' } },
        web: {
          type: 'http',
          url: 'https://web',
          headers: { 'X-B': '${B}', Authorization: 'Bearer ${TOKEN}' },
          oauth: { scopes: 'a b' },
        },
      },
    });
    expect(claude.partly).toContain('db: left out: startup_timeout_sec');
    expect(claude.stays).toContain('off: it is turned off');
    const opencode = fromCodex(source, { to: OPENCODE });
    expect(json(opencode.files, 'opencode.json')).toMatchObject({
      mcp: { servers: { db: { type: 'local', environment: { KEY: '{env:KEY}' } } } },
    });
  });

  it('rules for commands, and a read-only setup that stays one', () => {
    const files = [
      collected(
        'rules/default.rules',
        `# mine
prefix_rule(
    pattern = ["gh", ["pr", "issue"], "view"],
    decision = "prompt",
    justification = "ask",
    match = ["gh pr view 1"],
)
prefix_rule(pattern=["rm"], decision="forbidden")
prefix_rule(pattern=["git", "status"])
prefix_rule(pattern=["echo", "a b"], decision="forbidden")
`,
      ),
      collected('rules/clever.rules', 'for x in ["a"]:\n  prefix_rule(pattern=[x])\n'),
      collected('config.toml', 'sandbox_mode = "read-only"\nweb_search = "disabled"\n'),
    ];
    const claude = fromCodex(files);
    expect(json(claude.files, 'settings.json')).toEqual({
      permissions: {
        allow: ['Bash(git status *)'],
        ask: ['Bash(gh pr view *)', 'Bash(gh issue view *)', 'Bash'],
        deny: ['Bash(rm *)', 'Edit', 'Write', 'WebSearch'],
      },
    });
    expect(claude.partly).toContain('set the rule for ["echo","a b"] yourself there');
    expect(claude.partly).toContain('clever (rules): its rules are more than a plain list');
    expect(claude.partly).toContain('only Codex has a sandbox');
    const opencode = fromCodex(files, { to: OPENCODE });
    const { permissions } = json(opencode.files, 'opencode.json') as { permissions: unknown[] };
    expect(permissions).toContainEqual({ action: 'edit', resource: '*', effect: 'deny' });
    expect(permissions).toContainEqual({ action: 'shell', resource: 'rm *', effect: 'deny' });
  });

  it('names what only Codex has', () => {
    const { files, stays } = fromCodex([
      collected(
        'config.toml',
        'model = "m"\nsandbox_mode = "workspace-write"\napproval_policy = "never"\nnotify = ["x"]\n[tui]\ntheme = "a"\n[plugins."a@b"]\nenabled = true\n',
      ),
      collected('fast.config.toml', 'model = "m"\n'),
      collected('memories/a.md', 'x'),
    ]);
    expect(files).toEqual([]);
    for (const part of [
      'model: agents name models differently',
      'sandbox_mode: only Codex has a sandbox',
      'approval_policy: set there yourself',
      'fast (profile): only Codex has profiles',
      'a@b: plugins are written for one agent',
      'Memory (what Codex learned): memory is what Codex learned',
    ])
      expect(stays).toContain(part);
  });

  it('hooks to OpenCode are named, as they are plugins there', () => {
    const { files, stays } = fromCodex(
      [collectedJson('hooks.json', { hooks: { Stop: [{ hooks: [{ command: 'a' }] }] } })],
      { to: OPENCODE },
    );
    expect(files).toEqual([]);
    expect(stays).toContain('in OpenCode a hook is a plugin');
  });
});
