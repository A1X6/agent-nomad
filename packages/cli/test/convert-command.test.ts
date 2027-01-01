import { join } from 'node:path';

import { createGzipBundleCodec } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import {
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
  createClaudeCodeAdapter,
  createCodexAdapter,
  createConvertCommand,
  createNoTerminalPrompter,
  createOpencodeAdapter,
  createPullCommand,
  createPushCommand,
  createSetupCommands,
  type ConvertOptions,
  type PullOptions,
  type PushOptions,
} from '../src/index.ts';

/* `convert` on a pretend account: saved copies change, and no file on the PC does. */

useDataKey();

let root: string;
useTempDir('agentnomad-convert-', (dir) => (root = dir));

function pc(name: string, server: ReturnType<typeof fakeBundleServer>, codex = false) {
  const home = join(root, name);
  const cwd = join(home, 'code', 'app');
  const options = { env: { PATH: '' }, homedir: home, platform: process.platform };
  const installed = (baseDir: string) => ({
    detect: () => Promise.resolve({ installed: true, baseDir, version: '1.0.0' }),
  });
  const adapters = [
    { ...createClaudeCodeAdapter(options), detector: installed(join(home, '.claude')) },
    {
      ...createOpencodeAdapter({ ...options, managedDir: join(root, 'none') }),
      detector: installed(join(home, '.config', 'opencode')),
    },
    ...(codex
      ? [{ ...createCodexAdapter(options), detector: installed(join(home, '.codex')) }]
      : []),
  ];
  const lines: string[] = [];
  const deps = (answers: unknown[] | null) => {
    const script = scriptedPrompter(answers ?? []);
    const { reporter, lines: said } = recordingReporter();
    return {
      script,
      said,
      all: {
        prompter: answers === null ? createNoTerminalPrompter() : script.prompter,
        reporter,
        registry: () => createAgentRegistry(adapters),
        secrets: () => Promise.resolve(loggedInStore()),
        api: () => server.api,
        crypto: () => Promise.resolve(crypto),
        codec: createGzipBundleCodec(),
        localState: () => localStateIn(home),
        envWriter: () => fakeEnvWriter().writer,
        env: {},
        cwd,
        homedir: home,
        platform: process.platform,
      },
    };
  };
  type All = ReturnType<typeof deps>['all'];
  const run = async (answers: unknown[] | null, use: (all: All) => Promise<void>) => {
    const { script, said, all } = deps(answers);
    try {
      await use(all);
    } finally {
      lines.push(...said);
    }
    expect(script.left).toEqual([]);
    return said.join('\n');
  };
  return {
    home,
    cwd,
    write: (path: string, content: string) =>
      writeTestFile(join(home, ...path.split('/')), content),
    push: (options: Partial<PushOptions> = {}) =>
      run(null, (all) => createPushCommand(all).push({ global: true, yes: true, ...options })),
    pull: (options: Partial<PullOptions> = {}) =>
      run(null, (all) =>
        createPullCommand(all).pull({ global: true, yes: true, allowCommands: true, ...options }),
      ),
    convert: (options: Partial<ConvertOptions> = {}, answers: unknown[] | null = null) =>
      run(answers, (all) =>
        createConvertCommand(all).convert({ global: false, yes: answers === null, ...options }),
      ),
    list: () => run(null, (all) => createSetupCommands(all).list({ items: true })),
  };
}

const TO_OPENCODE = { from: 'claude-code', to: 'opencode' } as const;
const TO_CLAUDE = { from: 'opencode', to: 'claude-code' } as const;

