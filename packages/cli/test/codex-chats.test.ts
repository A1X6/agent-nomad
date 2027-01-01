import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  collected,
  exists,
  readText,
  recordingReporter,
  scriptedPrompter,
  useTempDir,
  writeTestFile,
} from './fakes.ts';
import {
  createCodexAdapter,
  movedChat,
  movedFolder,
  type CollectedFile,
  type ConflictChoice,
} from '../src/index.ts';

/* Codex's past chats: which ones are offered, and one going on in another folder of another PC. */

let root: string;
useTempDir('agentnomad-codex-chats-', (dir) => (root = dir));

const id = (n: number) => `01a2c7f4-f38d-7960-a98d-${String(n).padStart(12, '0')}`;
const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: '2026-12-30T17:17:28.849Z', type, payload })}\n`;

/** A chat as Codex 0.180.0 writes it. */
const chatText = (n: number, cwd: string, typed: string, meta: object = {}) =>
  line('session_meta', {
    session_id: id(n),
    id: id(n),
    cwd,
    runtime_workspace_roots: [cwd],
    source: 'cli',
    ...meta,
  }) +
  line('turn_context', { cwd, model: 'm' }) +
  line('event_msg', {
    type: 'thread_settings_applied',
    thread_settings: { cwd, model: 'm' },
  }) +
  line('event_msg', {
    type: 'item_completed',
    item: { type: 'UserMessage', content: [{ type: 'text', text: typed }] },
  }) +
  line('response_item', {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: `I looked in ${cwd}` }],
  });

const DAY = ['sessions', '2026', '12', '30'];
const fileName = (n: number) => `rollout-2026-12-30T19-17-28-${id(n)}.jsonl`;

function pc(name: string) {
  const home = join(root, name, 'home');
  const base = join(home, '.codex');
  const project = join(root, name, 'code', 'app');
  const adapter = createCodexAdapter({
    env: { PATH: '' },
    homedir: home,
    platform: process.platform,
    managedDir: join(root, 'managed'),
    now: () => new Date('2026-12-31T10:00:00Z'),
  });
  const target = (global: boolean) =>
    global ? ({ kind: 'global' } as const) : ({ kind: 'project', projectDir: project } as const);
  return {
    base,
    home,
    project,
    chat: (n: number, ...more: string[]) => join(base, ...DAY, fileName(n), ...more),
    write: (n: number, text: string) => writeTestFile(join(base, ...DAY, fileName(n)), text),
    async collect({ global = false, left = [] as string[] } = {}) {
      const files = await adapter.items?.pickedOnly?.collect(target(global), {
        wanted: () => true,
        onSkipped: (what, why) => left.push(`${what}: ${why}`),
      });
      const labels = (adapter.items?.split(files ?? []) ?? []).map((item) => item.label);
      return { files: files ?? [], labels };
    },
    async restore(
      files: readonly CollectedFile[],
      answer: ConflictChoice = 'skip',
      global = false,
    ) {
      const { reporter, lines } = recordingReporter();
      const asked: string[] = [];
      const plan = await adapter.planRestore?.({
        target: target(global),
        files,
        conflicts: new Map(),
        conflictAnswer: undefined,
        askConflict: (_path, { message }) => {
          asked.push(message ?? '');
          return Promise.resolve(answer);
        },
        prompter: scriptedPrompter([]).prompter,
        reporter,
        assumeYes: false,
        allowCommands: false,
        parts: new Map(),
      });
      const report = await plan?.restore(() => Promise.resolve(answer), {});
      await plan?.afterRestore({ reporter });
      return { report, asked, text: lines.join('\n') };
    },
  };
}

it('moves a folder from one PC to another, in the way it is written there', () => {
  expect(movedFolder('/home/a/app/sub', '/home/a/app', 'C:\\code\\app')).toBe('C:\\code\\app\\sub');
  expect(movedFolder('c:\\Code\\App', 'C:\\code\\app\\', '/Users/b/app')).toBe('/Users/b/app');
  expect(movedFolder('/home/a/app2', '/home/a/app', '/x')).toBeNull();
  expect(movedFolder('/home/a/App', '/home/a/app', '/x')).toBeNull();
});

it('changes only where a chat runs, never what was said', () => {
  const text = chatText(1, '/home/a/app', 'hello');
  const moved = movedChat(text, '/home/a/app', '/Users/b/app');
  expect(moved.match(/"cwd":"\/Users\/b\/app"/g)).toHaveLength(3);
  expect(moved).toContain('"runtime_workspace_roots":["/Users/b/app"]');
  expect(moved).toContain('I looked in /home/a/app');
  expect(movedChat(moved, '/Users/b/app', '/home/a/app')).toBe(text);
});

describe('which chats may be picked', () => {
  it('a project’s own, with their names, without runs, subagents or other folders', async () => {
    const one = pc('laptop');
    await one.write(1, chatText(1, one.project, 'Fix the build please'));
    await one.write(2, chatText(2, join(one.project, 'sub'), 'typed words'));
    await one.write(3, chatText(3, join(one.home, 'other'), 'elsewhere'));
    await one.write(4, chatText(4, one.project, 'a run', { source: 'exec' }));
    await one.write(5, chatText(5, one.project, 'sub', { source: { subagent: 'review' } }));
    await one.write(6, chatText(6, one.project, 'child', { parent_thread_id: id(1) }));
    await one.write(7, chatText(7, one.project, 'fork', { history_base: { x: 1 } }));
    await one.write(8, chatText(8, one.project, 'from the app', { source: { custom: 'chatgpt' } }));
    await writeTestFile(
      join(one.base, 'session_index.jsonl'),
      `${JSON.stringify({ id: id(2), thread_name: 'Old name', updated_at: 'x' })}\n${JSON.stringify({ id: id(2), thread_name: 'My name', updated_at: 'x' })}\n`,
    );
    const left: string[] = [];
    const { files, labels } = await one.collect({ left });
    expect(files.map((file) => file.path).sort()).toEqual([
      `.agentnomad/chats/${id(1)}.json`,
      `.agentnomad/chats/${id(2)}.json`,
      `.agentnomad/chats/${id(8)}.json`,
    ]);
    expect(labels.join()).toContain('Fix the build please (2026-12-30');
    expect(labels.join()).toContain('My name (2026-12-30');
    expect(left).toEqual([`chat "${id(7)}": it goes on from another chat, which it needs`]);

    const all = await one.collect({ global: true });
    expect(all.files).toHaveLength(4);
    expect(all.labels.join()).toContain('other: elsewhere');
  });

  it.skipIf(!('zstdCompressSync' in zlib))('one Codex has compressed', async () => {
    const one = pc('laptop');
    const packed = zlib.zstdCompressSync(Buffer.from(chatText(1, one.project, 'an old one')));
    await mkdir(join(one.base, ...DAY), { recursive: true });
    await writeFile(`${one.chat(1)}.zst`, packed);
    const { files, labels } = await one.collect();
    expect(labels.join()).toContain('an old one');
    const two = pc('desktop');
    await two.restore(files);
    expect(await readText(two.chat(1))).toContain('an old one');
    // There already, packed away: left as it is.
    expect((await one.restore(files)).report?.written).toEqual([]);
    expect(await readdir(join(one.base, ...DAY))).toHaveLength(1);
  });
});

describe('a chat on another PC', () => {
  it('is put where Codex looks, for this PC’s folder, with its name; again is nothing', async () => {
    const [one, two] = [pc('laptop'), pc('desktop')];
    await one.write(1, chatText(1, one.project, 'hello'));
    await writeTestFile(
      join(one.base, 'session_index.jsonl'),
      `${JSON.stringify({ id: id(1), thread_name: 'Mine', updated_at: 'x', extra: 1 })}\n`,
    );
    const { files } = await one.collect();
    const { report, text } = await two.restore(files);
    expect(report?.written).toHaveLength(1);
    expect(text).toContain('codex resume');
    const here = await readText(two.chat(1));
    expect(here).toBe(movedChat(chatText(1, one.project, 'hello'), one.project, two.project));
    expect(here).toContain(JSON.stringify(two.project).slice(1, -1));
    expect(await readText(join(two.base, 'session_index.jsonl'))).toBe(
      `${JSON.stringify({ id: id(1), thread_name: 'Mine', updated_at: 'x' })}\n`,
    );
    const again = await two.restore(files);
    expect(again.report?.written).toEqual([]);
    expect(again.asked).toEqual([]);
    // Both PCs hold the same chat, though the folder in it differs.
    const says = (all: readonly CollectedFile[]) =>
      (JSON.parse(new TextDecoder().decode(all[0]?.content)) as { says: string }).says;
    expect(says((await two.collect()).files)).toBe(says(files));
  });

  it('goes on where the other PC stopped, and asks when both went on', async () => {
    const [one, two] = [pc('laptop'), pc('desktop')];
    const start = chatText(1, one.project, 'hello');
    await one.write(1, start);
    await two.restore((await one.collect()).files);
    const mine = await readText(two.chat(1));

    await one.write(1, start + line('event_msg', { type: 'x', text: 'more on one' }));
    const longer = (await one.collect()).files;
    expect((await two.restore(longer)).asked).toEqual([]);
    expect(await readText(two.chat(1))).toContain('more on one');

    await two.write(1, mine + line('event_msg', { type: 'x', text: 'its own way' }));
    const kept = await two.restore(longer, 'skip');
    expect(kept.asked.join()).toContain('went on in its own way on both PCs');
    expect(await readText(two.chat(1))).toContain('its own way');
    const replaced = await two.restore(longer, 'overwrite');
    expect(await readText(two.chat(1))).toContain('more on one');
    expect(replaced.report?.backups).toHaveLength(1);
    const kept2 = (await readdir(join(two.base, ...DAY))).filter((name) =>
      name.includes('agentnomad-backup'),
    );
    expect(kept2).toHaveLength(1);
  });

  it('one that is damaged or names another file is not put back', async () => {
    const [one, two] = [pc('laptop'), pc('desktop')];
    await one.write(1, chatText(1, one.project, 'hello'));
    const [file] = (await one.collect()).files;
    const saved = JSON.parse(new TextDecoder().decode(file?.content)) as Record<string, unknown>;
    const path = file?.path ?? '';
    const bad = [
      collected(path, '{}'),
      collected(path, JSON.stringify({ ...saved, sha256: '0'.repeat(64) })),
      collected(path, JSON.stringify({ ...saved, own: { file: '../../../evil.jsonl' } })),
      collected(path, JSON.stringify({ ...saved, own: { file: fileName(2) } })),
    ];
    for (const each of bad) {
      const { report, text } = await two.restore([each]);
      expect(report?.written).toEqual([]);
      expect(text).toContain('damaged');
    }
    expect(await exists(join(two.base, 'sessions'))).toBe(false);
  });
});
