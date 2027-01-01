import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { GLOBAL_SCOPE_KEY } from '@agentnomad/contracts';
import { createGzipBundleCodec } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import { claudeCodeAdapter } from './claude-code-project-fixtures.ts';
import {
  collected,
  crypto,
  dataKey,
  exists,
  fakeBundleServer,
  fakeEnvWriter,
  localStateIn,
  loggedInStore,
  readJson,
  readText,
  recordingReporter,
  revisionOn,
  scriptedPrompter,
  useDataKey,
  useTempDir,
  writeTestFile,
} from './fakes.ts';
import {
  compareSetups,
  createAgentRegistry,
  createNoTerminalPrompter,
  createPullCommand,
  createPushCommand,
  createSetupCommands,
  downloadSetup,
  planThings,
  rawFiles,
  splitSetup,
  UnknownItemsError,
  type AgentAdapter,
  type Prompter,
  type PullOptions,
  type PushOptions,
} from '../src/index.ts';
import type { SetupItem } from '../src/agents/adapter.ts';

/*
 * Adding, updating and removing single things of a saved setup, with the real Claude Code
 * adapter on real folders of two PCs and one server.
 */

useDataKey();

let root: string;
useTempDir('agentnomad-things-', (dir) => (root = dir));

const SUMMARY = /^(Upload|Restore) .* now\?/;

function pc(name: string, server: ReturnType<typeof fakeBundleServer>, env = {}) {
  const home = join(root, name, 'home');
  const base = join(home, '.claude');
  const adapter: AgentAdapter = {
    ...claudeCodeAdapter(home),
    detector: {
      detect: () => Promise.resolve({ installed: true, baseDir: base, version: '2.1.358' }),
    },
  };
  const deps = (
    prompter: Prompter,
    reporter: ReturnType<typeof recordingReporter>['reporter'],
  ) => ({
    prompter,
    reporter,
    registry: () => createAgentRegistry([adapter]),
    secrets: () => Promise.resolve(loggedInStore()),
    api: () => server.api,
    crypto: () => Promise.resolve(crypto),
    codec: createGzipBundleCodec(),
    localState: () => localStateIn(home),
    envWriter: () => fakeEnvWriter().writer,
    env,
    cwd: join(root, name, 'work'),
    homedir: home,
    platform: process.platform,
  });
  const run = async <T>(
    answers: unknown[],
    use: (all: ReturnType<typeof deps>) => Promise<T>,
    prompter?: Prompter,
  ) => {
    const script = scriptedPrompter(answers, { question: SUMMARY, answer: true });
    const { reporter, lines } = recordingReporter();
    await use(deps(prompter ?? script.prompter, reporter));
    expect(script.left).toEqual([]);
    return { ...script, lines };
  };
  return {
    home,
    base,
    file: (...parts: string[]) => join(base, ...parts),
    write: (path: string, content: string) =>
      writeTestFile(join(base, ...path.split('/')), content),
    writeJson: (path: string, value: unknown) =>
      writeTestFile(join(base, ...path.split('/')), JSON.stringify(value)),
    servers: (mcpServers: unknown) =>
      writeTestFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: 'me', mcpServers })),
    push: (answers: unknown[], options: Partial<PushOptions> = {}, prompter?: Prompter) =>
      run(
        answers,
        (all) => createPushCommand(all).push({ global: true, yes: false, ...options }),
        prompter,
      ),
    pull: (answers: unknown[], options: Partial<PullOptions> = {}, prompter?: Prompter) =>
      run(
        answers,
        (all) => createPullCommand(all).pull({ global: true, yes: false, ...options }),
        prompter,
      ),
    list: () => run([], (all) => createSetupCommands(all).list({ items: true })),
  };
}

