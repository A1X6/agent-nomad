import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { createGzipBundleCodec } from '@agentnomad/core';
import { describe, expect, it } from 'vitest';

import {
  crypto,
  fakeBundleServer,
  fakeEnvWriter,
  localStateIn,
  loggedInStore,
  readText,
  recordingReporter,
  useDataKey,
  useTempDir,
  writeTestFile,
} from './fakes.ts';
import { createOpencodeSessions } from '../src/agents/opencode/session-cli.ts';
import {
  createAgentRegistry,
  createNoTerminalPrompter,
  createOpencodeAdapter,
  createPullCommand,
  createPushCommand,
  createSetupCommands,
  type OpencodeSessions,
} from '../src/index.ts';

/* OpenCode chats: only the picked ones are saved, and one that is here is never lost. */

useDataKey();

let root: string;
useTempDir('agentnomad-opencode-chats-', (dir) => (root = dir));

const A = 'ses_aaa111';
const B = 'ses_bbb222';
const chat = (id: string, folder: string, ...said: string[]) =>
  JSON.stringify({
    info: { id, title: `Title ${id}`, location: { directory: folder } },
    messages: said.map((text) => ({ id: `msg_${text}`, type: 'user', text })),
  });

/** OpenCode's chats in memory, with its rule: never over one that is there. */
function fakeSessions(name: string, start: Record<string, string> = {}, broken = false) {
  const chats = new Map(Object.entries(start));
  const reads: string[] = [];
  const sessions: OpencodeSessions = {
    list: () =>
      broken
        ? Promise.reject(new Error('OpenCode said: database is broken'))
        : Promise.resolve(
            [...chats.keys()].map((id, index) => ({
              id,
              title: `Title ${id}`,
              updated: Date.UTC(2026, 11, 20 + index),
            })),
          ),
    read: (id) => {
      reads.push(id);
      return Promise.resolve(chats.get(id) ?? null);
    },
    add: (exported) => {
      const parsed = JSON.parse(exported) as { info: { id: string; location: unknown } };
      if (chats.has(parsed.info.id)) return Promise.reject(new Error('Session already exists'));
      if (exported.includes('refused')) return Promise.reject(new Error('Bad Request'));
      parsed.info.location = { directory: name };
      chats.set(parsed.info.id, JSON.stringify(parsed));
      return Promise.resolve();
    },
    remove: (id) => Promise.resolve(void chats.delete(id)),
  };
  return { sessions, chats, reads };
}

function pc(name: string, server: ReturnType<typeof fakeBundleServer>, fake: OpencodeSessions) {
  const home = join(root, name, 'home');
  const cwd = join(root, name, 'app');
  const base = join(home, '.config', 'opencode');
  const adapter = {
    ...createOpencodeAdapter({
      env: { PATH: '' },
      homedir: home,
      platform: process.platform,
      managedDir: join(root, 'managed'),
      sessions: fake,
    }),
    detector: {
      detect: () => Promise.resolve({ installed: true, baseDir: base, version: '2.7.0' }),
    },
  };
  const { reporter, lines } = recordingReporter();
  const deps = {
    prompter: createNoTerminalPrompter(),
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
  };
  return {
    base,
    cwd,
    text: () => lines.join('\n'),
    push: (options = {}) =>
      createPushCommand(deps).push({ project: 'app', global: false, yes: false, ...options }),
    pull: (options = {}) =>
      createPullCommand(deps).pull({ project: 'app', global: false, yes: true, ...options }),
    list: () => createSetupCommands(deps).list({ items: true }),
  };
}