describe('convert', () => {
  it('makes an OpenCode setup of a Claude Code one, and touches no file here', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/CLAUDE.md', 'Be brief.');
    await one.write('.claude/skills/review/SKILL.md', 'Review.');
    await one.write('.claude/keybindings.json', '{}');
    await one.push({ agents: ['claude-code'] });
    const said = await one.convert(TO_OPENCODE);
    expect(said).toContain('Claude Code global setup → OpenCode global setup');
    expect(said).toContain('Added: ');
    expect(said).toContain('Keyboard shortcuts: every agent has its own format');
    expect(said).toContain('agentnomad pull --agent opencode');
    expect(said).toContain('OpenCode runs commands and changes files without asking');
    expect(await exists(join(one.home, '.config', 'opencode'))).toBe(false);

    const two = pc('two', server);
    await two.pull({ agents: ['opencode'] });
    expect(await readText(join(two.home, '.config', 'opencode', 'AGENTS.md'))).toBe('Be brief.');
    expect(await exists(join(two.home, '.claude', 'CLAUDE.md'))).toBe(false);
    // Both are saved, each on its own.
    await two.pull({ agents: ['claude-code'] });
    expect(await readText(join(two.home, '.claude', 'CLAUDE.md'))).toBe('Be brief.');
  });

  it('keeps what only the other agent has, and asks about what differs', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/CLAUDE.md', 'From Claude.');
    await one.write('.claude/skills/both/SKILL.md', 'Claude skill.');
    await one.write('.claude/skills/fresh/SKILL.md', 'Fresh.');
    await one.write('.config/opencode/AGENTS.md', 'From OpenCode.');
    await one.write('.config/opencode/skills/both/SKILL.md', 'OpenCode skill.');
    await one.write('.config/opencode/opencode.jsonc', '{ // mine\n  "username": "me"\n}\n');
    await one.push();

    const left = await one.convert(TO_OPENCODE);
    expect(left).toContain('Different, left as they are saved (--overwrite replaces them)');
    const asked = await one.convert(TO_OPENCODE, [['skills/both'], true]);
    expect(asked).toContain('Updated: both');

    const two = pc('two', server);
    await two.pull({ agents: ['opencode'] });
    const file = (...parts: string[]) => readText(join(two.home, '.config', 'opencode', ...parts));
    expect(await file('AGENTS.md')).toBe('From OpenCode.');
    expect(await file('skills', 'both', 'SKILL.md')).toBe('Claude skill.');
    expect(await file('skills', 'fresh', 'SKILL.md')).toBe('Fresh.');
    expect(await file('opencode.jsonc')).toBe('{ // mine\n  "username": "me"\n}\n');

    await one.convert({ ...TO_OPENCODE, conflict: 'overwrite' });
    await two.pull({ agents: ['opencode'], conflict: 'overwrite' });
    expect(await file('AGENTS.md')).toBe('From Claude.');
    expect(await one.convert(TO_OPENCODE)).toContain('already has all of it');
  });

  it('adds to lists without asking, and keeps comments', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/settings.json', '{"permissions":{"deny":["WebSearch"]}}');
    await one.write(
      '.config/opencode/opencode.jsonc',
      '{\n  // careful\n  "permissions": [{ "action": "shell", "resource": "rm *", "effect": "deny" }]\n}\n',
    );
    await one.push();
    expect(await one.convert(TO_OPENCODE)).not.toContain('Different');
    const two = pc('two', server);
    await two.pull({ agents: ['opencode'] });
    const text = await readText(join(two.home, '.config', 'opencode', 'opencode.jsonc'));
    expect(text).toContain('// careful');
    expect(text).toContain('rm *');
    expect(text).toContain('websearch');
  });

  it('there and back finds nothing to change', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/CLAUDE.md', 'C');
    await one.write('.claude/rules/a.md', 'A');
    await one.write(
      '.claude/commands/x.md',
      '---\ndescription: "d"\nmodel: opus\n---\nFix $0 on $1.',
    );
    await one.write(
      '.claude/agents/r.md',
      '---\nname: r\ndescription: d\ntools: Read,Bash\n---\nR',
    );
    await one.write(
      '.claude/settings.json',
      '{"permissions":{"ask":["Bash(git push *)"],"deny":["Read(.env)","Read(secrets/**)"]}}',
    );
    await one.push({ agents: ['claude-code'] });
    await one.convert(TO_OPENCODE);
    const back = await one.convert(TO_CLAUDE);
    expect(back).toContain('already has all of it');
    expect(back).not.toContain('Different');
  });

  it('one thing, by its name, and a project', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('code/app/AGENTS.md', 'Project.');
    await one.write('code/app/.opencode/commands/ship.md', 'Ship $1 to $2.');
    await one.push({ agents: ['opencode'], global: false, project: 'app' });
    await one.convert({ ...TO_CLAUDE, project: 'app', only: ['commands/ship.md'] });
    const list = await one.list();
    expect(list).toContain('commands/ship');
    expect(list.slice(list.indexOf('Claude Code'))).not.toContain(
      'instructions/AGENTS.md  AGENTS.md (instructions)\n        x',
    );
    const two = pc('two', server);
    await two.pull({ agents: ['claude-code'], global: false, project: 'app' });
    expect(await readText(join(two.cwd, '.claude', 'commands', 'ship.md'))).toBe(
      'Ship $0 to $1.\n',
    );
    expect(await exists(join(two.cwd, 'AGENTS.md'))).toBe(false);
    await expect(
      one.convert({ ...TO_CLAUDE, project: 'app', only: ['commands/shp'] }),
    ).rejects.toThrow('commands/ship');
  });

  it('asks which way and which setups, and a no saves nothing', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/CLAUDE.md', 'G');
    await one.write('code/app/CLAUDE.md', 'P');
    await one.push({ agents: ['claude-code'], project: 'app' });
    const no = await one.convert({}, [(keys: readonly string[]) => keys, false]);
    expect(no).toContain('Nothing was saved.');
    const yes = await one.convert({}, [(keys: readonly string[]) => keys, true]);
    // The global setup first, as everywhere.
    expect(yes.indexOf('Saved the OpenCode global setup')).toBeGreaterThan(-1);
    expect(yes.indexOf('Saved the OpenCode project "app"')).toBeGreaterThan(
      yes.indexOf('Saved the OpenCode global setup'),
    );
  });

  it('a push from this PC does not silently replace the converted copy', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/CLAUDE.md', 'C');
    await one.write('.config/opencode/AGENTS.md', 'O');
    await one.push();
    await one.convert({ ...TO_OPENCODE, conflict: 'overwrite' });
    await expect(one.push({ agents: ['opencode'] })).rejects.toThrow('a newer copy exists');
  });

  it('says what is wrong with the agents or setups named', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await expect(one.convert()).rejects.toThrow('No saved setup to convert');
    await one.write('.claude/CLAUDE.md', 'C');
    await one.push({ agents: ['claude-code'] });
    await expect(one.convert({ from: 'codex', to: 'opencode' })).rejects.toThrow(
      'cannot be converted',
    );
    await expect(one.convert({ from: 'opencode', to: 'opencode' })).rejects.toThrow(
      'two different',
    );
    await expect(one.convert(TO_CLAUDE)).rejects.toThrow('No saved OpenCode setup');
    await expect(one.convert({ ...TO_OPENCODE, project: 'x' })).rejects.toThrow('project "x"');
  });
});