/** The ids and files of what the server holds. */
async function savedOn(server: ReturnType<typeof fakeBundleServer>) {
  const { bundle } = await downloadSetup(
    { agent: 'claude-code', scopeKey: GLOBAL_SCOPE_KEY, projectName: null },
    { api: server.api, crypto, codec: createGzipBundleCodec(), dataKey },
  );
  const rules = claudeCodeAdapter(root).items;
  if (rules === undefined) throw new Error('no items');
  const { items } = splitSetup(rules, rawFiles(bundle.files));
  return {
    ids: items.map((item) => item.id).sort(),
    text: (path: string) => bundle.files.find((file) => file.path === path)?.content,
    sourceOs: bundle.sourceOs,
  };
}

/** A laptop with a small setup, saved once. */
async function laptop() {
  const server = fakeBundleServer();
  const one = pc('laptop', server);
  await one.writeJson('settings.json', { model: 'opus', theme: 'dark' });
  await one.write('CLAUDE.md', 'old rules');
  await one.write('skills/review/SKILL.md', 'review v1');
  await one.write('skills/deploy/SKILL.md', 'deploy');
  await one.servers({ github: { command: 'gh-mcp' }, docs: { command: 'docs' } });
  await one.push([], { yes: true });
  const ids = [
    'instructions/CLAUDE.md',
    'mcp/docs',
    'mcp/github',
    'settings/model',
    'settings/theme',
    'skills/deploy',
    'skills/review',
  ];
  expect((await savedOn(server)).ids).toEqual(ids);
  return { server, one, ids };
}

const add = (id: string) => (initial: readonly string[]) => [...initial, id];
const drop =
  (...ids: string[]) =>
  (initial: readonly string[]) =>
    initial.filter((id) => !ids.includes(id));

describe('push, choosing single things', () => {
  it('ticks everything but private things the first time, and never sends an unticked one', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    await one.write('CLAUDE.md', 'rules');
    await one.write('agent-memory/tester/MEMORY.md', 'private note');
    const run = await one.push(['choose', (initial: readonly string[]) => initial]);
    expect(run.lists[0]?.initial).toEqual(['instructions/CLAUDE.md']);
    expect(run.lists[0]?.groups.map((group) => group.label)).toEqual([
      'Basics',
      'Private (memory, keys, plugin data)',
    ]);
    expect((await savedOn(server)).ids).toEqual(['instructions/CLAUDE.md']);
  });

  it('names every private thing in the summary, however many others go in', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    for (let i = 0; i < 20; i++) await one.write(`skills/skill-${String(i)}/SKILL.md`, 'text');
    for (let i = 0; i < 20; i++) await one.write(`agent-memory/helper-${String(i)}/MEMORY.md`, 'x');
    const memories = Array.from({ length: 20 }, (_, i) => `memory/agent/helper-${String(i)}`);
    const run = await one.push([
      'choose',
      (initial: readonly string[]) => [...initial, ...memories],
    ]);
    const line = run.lines.join('\n').match(/Private, added or updated: .*/)?.[0];
    for (let i = 0; i < 20; i++) expect(line).toContain(`Memory of the helper-${String(i)} agent`);
  });

  it('adds one thing: only it is new, a changed one stays as saved when unticked', async () => {
    const { server, one, ids } = await laptop();
    await one.write('skills/notes/SKILL.md', 'notes');
    await one.write('CLAUDE.md', 'half-finished rules');
    const run = await one.push([
      'choose',
      (initial: readonly string[]) => [...drop('instructions/CLAUDE.md')(initial), 'skills/notes'],
      'keep',
    ]);
    const labels = run.lists[0]?.groups.flatMap((group) => group.choices.map((each) => each.label));
    expect(labels).toContain('notes [new]');
    expect(labels).toContain('CLAUDE.md (instructions) [changed here]');
    expect(run.lists[0]?.initial).not.toContain('skills/notes');
    const saved = await savedOn(server);
    expect(saved.ids).toEqual([...ids, 'skills/notes'].sort());
    expect(saved.text('CLAUDE.md')).toBe('old rules');
    expect(run.lines.join('\n')).toContain('Added: notes');
  });

  it('removes one thing from the saved copy and leaves this PC alone', async () => {
    const { server, one, ids } = await laptop();
    await one.push(['choose', drop('mcp/github'), 'remove']);
    expect((await savedOn(server)).ids).toEqual(ids.filter((id) => id !== 'mcp/github'));
    expect(await readText(join(one.home, '.claude.json'))).toContain('gh-mcp');
  });

  it('of two unticked things, removes the chosen one and keeps the other', async () => {
    const { server, one, ids } = await laptop();
    await one.push(['choose', drop('skills/review', 'skills/deploy'), 'each', ['skills/deploy']]);
    expect((await savedOn(server)).ids).toEqual(ids.filter((id) => id !== 'skills/deploy'));
  });

  it('uploads nothing when the choice is what is saved already', async () => {
    const { server, one } = await laptop();
    const run = await one.push(['choose', (initial: readonly string[]) => initial]);
    expect(run.lines.join('\n')).toContain('already holds exactly that');
    expect(revisionOn(server, GLOBAL_SCOPE_KEY)).toBe(1);
  });

  it('never leaves an empty saved copy', async () => {
    const { server, one } = await laptop();
    await expect(one.push(['choose', [], 'remove'])).rejects.toThrow('nothing would be left');
    expect(revisionOn(server, GLOBAL_SCOPE_KEY)).toBe(1);
  });

  it('saves one environment value when it is ticked, never showing it', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server, { GITHUB_TOKEN: 'top-secret', DOCS_KEY: 'other-secret' });
    await one.servers({ a: { command: 'x', env: { T: '${GITHUB_TOKEN}', D: '${DOCS_KEY}' } } });
    const run = await one.push(['choose', add('env/GITHUB_TOKEN')]);
    expect(run.lists[0]?.initial).toEqual(['mcp/a']);
    expect((await savedOn(server)).ids).toEqual(['env/GITHUB_TOKEN', 'mcp/a']);
    expect(JSON.stringify([run.lines, run.lists])).not.toContain('secret');
  });
});