describe('OpenCode chats', () => {
  it('saves only the picked one, reads no other, and keeps it on a push of everything', async () => {
    const server = fakeBundleServer();
    const mine = fakeSessions('one', { [A]: chat(A, 'one', 'x'), [B]: chat(B, 'one', 'y') });
    const one = pc('one', server, mine.sessions);
    await writeTestFile(join(one.cwd, 'AGENTS.md'), 'rules');
    await one.push({ yes: true });
    expect(mine.reads).toEqual([]);
    await one.push({ only: [`chats/${A}`] });
    expect(mine.reads).toEqual([A]);
    await one.push({ yes: true });
    await one.list();
    expect(one.text()).toContain(`chats/${A}`);
    expect(one.text()).toContain('Title ses_aaa111 (2026-12-20');
    expect(one.text()).not.toContain(`chats/${B}`);

    const theirs = fakeSessions('two');
    const two = pc('two', server, theirs.sessions);
    await two.pull();
    expect(JSON.parse(theirs.chats.get(A) ?? '{}')).toMatchObject({
      info: { location: { directory: 'two' } },
      messages: [{ text: 'x' }],
    });
    expect(await readText(join(two.cwd, 'AGENTS.md'))).toBe('rules');
    expect(two.text()).toContain('/sessions');
  });

  const moved = async (here: string, saved: string, options: object) => {
    const server = fakeBundleServer();
    await pc('one', server, fakeSessions('one', { [A]: saved }).sessions).push({
      only: [`chats/${A}`],
    });
    const theirs = fakeSessions('two', { [A]: here });
    const two = pc('two', server, theirs.sessions);
    await two.pull(options).catch(() => undefined);
    const backups = (await readdir(two.base).catch(() => [])).filter((name) => name.includes(A));
    return { now: theirs.chats.get(A) ?? '', backups, base: two.base, text: two.text() };
  };

  it('leaves a chat that holds all of the saved one', async () => {
    const here = chat(A, 'two', 'x', 'y');
    const { now, backups } = await moved(here, chat(A, 'one', 'x'), { conflict: 'overwrite' });
    expect(now).toBe(here);
    expect(backups).toEqual([]);
  });

  it('brings a chat that went on elsewhere only when told to, with a backup', async () => {
    const here = chat(A, 'two', 'x');
    const saved = chat(A, 'one', 'x', 'y');
    const kept = await moved(here, saved, { conflict: 'merge' });
    expect(kept.now).toBe(here);
    expect(kept.text).toContain('has more in its saved copy than on this PC');
    const { now, backups, base } = await moved(here, saved, { conflict: 'overwrite' });
    expect(now).toContain('msg_y');
    expect(backups).toHaveLength(1);
    expect(await readText(join(base, backups[0] ?? ''))).toBe(here);
  });

  it('puts the one here back when OpenCode refuses the saved one', async () => {
    const here = chat(A, 'two', 'x');
    const { now, text } = await moved(here, chat(A, 'one', 'refused'), { conflict: 'overwrite' });
    expect(now).toContain('msg_x');
    expect(text).toContain('Bad Request');
  });

  it('says why chats could not be listed and still saves the rest', async () => {
    const one = pc('one', fakeBundleServer(), fakeSessions('one', {}, true).sessions);
    await writeTestFile(join(one.cwd, 'AGENTS.md'), 'rules');
    await one.push({ only: ['instructions/AGENTS.md'] });
    expect(one.text()).toContain('past chats: OpenCode said: database is broken');
  });
});

describe('the opencode session commands', () => {
  const answering = (exitCode: number, stdout: string, stderr = '') => {
    const calls: { args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
    const sessions = createOpencodeSessions((env) => ({
      run: (args) => {
        calls.push({ args, env });
        return Promise.resolve({ exitCode, stdout, stderr });
      },
    }));
    return { sessions, calls };
  };

  it('run by themselves, with no settings of the user or the project', async () => {
    const { sessions, calls } = answering(0, '[{"id":"ses_1","updated":5,"title":"T","x":1}]');
    expect(await sessions.list('/app')).toEqual([{ id: 'ses_1', updated: 5, title: 'T' }]);
    expect(calls[0]?.args).toContain('--standalone');
    expect(calls[0]?.env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: '1' });
    expect(calls[0]?.env['XDG_CONFIG_HOME']).toContain('agentnomad-opencode-');
  });

  it('tell a chat that is not here from a failure', async () => {
    const missing = answering(1, '', 'Session not found: ses_1');
    expect(await missing.sessions.read('ses_1', '/app')).toBeNull();
    const failed = answering(1, '', 'Error: disk is full\n  at x');
    await expect(failed.sessions.read('ses_1', '/app')).rejects.toThrow(
      'OpenCode said: Error: disk is full',
    );
  });

  it('count "already exists" as a failure, though OpenCode exits with 0', async () => {
    const { sessions } = answering(0, '', 'Session already exists');
    await expect(sessions.add('{}', '/app')).rejects.toThrow('Session already exists');
  });
});
