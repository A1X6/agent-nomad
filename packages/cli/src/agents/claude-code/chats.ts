import { createHash } from 'node:crypto';
import { readdir, readFile, stat, utimes } from 'node:fs/promises';
import type { PlatformPath } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import { MAX_BUNDLE_BYTES } from '@agentnomad/contracts';
import * as z from 'zod';

import { writeFileAtomically } from '../../system/files.ts';
import { JsonObjectSchema, parseJsonWith, valueOrNull } from '../../system/json.ts';
import { formatSize } from '../../ui/format-size.ts';
import { printableLine } from '../../ui/printable.ts';
import {
  RESERVED_DIR,
  type CollectedFile,
  type PickedOnlyOptions,
  type RestorePlanContext,
  type RestoreReport,
  type ScopeTarget,
  type SetupItem,
} from '../adapter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { jsonFile } from '../shared/file-gathering.ts';
import { findProjectFolder, type ProjectFolderInput } from './auto-memory.ts';
import type { ClaudeCodeRestorer } from './restorer.ts';

/*
 * Chats and typed prompts, saved only when the user picks each one. Claude Code keeps a chat in
 * `projects/<folder>/<session id>.jsonl`, the folder named from the path it was started in, and
 * every typed prompt in `history.jsonl`. A chat reopens on another PC from the folder of that
 * PC's path, and by its id from anywhere, without the files of its subagents (checked on
 * 2.1.358 against a stand-in API), so only the chat's own file is saved, byte for byte.
 */

/** The group chats are listed under. */
export const CHATS_GROUP = 'chats';

/** One file per chat: in a project setup `<id>.json`, in a global one `<folder>/<id>.json`. */
const CHATS_PREFIX = `${RESERVED_DIR}/chats/`;
/** The typed prompts, in a global setup. */
const PROMPTS_PATH = `${RESERVED_DIR}/typed-prompts.json`;
const PROMPTS_ID = 'chats/typed-prompts';

/** Whether a bundle path is a saved chat or the typed prompts: read by pull, not a plain file. */
export const isChatPath = (path: string): boolean =>
  path.startsWith(CHATS_PREFIX) || path === PROMPTS_PATH;

/** Chats over this are never read whole, on push or when unpacked by pull. */
const MAX_CHAT_BYTES = 64 * 1024 * 1024;
/** How many chats are read and compressed at once. */
const AT_ONCE = 4;
const TITLE_LENGTH = 60;

const SESSION_FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;
const PROJECT_FOLDER = /^[A-Za-z0-9-]{1,255}$/;

/**
 * A saved chat. `data` is its file compressed, as base64url: that alphabet has no `/`, so making
 * the bundle's home paths portable can never change it.
 */
const SavedSchema = z.looseObject({
  title: z.string(),
  /** The name of the folder it was started in. */
  project: z.string().optional(),
  updatedAt: z.iso.datetime(),
  /** Of the file itself, before compression. */
  bytes: z.int().min(1).max(MAX_CHAT_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  data: z.string().regex(/^[A-Za-z0-9_-]+$/),
});
type Saved = z.infer<typeof SavedSchema>;

const zip = promisify(gzip);
const unzip = promisify(gunzip);
const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');

/** Read once per file: a list of chats asks for the same one many times. */
const savedByFile = new WeakMap<CollectedFile, { readonly saved: Saved | null }>();

function savedIn(file: CollectedFile): Saved | null {
  const known = savedByFile.get(file);
  if (known !== undefined) return known.saved;
  const saved = valueOrNull(parseJsonWith(SavedSchema, file.content));
  savedByFile.set(file, { saved });
  return saved;
}

/** What a chat's file says of itself; `null`: nothing a person wrote is in it. */
interface ChatFacts {
  readonly title: string;
  readonly project: string | undefined;
  readonly updatedAt: string | undefined;
}

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
};