describe('push --only and --remove', () => {
  it('updates one thing without questions, also without a terminal', async () => {
    const { server, one, ids } = await laptop();
    await one.write('skills/review/SKILL.md', 'review v2');
    await one.write('CLAUDE.md', 'new rules');
    await one.push([], { only: ['skills/review'] }, createNoTerminalPrompter());
    const saved = await savedOn(server);
    expect(saved.ids).toEqual(ids);
    expect(saved.text('skills/review/SKILL.md')).toBe('review v2');
    expect(saved.text('CLAUDE.md')).toBe('old rules');
  });

  it('takes a group by its name, and removes in the same run', async () => {
    const { server, one, ids } = await laptop();
    await one.write('skills/notes/SKILL.md', 'notes');
    await one.push([], { only: ['skills'], remove: ['mcp/docs', 'skills/deploy'] });
    expect((await savedOn(server)).ids).toEqual(
      [...ids.filter((id) => id !== 'mcp/docs' && id !== 'skills/deploy'), 'skills/notes'].sort(),
    );
  });

  it('keeps what another PC saved meanwhile, without asking about the newer copy', async () => {
    const { server, one, ids } = await laptop();
    const two = pc('desktop', server);
    await two.write('skills/from-desktop/SKILL.md', 'desktop');
    await two.push([], { only: ['skills/from-desktop'] });
    await one.write('skills/notes/SKILL.md', 'notes');
    await one.push([], { only: ['skills/notes'], yes: true });
    expect((await savedOn(server)).ids).toEqual(
      [...ids, 'skills/from-desktop', 'skills/notes'].sort(),
    );
  });

  it('a name that is nowhere changes nothing and lists the names there are', async () => {
    const { server, one } = await laptop();
    const wrong = one.push([], { only: ['skills/reviw'] });
    await expect(wrong).rejects.toBeInstanceOf(UnknownItemsError);
    await expect(wrong).rejects.toThrow('skills/review');
    await one.write('skills/notes/SKILL.md', 'not saved yet');
    await expect(one.push([], { remove: ['skills/notes'] })).rejects.toThrow('--remove');
    expect(revisionOn(server, GLOBAL_SCOPE_KEY)).toBe(1);
  });
});

