import { randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { GLOBAL_SCOPE_KEY } from '@agentnomad/contracts';
import { createGzipBundleCodec } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import { claudeCodeAdapter } from './claude-code-project-fixtures.ts';
import {
  collectedJson,
  crypto,
  exists,
  fakeBundleServer,
  fakeEnvWriter,
  localStateIn,
  loggedInStore,
  readText,
  recordingReporter,
  revisionOn,
  scriptedPrompter,
  useDataKey,
  useTempDir,
  writeTestFile,
} from './fakes.ts';
import {
  chatItem,
  createAgentRegistry,
  createPullCommand,
  createPushCommand,
  createSetupCommands,
  isPullMetadata,
  mergedPrompts,
  projectDirName,
  type AgentAdapter,
  type PullOptions,
  type PushOptions,
} from '../src/index.ts';

/*
 * Past chats: saved only when picked, put back where Claude Code looks for them, with the real
 * adapter on real folders of two PCs and one server.
 */

useDataKey();

let root: string;
useTempDir('agentnomad-chats-', (dir) => (root = dir));

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const id = (chat: string) => `chats/${chat}`;
const jsonl = (...lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join('');

/** A chat as Claude Code writes one: what the user typed, an answer, and a title. */
function chat(prompt: string, options: { title?: string; cwd?: string; at?: string } = {}) {
  const { cwd = '/work/app', at = '2026-12-20T10:00:00.000Z' } = options;
  return jsonl(
    { type: 'mode', mode: 'default' },
    { type: 'user', isMeta: true, message: { content: 'not typed' }, cwd, timestamp: at },
    { type: 'user', entrypoint: 'cli', message: { content: prompt }, cwd, timestamp: at },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] }, timestamp: at },
    ...(options.title === undefined ? [] : [{ type: 'ai-title', aiTitle: options.title }]),
  );
}

function pc(name: string, server: ReturnType<typeof fakeBundleServer>, folder = 'work') {
  const home = join(root, name, 'home');
  const base = join(home, '.claude');
  const cwd = join(root, name, folder);
  const adapter: AgentAdapter = {
    ...claudeCodeAdapter(home),
    detector: {
      detect: () => Promise.resolve({ installed: true, baseDir: base, version: '2.1.358' }),
    },
  };
  const run = async (
    answers: unknown[],
    use: (all: Parameters<typeof createPullCommand>[0]) => Promise<void>,
  ) => {
    const script = scriptedPrompter(answers, {
      question: /^(Upload|Restore) .* now\?/,
      answer: true,
    });
    const { reporter, lines } = recordingReporter();
    await use({
      prompter: script.prompter,
      reporter,
      registry: () => createAgentRegistry([adapter]),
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
    });
    expect(script.left).toEqual([]);
    return { ...script, text: lines.join('\n') };
  };
  const chatFile = (session: string, of = cwd) =>
    join(base, 'projects', projectDirName(of), `${session}.jsonl`);
  return {
    base,
    cwd,
    chatFile,
    writeChat: (session: string, content: string, of?: string) =>
      writeTestFile(chatFile(session, of), content),
    write: (path: string, content: string) => writeTestFile(join(base, path), content),
    push: (answers: unknown[], options: Partial<PushOptions> = {}) =>
      run(answers, (all) => createPushCommand(all).push({ global: true, yes: false, ...options })),
    pull: (answers: unknown[], options: Partial<PullOptions> = {}) =>
      run(answers, (all) => createPullCommand(all).pull({ global: true, yes: false, ...options })),
    list: () => run([], (all) => createSetupCommands(all).list({ items: true })),
  };
}

const PROJECT = { global: false, project: 'app' };
const add =
  (...ids: string[]) =>
  (initial: readonly string[]) => [...initial, ...ids];
const same = (initial: readonly string[]) => initial;