describe('convert, again after the first setup changed', () => {
  const settings = (permissions: unknown) => JSON.stringify({ permissions });
  const AGENT = '---\nname: dev\ndescription: d\ntools: Bash, Read\n---\nWork.';

  it('a new denial reaches the agents of OpenCode too, without a question', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/agents/dev.md', AGENT);
    await one.write('.claude/settings.json', settings({ deny: ['Bash(rm *)'] }));
    await one.push({ agents: ['claude-code'] });
    await one.convert(TO_OPENCODE);
    await one.write(
      '.claude/settings.json',
      settings({ ask: ['Bash(git push *)'], deny: ['Bash(rm *)', 'Bash(curl *)'] }),
    );
    await one.push({ agents: ['claude-code'] });
    expect(await one.convert(TO_OPENCODE)).not.toContain('left as they are saved');
    const two = pc('two', server);
    await two.pull({ agents: ['opencode'] });
    const agent = await readText(join(two.home, '.config', 'opencode', 'agents', 'dev.md'));
    for (const rule of ['git push *', 'rm *', 'curl *']) expect(agent).toContain(rule);
    expect(await one.convert(TO_OPENCODE)).toContain('already has all of it');
  });

  it('an agent changed by hand is asked about, never left without the new denial in silence', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server);
    await one.write('.claude/agents/dev.md', AGENT);
    await one.write('.claude/settings.json', settings({ deny: ['Bash(rm *)'] }));
    await one.push({ agents: ['claude-code'] });
    await one.convert(TO_OPENCODE);
    const two = pc('two', server);
    await two.pull({ agents: ['opencode'] });
    const path = join(two.home, '.config', 'opencode', 'agents', 'dev.md');
    await two.write(
      '.config/opencode/agents/dev.md',
      (await readText(path)).replace('Work.', 'Mine.'),
    );
    await two.push({ agents: ['opencode'] });
    await one.write('.claude/settings.json', settings({ deny: ['Bash(rm *)', 'Bash(curl *)'] }));
    await one.push({ agents: ['claude-code'] });
    expect(await one.convert(TO_OPENCODE)).toContain('left as they are saved');
  });

  it('hooks are there once after there and back', async () => {
    const server = fakeBundleServer();
    const one = pc('one', server, true);
    const hook = { type: 'command', command: '"$HOME/.claude/hooks/a.sh" x', timeout: 5 };
    await one.write(
      '.claude/settings.json',
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] } }),
    );
    await one.write('.claude/hooks/a.sh', 'echo');
    await one.push({ agents: ['claude-code'] });
    await one.convert({ from: 'claude-code', to: 'codex' });
    const back = await one.convert({ from: 'codex', to: 'claude-code' });
    expect(back).toContain('already has all of it');
  });
});