describe('a newer saved copy', () => {
  it('starts differing things unticked, so it is not replaced by accident', async () => {
    const { server, one } = await laptop();
    const two = pc('desktop', server);
    await two.write('CLAUDE.md', 'newer rules');
    await two.push([], { only: ['instructions/CLAUDE.md'] });
    await one.write('skills/notes/SKILL.md', 'notes');
    const run = await one.push(['choose', add('skills/notes'), 'keep']);
    expect(run.lists[0]?.initial).not.toContain('instructions/CLAUDE.md');
    expect(run.lines.join('\n')).toContain('saved from another PC');
    expect((await savedOn(server)).text('CLAUDE.md')).toBe('newer rules');
  });
});

describe('pull, choosing single things', () => {
  it('restores one skill and writes nothing else', async () => {
    const { server } = await laptop();
    const two = pc('desktop', server);
    await two.pull([], { only: ['skills/review'] });
    expect(await readText(two.file('skills', 'review', 'SKILL.md'))).toBe('review v1');
    for (const path of ['CLAUDE.md', 'settings.json', 'skills/deploy'])
      expect({ path, there: await exists(two.file(...path.split('/'))) }).toEqual({
        path,
        there: false,
      });
  });

  it('--overwrite of one setting keeps the other settings of this PC', async () => {
    const { server } = await laptop();
    const two = pc('desktop', server);
    await two.writeJson('settings.json', { model: 'haiku', theme: 'light', language: 'arabic' });
    await two.pull([], { only: ['settings/theme'], conflict: 'overwrite' });
    expect(await readJson(two.file('settings.json'))).toEqual({
      model: 'haiku',
      theme: 'dark',
      language: 'arabic',
    });
  });

  it('--overwrite of every saved part of a file keeps what only this PC has in it', async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    await one.writeJson('settings.json', { theme: 'dark' });
    await one.push([], { yes: true });
    const two = pc('desktop', server);
    await two.writeJson('settings.json', { theme: 'light', language: 'arabic' });
    await two.pull([], { only: ['look'], conflict: 'overwrite' });
    expect(await readJson(two.file('settings.json'))).toEqual({
      theme: 'dark',
      language: 'arabic',
    });
  });

  it('adds one MCP server after the usual yes, and not the other', async () => {
    const { server } = await laptop();
    const two = pc('desktop', server);
    await two.servers({ mine: { command: 'mine' } });
    const run = await two.pull(['choose', ['mcp/docs'], true, 'merge']);
    expect(run.lines.join('\n')).not.toContain('gh-mcp');
    expect(await readJson(join(two.home, '.claude.json'))).toEqual({
      oauthAccount: 'me',
      mcpServers: { mine: { command: 'mine' }, docs: { command: 'docs' } },
    });
  });

  it('picking nothing writes nothing', async () => {
    const { server } = await laptop();
    const two = pc('desktop', server);
    const run = await two.pull(['choose', []]);
    expect(run.lines.join('\n')).toContain('Nothing was picked');
    expect(await exists(two.file('CLAUDE.md'))).toBe(false);
  });

  it('without a terminal it restores everything, as before', async () => {
    const { server } = await laptop();
    const two = pc('desktop', server);
    await two.pull([], { conflict: 'merge', allowCommands: true }, createNoTerminalPrompter());
    expect(await readText(two.file('CLAUDE.md'))).toBe('old rules');
  });
});