/** A laptop with a small global setup and two chats of two projects. */
async function laptop() {
  const server = fakeBundleServer();
  const one = pc('laptop', server);
  await one.write('CLAUDE.md', 'rules');
  await one.writeChat(A, chat('fix the login bug', { title: 'Login bug' }), '/work/app');
  await one.writeChat(B, chat('write the docs', { cwd: 'C:\\work\\site' }), 'C:\\work\\site');
  return { server, one };
}

describe('push: chats are saved only when picked', () => {
  it('lists them by title and project, none ticked, in a group of their own', async () => {
    const { server, one } = await laptop();
    const run = await one.push(['choose', same]);
    const group = run.lists[0]?.groups.find(({ label }) => label.startsWith('Chats'));
    expect(group?.choices.map(({ label }) => label)).toEqual([
      expect.stringMatching(/^app: Login bug \(2026-12-20, .*\) \[new\]$/),
      expect.stringMatching(/^site: write the docs \(2026-12-20, .*\) \[new\]$/),
    ]);
    expect(run.lists[0]?.initial).toEqual(['instructions/CLAUDE.md']);
    expect((await one.list()).text).not.toContain(A);
    expect(revisionOn(server, GLOBAL_SCOPE_KEY)).toBe(1);
  });

  it('everything, also with --yes, neither reads nor saves one', async () => {
    const { one } = await laptop();
    await one.push([], { yes: true });
    expect((await one.list()).text).not.toContain('chats/');
  });

  it('a push of everything keeps the saved ones, on this PC and on one that pulled them', async () => {
    const { server, one } = await laptop();
    await one.push(['choose', add(id(A))]);
    await one.write('CLAUDE.md', 'new rules');
    const kept = await one.push([], { yes: true });
    expect(kept.text).toContain('they only change when you pick them: app: Login bug');
    const two = pc('desktop', server);
    await two.pull([], { yes: true });
    await two.write('CLAUDE.md', 'desktop rules');
    await two.push([], { yes: true });
    expect((await two.list()).text).toContain(id(A));
    // From a PC that never had this copy: the answer to "replace it" is not about chats.
    const three = pc('third', server);
    await three.write('CLAUDE.md', 'third rules');
    await three.push([false, true]);
    expect((await three.list()).text).toContain(id(A));
  });

  it('--only takes one chat, --remove takes it out, and the group name takes all', async () => {
    const { one } = await laptop();
    await one.push([], { only: [id(A)] });
    expect((await one.list()).text).toContain(id(A));
    expect((await one.list()).text).not.toContain(id(B));
    await one.push([], { only: ['chats'] });
    expect((await one.list()).text).toContain(id(B));
    await one.push([], { remove: [id(A)] });
    expect((await one.list()).text).not.toContain(id(A));
  });

  it('a chat that went on is "changed here"; the same one is not', async () => {
    const { one } = await laptop();
    await one.push(['choose', add(id(A), id(B))]);
    await one.writeChat(
      A,
      `${chat('fix the login bug', { title: 'Login bug' })}${chat('more')}`,
      '/work/app',
    );
    const run = await one.push(['choose', same]);
    const labels = run.lists[0]?.groups.flatMap(({ choices }) => choices.map(({ label }) => label));
    expect(labels?.filter((label) => label.endsWith('[changed here]'))).toHaveLength(1);
    expect(labels?.find((label) => label.startsWith('site:'))).not.toContain('[');
  });

  // Some 7 MB of chats, saved twice: over the usual 5 seconds on a CI machine that measures coverage.
  const LARGE = { timeout: 60_000 };
  it('shows the list again, with the ticks kept, until the picked ones fit', LARGE, async () => {
    const { server, one } = await laptop();
    const noise = () => chat(randomBytes(2_600_000).toString('base64'));
    await one.writeChat(A, noise(), '/work/app');
    await one.writeChat(C, noise(), '/work/app');
    const run = await one.push([
      'choose',
      add(id(A), id(C)),
      (before: readonly string[]) => {
        expect(before).toContain(id(A));
        return before.filter((each) => each !== id(C));
      },
    ]);
    expect(run.text).toContain('Pick fewer of these');
    expect(revisionOn(server, GLOBAL_SCOPE_KEY)).toBe(1);
    await expect(one.push([], { only: ['chats'] })).rejects.toThrow('limit');
    expect(revisionOn(server, GLOBAL_SCOPE_KEY)).toBe(1);
  });

  it(
    'names a chat too large to save at all, and leaves out ones no person typed in',
    LARGE,
    async () => {
      const { one } = await laptop();
      await one.writeChat(
        A,
        chat(randomBytes(5_500_000).toString('base64'), { title: 'Huge' }),
        '/w',
      );
      await one.writeChat(
        C,
        jsonl({ type: 'user', entrypoint: 'sdk-cli', message: { content: 'x' } }),
        '/w',
      );
      const run = await one.push(['choose', same]);
      expect(run.text).toContain('chat "Huge": it is');
      const values = run.lists[0]?.groups.flatMap(({ choices }) =>
        choices.map(({ value }) => value),
      );
      expect(values).not.toContain(id(C));
    },
  );

  it("a project's push offers only that project's chats", async () => {
    const { one } = await laptop();
    await one.writeChat(C, chat('only here'));
    const run = await one.push(['choose', add(id(C))], PROJECT);
    const values = run.lists[0]?.groups.flatMap(({ choices }) => choices.map(({ value }) => value));
    expect(values).toEqual([id(C)]);
  });
});