/** The value of `key` in the last line of the type `type`, without reading every line as JSON. */
function lastOf(text: string, type: string, key: string): string | null {
  const at = text.lastIndexOf(`"type":"${type}"`);
  if (at === -1) return null;
  const end = text.indexOf('\n', at);
  const line = text.slice(text.lastIndexOf('\n', at) + 1, end === -1 ? undefined : end);
  const value = valueOrNull(parseJsonWith(JsonObjectSchema, line))?.[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** The text of a message a person typed; commands and what Claude Code adds are in tags. */
function typedText(line: Record<string, unknown>): string | null {
  const message = JsonObjectSchema.safeParse(line['message']);
  const content = message.success ? message.data['content'] : undefined;
  const parts: unknown[] = Array.isArray(content) ? content : [content];
  for (const part of parts) {
    const block = JsonObjectSchema.safeParse(part);
    const text = block.success ? block.data['text'] : part;
    if (typeof text === 'string' && text.trim() !== '' && !text.trimStart().startsWith('<'))
      return text;
  }
  return null;
}

/** Reads a chat's title, project and last time; the title is the user's, Claude's or the first prompt. */
function factsOf(text: string): ChatFacts | null {
  let first: Record<string, unknown> | null = null;
  let typed: string | null = null;
  for (let start = 0; start < text.length && typed === null;) {
    const end = text.indexOf('\n', start);
    const stop = end === -1 ? text.length : end;
    const raw = text.slice(start, stop);
    start = stop + 1;
    if (!raw.includes('"type":"user"')) continue;
    const line = valueOrNull(parseJsonWith(JsonObjectSchema, raw));
    if (line?.['type'] !== 'user' || line['isMeta'] === true) continue;
    first ??= line;
    typed = typedText(line);
  }
  // Runs of `claude -p` and the SDK: Claude Code leaves them out of its own list too.
  if (first === null) return null;
  const { entrypoint, cwd } = first;
  if (typeof entrypoint === 'string' && entrypoint.startsWith('sdk')) return null;
  const title =
    lastOf(text, 'custom-title', 'customTitle') ?? lastOf(text, 'ai-title', 'aiTitle') ?? typed;
  const times = [...text.slice(-200_000).matchAll(/"timestamp":"(\d{4}-[^"]+Z)"/g)];
  return {
    title: oneLine(title ?? 'Untitled chat'),
    project: typeof cwd === 'string' ? cwd.split(/[\\/]/).filter(Boolean).pop() : undefined,
    updatedAt: times.at(-1)?.[1],
  };
}

/** What finding chats needs to know of this PC. */
export type ChatsInput = Omit<ProjectFolderInput, 'root'>;

/** `projects/` in Claude Code's base folder. */
const projectsDir = (path: PlatformPath, input: Pick<ChatsInput, 'baseDir'>) =>
  path.join(input.baseDir, 'projects');

/** The folder of the chats started in `projectDir`; `null` when its long name is not known. */
const chatsFolder = (input: ChatsInput, projectDir: string) =>
  findProjectFolder({ ...input, root: pathsOf(input.platform).resolve(projectDir) });

interface ChatFile {
  readonly id: string;
  readonly native: string;
  readonly bundlePath: string;
}

async function chatsIn(path: PlatformPath, dir: string, prefix: string): Promise<ChatFile[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.flatMap((entry) => {
    const id = entry.isFile() ? SESSION_FILE.exec(entry.name)?.[1] : undefined;
    return id === undefined
      ? []
      : [{ id, native: path.join(dir, entry.name), bundlePath: `${prefix}${id}.json` }];
  });
}

/** Runs `work` on each of `all`, at most {@link AT_ONCE} at a time; the order is kept. */
async function eachOf<T, R>(all: readonly T[], work: (one: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const run = async () => {
    for (let index = next++; index < all.length; index = next++) {
      results[index] = await work(all[index] as T);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, run));
  return results;
}

/** `content` without a last line that is still being written. */
const wholeLines = (content: Buffer) => content.subarray(0, content.lastIndexOf(0x0a) + 1);

/** The saved form of a file; `null` when it is too large even compressed. */
async function packed(
  bundlePath: string,
  content: Uint8Array,
  facts: Pick<Saved, 'title' | 'updatedAt'> & { readonly project?: string | undefined },
): Promise<CollectedFile | { readonly tooLarge: number }> {
  const data = await zip(content);
  if (data.byteLength >= MAX_BUNDLE_BYTES) return { tooLarge: data.byteLength };
  const saved: Saved = {
    title: facts.title,
    ...(facts.project !== undefined && { project: facts.project }),
    updatedAt: facts.updatedAt,
    bytes: content.byteLength,
    sha256: sha256(content),
    data: data.toString('base64url'),
  };
  return jsonFile(bundlePath, saved);
}

const tooLarge = (size: number, how: string) =>
  `it is ${formatSize(size)}${how}, and a saved setup holds ${formatSize(MAX_BUNDLE_BYTES)}`;

/**
 * The chats the user may pick: of every project for a global setup, of this one for a project.
 * One too large to save is named with why. Only wanted ones are read.
 */
export async function collectChats(
  target: ScopeTarget,
  input: ChatsInput,
  { wanted, onSkipped }: PickedOnlyOptions,
): Promise<CollectedFile[]> {
  const path = pathsOf(input.platform);
  const projects = projectsDir(path, input);
  const found: ChatFile[] = [];
  if (target.kind === 'project') {
    const dir = await chatsFolder(input, target.projectDir);
    if (dir !== null) found.push(...(await chatsIn(path, dir, CHATS_PREFIX)));
  } else {
    const folders = await readdir(projects, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
      if (!folder.isDirectory() || !PROJECT_FOLDER.test(folder.name)) continue;
      const dir = path.join(projects, folder.name);
      found.push(...(await chatsIn(path, dir, `${CHATS_PREFIX}${folder.name}/`)));
    }
  }
  const chats = await eachOf(
    found.filter(({ id }) => wanted(chatItemId(id))),
    async ({ id, native, bundlePath }): Promise<CollectedFile[]> => {
      const info = await stat(native).catch(() => null);
      if (info === null) return [];
      if (info.size > MAX_CHAT_BYTES) {
        onSkipped?.(`chat ${id}`, tooLarge(info.size, ''));
        return [];
      }
      const content = await readFile(native).then(wholeLines, () => null);
      const facts = content === null ? null : factsOf(content.toString('utf8'));
      if (content === null || facts === null) return [];
      const updatedAt = facts.updatedAt ?? info.mtime.toISOString();
      const file = await packed(bundlePath, content, { ...facts, updatedAt });
      if ('path' in file) return [file];
      onSkipped?.(`chat "${facts.title}"`, tooLarge(file.tooLarge, ' compressed'));
      return [];
    },
  );
  const prompts = target.kind === 'global' && wanted(PROMPTS_ID) ? await typedPrompts(input) : null;
  if (prompts !== null && 'tooLarge' in prompts) {
    onSkipped?.('typed prompts', tooLarge(prompts.tooLarge, ' compressed'));
  }
  return [...chats.flat(), ...(prompts !== null && 'path' in prompts ? [prompts] : [])];
}

const promptsFile = (input: Pick<ChatsInput, 'baseDir' | 'platform'>) =>
  pathsOf(input.platform).join(input.baseDir, 'history.jsonl');

async function typedPrompts(input: ChatsInput) {
  const native = promptsFile(input);
  const info = await stat(native).catch(() => null);
  if (info === null || !info.isFile()) return null;
  if (info.size > MAX_CHAT_BYTES) return { tooLarge: info.size };
  const content = wholeLines(await readFile(native));
  if (content.byteLength === 0) return null;
  const updatedAt = info.mtime.toISOString();
  return packed(PROMPTS_PATH, content, { title: 'Typed prompts', updatedAt });
}

const chatItemId = (sessionId: string) => `chats/${sessionId}`;

/** The thing a saved chat or the typed prompts are, for the list the user ticks. */
export function chatItem(file: CollectedFile): SetupItem {
  const saved = savedIn(file);
  const size = formatSize(
    saved === null ? file.content.byteLength : Math.round(saved.data.length * 0.75),
  );
  const common = {
    group: CHATS_GROUP,
    pickedOnly: true,
    files: [file],
    ...(saved !== null && { fingerprint: saved.sha256 }),
  } as const;
  if (file.path === PROMPTS_PATH) {
    const label = `Prompts you typed (up arrow, Ctrl+R), ${size}`;
    return { ...common, id: PROMPTS_ID, label };
  }
  const parts = file.path.slice(CHATS_PREFIX.length).split('/');
  const id = (parts.at(-1) ?? '').replace(/\.json$/, '');
  // A project's own chats need no project name.
  const project = parts.length > 1 ? `${saved?.project ?? parts[0] ?? ''}: ` : '';
  const label =
    saved === null
      ? `${project}${id}`
      : `${project}${saved.title} (${saved.updatedAt.slice(0, 10)}, ${size})`;
  return { ...common, id: chatItemId(id), label };
}

/** Chats by project, the newest first; the typed prompts before them. */
export function byProjectAndDate(a: SetupItem, b: SetupItem): number {
  const key = (item: SetupItem) => {
    const [file] = item.files;
    const saved = file === undefined ? null : savedIn(file);
    const project = item.id === PROMPTS_ID ? '' : (saved?.project ?? '').toLowerCase();
    return { project, date: saved?.updatedAt ?? '' };
  };
  const [left, right] = [key(a), key(b)];
  if (left.project !== right.project) return left.project < right.project ? -1 : 1;
  return left.date === right.date ? 0 : left.date > right.date ? -1 : 1;
}

/** What to do with a saved chat here. */
type Step =
  /** `extends`: this PC's copy is the start of the saved one, so nothing here is lost. */
  | 'write'
  | 'extends'
  /** The same, or this PC's copy goes on after the saved one. */
  | 'keep'
  /** Each goes on in its own way. */
  | 'differs';

const startsWith = (longer: Uint8Array, start: Uint8Array) =>
  Buffer.from(longer.buffer, longer.byteOffset, start.byteLength).equals(start);

async function stepFor(native: string, saved: Uint8Array): Promise<Step> {
  const here = await readFile(native).catch(() => null);
  if (here === null) return 'write';
  if (here.byteLength >= saved.byteLength) return startsWith(here, saved) ? 'keep' : 'differs';
  return startsWith(saved, here) ? 'extends' : 'differs';
}

/** A file's own content out of its saved form; `null` when it is damaged. */
async function unpacked(saved: Saved): Promise<Uint8Array | null> {
  const packedBytes = Buffer.from(saved.data, 'base64url');
  const content = await unzip(packedBytes, { maxOutputLength: MAX_CHAT_BYTES }).catch(() => null);
  return content !== null && sha256(content) === saved.sha256 ? new Uint8Array(content) : null;
}

/** The lines of both, each once, in the order they were typed. */
export function mergedPrompts(here: string, saved: string): string {
  const mine = here.split('\n').filter((line) => line !== '');
  const known = new Set(mine);
  const added = saved.split('\n').filter((line) => line !== '' && !known.has(line));
  if (added.length === 0) return here;
  const timed = (lines: readonly string[]) => {
    let last = 0;
    return lines.map((line) => {
      const time = valueOrNull(parseJsonWith(JsonObjectSchema, line))?.['timestamp'];
      // A line that cannot be read stays next to the one before it.
      last = typeof time === 'number' ? time : last;
      return { line, time: last };
    });
  };
  const all = [...timed(mine), ...timed(added)].sort((a, b) => a.time - b.time);
  return `${all.map(({ line }) => line).join('\n')}\n`;
}

/** Only the user reads their chats, as Claude Code writes them. */
const PRIVATE = { mode: 0o600, dirMode: 0o700 } as const;

/**
 * Claude Code deletes chats not touched for a while (30 days unless set) and `--continue` opens
 * the last touched one: a pulled chat keeps its time, but is at least this new.
 */
const OLDEST_MS = 7 * 24 * 60 * 60 * 1000;

export interface ChatsDeps extends ChatsInput {
  readonly restorer: Pick<ClaudeCodeRestorer, 'restoreFolder'>;
  readonly now?: () => Date;
}

/** A prompt was typed while the typed prompts were put together. */
class PromptsChangedError extends Error {
  constructor() {
    super('Claude Code kept adding prompts; close it and pull again to add the saved ones.');
    this.name = 'PromptsChangedError';
  }
}

/** A saved chat with its place on this PC. */
interface Chat {
  readonly id: string;
  readonly dir: string;
  readonly saved: Saved;
  readonly content: Uint8Array;
  /** Its bundle path. */
  readonly key: string;
}

/** Puts the picked chats back; asks nothing. */
type RestoreChats = () => Promise<RestoreReport>;

/**
 * The saved chats among `context.files`: where each goes, and what to do with one that went on
 * in its own way on both PCs, asked before anything is written. A chat of a project setup goes
 * where Claude Code looks for this folder's chats; one of a global setup to the folder it had, or
 * to where this PC already has it.
 */
export async function planChats(
  context: Pick<
    RestorePlanContext,
    'files' | 'target' | 'reporter' | 'askConflict' | 'conflictAnswer'
  >,
  deps: ChatsDeps,
  summary: string[] = [],
): Promise<RestoreChats> {
  const path = pathsOf(deps.platform);
  const nothing: RestoreReport = { written: [], skipped: [], backups: [], warnings: [] };
  const files = context.files.filter((file) => isChatPath(file.path));
  if (files.length === 0) return () => Promise.resolve(nothing);

  const { target, reporter } = context;
  const projects = projectsDir(path, deps);
  const here = new Map<string, string>();
  const folders = await readdir(projects).catch(() => []);
  if (target.kind === 'global') {
    for (const folder of folders)
      for (const { id } of await chatsIn(path, path.join(projects, folder), '')) {
        here.set(id, path.join(projects, folder));
      }
  }
  const own = target.kind === 'project' ? await chatsFolder(deps, target.projectDir) : null;

  const chats: Chat[] = [];
  let prompts: Uint8Array | null = null;
  const overwrite = new Set<string>();
  for (const file of files) {
    const saved = savedIn(file);
    const content = saved === null ? null : await unpacked(saved);
    if (saved === null || content === null) {
      reporter.warn(`Not put back, as its saved copy is damaged: ${printableLine(file.path)}`);
      continue;
    }
    if (file.path === PROMPTS_PATH) {
      if (target.kind === 'global') prompts = content;
      continue;
    }
    const parts = file.path.slice(CHATS_PREFIX.length).split('/');
    const id = SESSION_FILE.exec((parts.at(-1) ?? '').replace(/\.json$/, '.jsonl'))?.[1];
    const folder = parts.length === 2 ? parts[0] : undefined;
    const dir =
      target.kind === 'project'
        ? own
        : folder !== undefined && PROJECT_FOLDER.test(folder)
          ? ((id === undefined ? undefined : here.get(id)) ?? path.join(projects, folder))
          : null;
    if (id === undefined || dir === null) {
      reporter.warn(
        `Not put back, as it has no place on this PC: the chat "${printableLine(saved.title)}"`,
      );
      continue;
    }
    if ((await stepFor(path.join(dir, `${id}.jsonl`), content)) === 'differs') {
      const answer = await context.askConflict?.(file.path, {
        overwriteAllowed: true,
        message: `The chat "${printableLine(saved.title)}" went on in its own way on both PCs. Overwrite puts the saved one here and keeps yours as a backup; Merge and Skip leave yours as it is.`,
      });
      if ((answer ?? context.conflictAnswer) === 'overwrite') overwrite.add(id);
    }
    chats.push({ id, dir, saved, content, key: file.path });
  }
  if (chats.length > 0) summary.push(`chats: ${String(chats.length)}`);
  if (prompts !== null) summary.push('the prompts you typed, added to the ones here');

  return async () => {
    const report = {
      written: [] as string[],
      skipped: [] as string[],
      backups: [] as string[],
      warnings: [] as string[],
    };
    const now = (deps.now?.() ?? new Date()).getTime();
    const putBack = async ({ id, dir, saved, content, key }: Chat) => {
      const name = `${id}.jsonl`;
      const native = path.join(dir, name);
      // Looked at again: Claude Code may have written to it since the question.
      const step = await stepFor(native, content);
      if (step === 'keep') return;
      if (step === 'differs' && !overwrite.has(id)) {
        report.skipped.push(key);
        return;
      }
      if (step === 'differs') {
        const done = await deps.restorer.restoreFolder(
          dir,
          [{ path: name, content, executable: false }],
          () => Promise.resolve('overwrite'),
        );
        report.skipped.push(...done.skipped.map(() => key));
        report.backups.push(...done.backups);
        report.warnings.push(...done.warnings);
        if (done.written.length === 0) return;
      } else {
        await writeFileAtomically(native, content, { ...PRIVATE, platform: deps.platform });
      }
      const time = new Date(Math.min(now, Math.max(Date.parse(saved.updatedAt), now - OLDEST_MS)));
      await utimes(native, time, time);
      report.written.push(key);
    };
    // One that cannot be written is skipped with a warning; it never stops the rest of the pull.
    const each = async (key: string, title: string, write: () => Promise<void>) => {
      try {
        await write();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        report.skipped.push(key);
        report.warnings.push(`Skipped ${printableLine(title)}: ${printableLine(reason)}`);
      }
    };
    for (const chat of chats) {
      await each(chat.key, `the chat "${chat.saved.title}"`, () => putBack(chat));
    }
    const typed = prompts;
    if (typed !== null) {
      await each(PROMPTS_PATH, 'the prompts you typed', async () => {
        if (await addPrompts(typed)) report.written.push(PROMPTS_PATH);
      });
    }
    return report;
  };

  /** Adds the prompts this PC does not have; `false`: it has them all. */
  async function addPrompts(saved: Uint8Array): Promise<boolean> {
    const native = promptsFile(deps);
    const text = (content: Uint8Array) => new TextDecoder().decode(content);
    const read = () => readFile(native).catch(() => new Uint8Array());
    // Claude Code adds a line while it runs: looked at once more right before it is replaced.
    for (let tries = 0; ; tries += 1) {
      const before = await read();
      const merged = mergedPrompts(text(before), text(saved));
      if (merged === text(before)) return false;
      try {
        await writeFileAtomically(native, merged, {
          ...PRIVATE,
          platform: deps.platform,
          beforeRename: async () => {
            if (!Buffer.from(before).equals(await read())) throw new PromptsChangedError();
          },
        });
        return true;
      } catch (error) {
        if (!(error instanceof PromptsChangedError) || tries >= 4) throw error;
      }
    }
  }
}

/** What pull says of the chats it put back: how to open them. */
export function chatsNote(files: readonly CollectedFile[], target: ScopeTarget): string | null {
  const ids = files
    .filter((file) => file.path.startsWith(CHATS_PREFIX))
    .map((file) => chatItem(file).id.slice(CHATS_GROUP.length + 1));
  if (ids.length === 0) return null;
  if (target.kind === 'project') {
    return 'Your chats of this project are here. Open one with `claude --resume` in this folder.';
  }
  const [first] = ids;
  return `Your chats are here. Open one with \`claude --resume\` in its project's folder, or from any folder by its id, e.g. \`claude --resume ${first ?? ''}\` (\`agentnomad list --items\` shows the ids).`;
}