describe('what a PC left out of its pull', () => {
  it('keeps its saved copy when that PC pushes everything, and is unticked next time', async () => {
    const { server, one, ids } = await laptop();
    const two = pc('desktop', server);
    await two.pull(['choose', drop('mcp/docs', 'mcp/github', 'skills/deploy')]);
    await two.write('skills/notes/SKILL.md', 'notes');
    const run = await two.push([], { yes: true });
    expect((await savedOn(server)).ids).toEqual([...ids, 'skills/notes'].sort());
    expect(run.lines.join('\n')).toMatch(/Kept as saved, .*deploy/);

    // Still so after that push, and the next list starts without them.
    await two.push([], { yes: true });
    expect((await savedOn(server)).ids).toEqual([...ids, 'skills/notes'].sort());
    await one.write('CLAUDE.md', 'newest');
    await one.push([], { only: ['instructions/CLAUDE.md'] });
    const next = await two.pull(['choose', (initial: readonly string[]) => initial, 'overwrite']);
    expect(next.lists[0]?.initial).not.toContain('skills/deploy');
    expect(await exists(two.file('skills', 'deploy'))).toBe(false);
  });

  it('a thing deleted here still leaves the saved copy on a push of everything', async () => {
    const { server, one, ids } = await laptop();
    await rm(one.file('skills', 'deploy'), { recursive: true });
    await one.push([], { yes: true });
    expect((await savedOn(server)).ids).toEqual(ids.filter((id) => id !== 'skills/deploy'));
  });
});

describe('the OS a saved copy names (pull says when its hooks likely do not run)', () => {
  const thing = (id: string, osSpecific = false): SetupItem => ({
    id,
    group: 'basics',
    label: id,
    files: [collected(id, id)],
    ...(osSpecific && { osSpecific: true }),
  });
  const copyOf = (items: SetupItem[]) => ({ items, files: items.flatMap((item) => item.files) });
  const here = copyOf([thing('hooks', true), thing('a')]);
  const saved = { ...copyOf([thing('hooks', true)]), sourceOs: 'darwin' as const };
  const plan = (take: string[], keep: string[]) =>
    planThings({
      groups: [],
      here,
      saved,
      listed: compareSetups([], here, saved),
      selection: { take: new Set(take), keep: new Set(keep), remove: new Set() },
      leftOutBefore: new Set(),
      os: 'win32',
    }).sourceOs;

  it('is the one its hooks come from', () => {
    expect(plan(['a'], ['hooks'])).toBe('darwin');
    expect(plan(['a', 'hooks'], [])).toBe('win32');
  });
});

describe('list --items', () => {
  it('shows every saved thing by group, with the name --only takes', async () => {
    const { one } = await laptop();
    const text = (await one.list()).lines.join('\n');
    expect(text).toContain('Skills & agents  (skills)');
    expect(text).toMatch(/skills\/review +review/);
    expect(text).toMatch(/mcp\/github +github/);
    expect(await readFile(one.file('CLAUDE.md'), 'utf8')).toBe('old rules');
  });
});