describe('pull: chats go where Claude Code looks for them', () => {
  it("a project's chat, byte for byte, into the folder of this PC's path", async () => {
    const server = fakeBundleServer();
    const one = pc('laptop', server);
    const content = chat(`path ${one.base} and ${join(root, 'laptop', 'home')}`);
    await one.writeChat(A, content);
    await one.push([], { ...PROJECT, only: [id(A)] });
    const two = pc('desktop', server, 'elsewhere');
    const run = await two.pull([], { ...PROJECT, yes: true });
    expect(await readText(two.chatFile(A))).toBe(content);
    expect(run.text).toContain('claude --resume');
    if (process.platform !== 'win32')
      expect((await stat(two.chatFile(A))).mode & 0o777).toBe(0o600);
  });

  it('a global one into the folder it had, with its time, but never old enough to be cleaned up', async () => {
    const { server, one } = await laptop();
    await one.push(['choose', add(id(A))]);
    const two = pc('desktop', server);
    await two.pull([], { yes: true });
    const age = Date.now() - (await stat(two.chatFile(A, '/work/app'))).mtimeMs;
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(7.1 * 24 * 60 * 60 * 1000);
  });

  it('a global one goes on where this PC already has that chat', async () => {
    const { server, one } = await laptop();
    await one.push(['choose', add(id(A))]);
    const two = pc('desktop', server);
    await two.writeChat(
      A,
      chat('fix the login bug').split('\n').slice(0, 2).join('\n') + '\n',
      '/other/app',
    );
    await two.pull([], { yes: true });
    expect(await exists(two.chatFile(A, '/work/app'))).toBe(false);
    expect(await readText(two.chatFile(A, '/other/app'))).toContain('Login bug');
  });

  it('keeps a chat that went on here, and asks only when both went on', async () => {
    const { server, one } = await laptop();
    const start = chat('fix the login bug', { title: 'Login bug' });
    await one.push(['choose', add(id(A))]);
    const longer = `${start}${chat('more here')}`;
    await one.writeChat(A, longer, '/work/app');
    await one.pull([]);
    expect(await readText(one.chatFile(A, '/work/app'))).toBe(longer);

    const two = pc('desktop', server);
    const other = chat('something else');
    await two.writeChat(A, other, '/work/app');
    await two.pull(['skip']);
    expect(await readText(two.chatFile(A, '/work/app'))).toBe(other);
    const run = await two.pull(['overwrite']);
    expect(run.asked.join('\n')).toContain('The chat "Login bug" went on in its own way');
    expect(await readText(two.chatFile(A, '/work/app'))).toBe(start);
    const names = await readdir(join(two.chatFile(A, '/work/app'), '..'));
    expect(names).toHaveLength(2);
  });

  it('skips one that cannot be written, with why, and restores the rest', async () => {
    const { server, one } = await laptop();
    await one.push(['choose', add(id(A), id(B))]);
    const two = pc('desktop', server);
    // A file where the folder of that project's chats should be.
    await writeTestFile(join(two.chatFile(A, '/work/app'), '..'), 'in the way');
    const run = await two.pull([], { yes: true });
    expect(run.text).toContain('Skipped the chat "Login bug"');
    expect(await exists(two.chatFile(B, 'C:\\work\\site'))).toBe(true);
    expect(await readText(join(two.base, 'CLAUDE.md'))).toBe('rules');
  });

  it('refuses a damaged one and one whose name leads elsewhere, and writes neither', async () => {
    const { server, one } = await laptop();
    await one.push(['choose', add(id(A))]);
    const two = pc('desktop', server);
    const { reporter, lines } = recordingReporter();
    const good = { title: 'x', updatedAt: '2026-12-20T10:00:00.000Z', bytes: 1 };
    const plan = await claudeCodeAdapter(join(root, 'desktop', 'home')).planRestore?.({
      target: { kind: 'global' },
      files: [
        collectedJson(`.agentnomad/chats/app/${A}.json`, {
          ...good,
          sha256: 'a'.repeat(64),
          data: 'AAAA',
        }),
        collectedJson(`.agentnomad/chats/../${B}.json`, good),
      ],
      conflicts: new Map(),
      conflictAnswer: undefined,
      prompter: scriptedPrompter([]).prompter,
      reporter,
      assumeYes: true,
      allowCommands: false,
      parts: new Map(),
    });
    await plan?.restore(() => Promise.resolve('skip'), {});
    expect(lines.filter((line) => line.includes('damaged'))).toHaveLength(2);
    expect(await exists(join(two.base, 'projects'))).toBe(false);
  });

  it('is never written as a plain file', () => {
    expect(isPullMetadata(`.agentnomad/chats/app/${A}.json`)).toBe(true);
    expect(isPullMetadata('.agentnomad/typed-prompts.json')).toBe(true);
  });

  it('a saved chat that cannot be read is still listed by its id', () => {
    const item = chatItem(collectedJson(`.agentnomad/chats/app/${A}.json`, { newer: true }));
    expect(item).toMatchObject({ id: id(A), label: `app: ${A}` });
  });
});

describe('the prompts you typed', () => {
  const line = (display: string, timestamp: number) => JSON.stringify({ display, timestamp });

  it('are put together in the order they were typed, each once', () => {
    const here = `${line('a', 1)}\n   broken\n${line('c', 3)}\n`;
    const merged = mergedPrompts(here, `${line('a', 1)}\n${line('b', 2)}\n${line('d', 4)}\n`);
    expect(merged.split('\n')).toEqual([
      line('a', 1),
      '   broken',
      line('b', 2),
      line('c', 3),
      line('d', 4),
      '',
    ]);
    expect(mergedPrompts(merged, `${line('b', 2)}\n`)).toBe(merged);
  });

  it('are saved when picked and added to the ones on the other PC', async () => {
    const { server, one } = await laptop();
    await one.write('history.jsonl', `${line('from the laptop', 1)}\n`);
    await one.push(['choose', add('chats/typed-prompts')]);
    const two = pc('desktop', server);
    await two.write('history.jsonl', `${line('from the desktop', 2)}\n`);
    await two.pull([], { yes: true });
    expect(await readText(join(two.base, 'history.jsonl'))).toBe(
      `${line('from the laptop', 1)}\n${line('from the desktop', 2)}\n`,
    );
  });
});