// Several pushes and pulls each, which a busy PC needs more time for.
describe('a file that differs here, and the pushes after it', { timeout: 30_000 }, () => {
  const YES = { yes: true, global: true } as const;

  it('yours stays beside the saved one, once, and a push that asks nothing does not undo it', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('one', server), pc('two', server)];
    await one.write('CLAUDE.md', 'old');
    await one.push([], YES);
    await two.pull([], YES);
    await one.write('CLAUDE.md', 'new');
    await one.push([], YES);
    const first = await two.pull([], YES);
    expect(first.lines.join('\n')).toContain('Different here, so yours stays: CLAUDE.md');
    await two.pull([], YES);
    const names = await readdir(two.base);
    expect(names.filter((name) => name.includes('agentnomad-incoming'))).toHaveLength(1);
    await expect(two.push([], YES)).rejects.toThrow('did not restore everything');
    await two.pull([], { ...YES, conflict: 'overwrite' });
    expect(await readText(join(two.base, 'CLAUDE.md'))).toBe('new');
    await two.push([], YES);
  });

  it('your own edit at the same revision can be pushed, and so can two that were put together', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('one', server), pc('two', server)];
    await one.write('CLAUDE.md', 'old');
    await one.push([], YES);
    await two.pull([], YES);
    await two.write('CLAUDE.md', 'mine');
    await two.pull([], YES);
    await two.push([], YES);

    await one.pull([], { ...YES, conflict: 'overwrite' });
    await one.write('CLAUDE.md', 'theirs');
    await one.push([], YES);
    await two.write('CLAUDE.md', 'mine 2');
    const copies = async () =>
      (await readdir(two.base)).filter((name) => name.includes('agentnomad-incoming'));
    for (const name of await copies()) await rm(join(two.base, name));
    await two.pull([], YES);
    await two.pull([], YES);
    await expect(two.push([], YES)).rejects.toThrow('did not restore everything');
    // Put together by hand, and the copy is gone.
    await two.write('CLAUDE.md', 'both');
    for (const name of await copies()) await rm(join(two.base, name));
    await two.pull([], YES);
    await two.push([], YES);
  });

  it('other line endings alone are no change', async () => {
    const server = fakeBundleServer();
    const [one, two] = [pc('one', server), pc('two', server)];
    const hook = {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.claude/hooks/a.py' }] }] },
    };
    await one.writeJson('settings.json', hook);
    await one.write('hooks/a.py', 'a\r\nb\r\n');
    await one.write('CLAUDE.md', 'a\r\nb\r\n');
    await one.push([], YES);
    await two.pull([], { ...YES, allowCommands: true });
    await two.write('CLAUDE.md', 'a\nb\n');
    // As Git leaves it on Windows.
    await two.write('hooks/a.py', 'a\r\nb\r\n');
    const again = (await two.pull([], YES)).lines.join('\n');
    expect(again).toContain('0 written');
    expect(again).not.toContain('Skipped');
    await two.push([], YES);
  });

  it.runIf(process.platform === 'win32')(
    'a rule with this PC’s home folder is no news after an edit elsewhere',
    async () => {
      const server = fakeBundleServer();
      const [one, two] = [pc('one', server), pc('two', server)];
      const home = one.home
        .replaceAll('\\', '/')
        .replace(/^([A-Z]):/i, (_all, drive: string) => `/${drive.toLowerCase()}`);
      const rule = `Read(/${home}/docs/**)`;
      await one.write(
        'settings.json',
        JSON.stringify({ permissions: { allow: [rule], deny: [rule.replace('docs', 'keys')] } }),
      );
      await one.push([], YES);
      await two.pull([], { ...YES, allowCommands: true });
      const path = join(two.base, 'settings.json');
      await writeTestFile(path, (await readText(path)).replace('{', '{"theme":"dark",'));
      await two.push([], YES);
      for (let round = 0; round < 2; round += 1) {
        expect((await one.pull([], YES)).lines.join('\n')).not.toContain('Skipped');
        await one.push([], YES);
      }
      const settings = JSON.parse(await readText(join(one.base, 'settings.json'))) as {
        theme: string;
        permissions: Record<string, string[]>;
      };
      expect(settings.theme).toBe('dark');
      expect(settings.permissions['deny']).toEqual(['Read(~/keys/**)']);
    },
  );
});

it('the question about a file says what overwriting it removes', async () => {
  const server = fakeBundleServer();
  const [one, two] = [pc('one', server), pc('two', server)];
  await one.writeJson('settings.json', { theme: 'dark' });
  await one.push([], { yes: true });
  await two.writeJson('settings.json', { permissions: { deny: ['Read(.env)'] } });
  const { asked } = await two.pull(['skip']);
  expect(asked.join('\n')).toContain(
    'settings.json already exists here and is different. Overwriting it removes: deny Read(.env).',
  );
});
