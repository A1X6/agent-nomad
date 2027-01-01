import { appendFile, open, readdir, readFile, utimes } from 'node:fs/promises';
import type { PlatformPath } from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';

import { writeFileAtomically } from '../../system/files.ts';
import { isJsonObject, JsonObjectSchema, parseJsonWith, valueOrNull } from '../../system/json.ts';
import { printableLine } from '../../ui/printable.ts';
import type {
  CollectedFile,
  PickedOnlyOptions,
  RestorePlanContext,
  RestoreReport,
  ScopeTarget,
  SetupItem,
} from '../adapter.ts';
import { foldedName } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import type { createFileWriter, MutableReport } from '../shared/file-writer.ts';
import {
  CHATS_PREFIX,
  chatConflictMessage,
  chatItemId,
  chatLabel,
  chatStep,
  chatThing,
  eachOf,
  MAX_CHAT_BYTES,
  oneLine,
  packed,
  PRIVATE_FILE,
  savedIn,
  sha256,
  tooLarge,
  unpacked,
  wholeLines,
  type Saved,
} from '../shared/saved-chats.ts';

/*
 * Codex chats, saved only when the user picks each one. Codex keeps a chat in
 * `sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl` (older ones compressed, `.zst`) and
 * its name in `session_index.jsonl`; its databases are made again from these. A chat is listed
 * by the folder written inside it, so that folder becomes the one of this PC (0.180.0, checked
 * against a stand-in model).
 */

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ROLLOUT = new RegExp(
  `^rollout-(\\d{4})-(\\d{2})-(\\d{2})T\\d{2}-\\d{2}-\\d{2}-(${ID})(?:_${ID})?\\.jsonl(\\.zst)?$`,
);
const SAVED = new RegExp(`^${CHATS_PREFIX}(${ID})\\.json$`);
const INDEX = 'session_index.jsonl';

/** A saved chat's id from its bundle path; `null`: no chat. */
export const chatIdOf = (bundlePath: string): string | null => SAVED.exec(bundlePath)?.[1] ?? null;

export interface ChatPlaces {
  /** Codex's folder. */
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

/** The folder a chat's own folder is told from: the project, or the home folder. */
const rootOf = (target: ScopeTarget, { homedir }: ChatPlaces) =>
  target.kind === 'project' ? target.projectDir : homedir;

interface ChatFile {
  readonly id: string;
  readonly native: string;
  readonly name: string;
}

/** Every chat file of this PC by the chat's id; an archived one counts as well. */
async function chatFiles(
  path: PlatformPath,
  { baseDir }: ChatPlaces,
): Promise<Map<string, ChatFile[]>> {
  const found = new Map<string, ChatFile[]>();
  const walk = async (folder: string, depth: number): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const native = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) await walk(native, depth - 1);
        continue;
      }
      const id = entry.isFile() ? ROLLOUT.exec(entry.name)?.[4] : undefined;
      if (id === undefined) continue;
      found.set(id, [...(found.get(id) ?? []), { id, native, name: entry.name }]);
    }
  };
  await walk(path.join(baseDir, 'sessions'), 3);
  await walk(path.join(baseDir, 'archived_sessions'), 3);
  return found;
}

/** Node reads Codex's compressed chats from 22.15 on. */
const { zstdDecompress } = zlib as { zstdDecompress?: typeof zlib.zstdDecompress };

/** A chat's file as text lines, or why it cannot be read here. */
async function contentOf(file: ChatFile): Promise<Buffer | { readonly reason: string }> {
  const raw = await readFile(file.native);
  if (raw.byteLength > MAX_CHAT_BYTES) return { reason: tooLarge(raw.byteLength, '') };
  if (!file.name.endsWith('.zst')) return wholeLines(raw);
  if (zstdDecompress === undefined) {
    return {
      reason: 'Codex has compressed it, and this Node.js cannot read that; use 22.15 or newer',
    };
  }
  const options = { maxOutputLength: MAX_CHAT_BYTES };
  return wholeLines(await promisify(zstdDecompress)(raw, options));
}

const lineIn = (text: string) => valueOrNull(parseJsonWith(JsonObjectSchema, text));

/** The most of a chat's first line that is read to see whose it is. */
const MAX_HEAD_BYTES = 4 * 1024 * 1024;

/** What the first line of a chat says of it; `null` when it is not one of Codex. */
async function headOf(file: ChatFile): Promise<Record<string, unknown> | null> {
  let text: string;
  if (file.name.endsWith('.zst')) {
    const content = await contentOf(file);
    if ('reason' in content) return null;
    text = content.toString('utf8');
  } else {
    const handle = await open(file.native);
    try {
      const chunk = Buffer.alloc(64 * 1024);
      const read: Buffer[] = [];
      for (let size = 0; size < MAX_HEAD_BYTES;) {
        const { bytesRead } = await handle.read(chunk);
        if (bytesRead === 0) break;
        const part = Buffer.from(chunk.subarray(0, bytesRead));
        read.push(part);
        size += bytesRead;
        if (part.includes(0x0a)) break;
      }
      text = Buffer.concat(read).toString('utf8');
    } finally {
      await handle.close();
    }
  }
  const line = lineIn(text.slice(0, Math.max(0, text.indexOf('\n'))));
  const payload = line?.['type'] === 'session_meta' ? line['payload'] : undefined;
  return isJsonObject(payload) ? payload : null;
}

/**
 * A chat a person had: not a run of `codex exec`, nor one of a subagent. The apps write
 * `{ "custom": "chatgpt" }` (rollout at 0.180.0).
 */
function isOwnChat({ source, parent_thread_id: parent }: Record<string, unknown>): boolean {
  const own = isJsonObject(source)
    ? ['atlas', 'chatgpt'].some((app) => source['custom'] === app)
    : typeof source === 'string' && !['exec', 'mcp', 'unknown'].includes(source);
  return own && typeof parent !== 'string';
}

/** `folder` with its start `from` as `to`, in the way `to` is written; `null`: it is elsewhere. */
export function movedFolder(folder: string, from: string, to: string): string | null {
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(from);
  const plain = (text: string) => {
    const slashed = windows ? text.replaceAll('\\', '/') : text;
    return slashed.replace(/\/+$/, '');
  };
  const [folderHere, start] = [plain(folder), plain(from)];
  const fold = windows ? foldedName : (text: string) => text;
  if (fold(folderHere) !== fold(start) && !fold(folderHere).startsWith(`${fold(start)}/`)) {
    return null;
  }
  const rest = folderHere.slice(start.length);
  return to + (/^[a-z]:[\\/]|^\\\\/i.test(to) ? rest.replaceAll('/', '\\') : rest);
}

/** The lines that say where a chat runs, and the keys in them that do. */
const PLACE_LINE = /"type":"(session_meta|turn_context|thread_settings_applied)"/;
const PLACE_KEYS: ReadonlySet<string> = new Set([
  'cwd',
  'runtime_workspace_roots',
  'workspace_roots',
]);

/** A chat with the folder it runs in moved from `from` to `to`; what was said stays as it is. */
export function movedChat(text: string, from: string, to: string): string {
  const moved = (value: unknown): unknown =>
    typeof value === 'string'
      ? (movedFolder(value, from, to) ?? value)
      : Array.isArray(value)
        ? value.map(moved)
        : value;
  return text
    .split('\n')
    .map((line) =>
      PLACE_LINE.test(line.slice(0, 400)) && lineIn(line) !== null
        ? JSON.stringify(JSON.parse(line), (key, value: unknown) =>
            PLACE_KEYS.has(key) ? moved(value) : value,
          )
        : line,
    )
    .join('\n');
}

/** Stands for the folder when two copies are compared. */
const ANY_FOLDER = '/project';
const compared = (content: Uint8Array, root: string): Uint8Array =>
  new TextEncoder().encode(movedChat(new TextDecoder().decode(content), root, ANY_FOLDER));

/** The first thing a person typed. */
function firstPrompt(text: string): string {
  for (const line of text.split('\n')) {
    if (!line.includes('"UserMessage"') && !line.includes('"user_message"')) continue;
    const payload = lineIn(line)?.['payload'];
    if (!isJsonObject(payload)) continue;
    const item = isJsonObject(payload['item']) ? payload['item'] : payload;
    const parts = Array.isArray(item['content']) ? (item['content'] as unknown[]) : [];
    const typed =
      typeof item['message'] === 'string'
        ? item['message']
        : parts.flatMap((part) => (isJsonObject(part) ? [part['text']] : [])).find(Boolean);
    if (typeof typed === 'string' && typed.trim() !== '') return typed;
  }
  return '';
}

/** The names the user gave chats, by id: the last one of each counts. */
async function namesOfChats(path: PlatformPath, { baseDir }: ChatPlaces) {
  const text = await readFile(path.join(baseDir, INDEX), 'utf8').catch(() => '');
  const names = new Map<string, { readonly name: string; readonly line: string }>();
  for (const line of text.split('\n')) {
    const entry = line === '' ? null : lineIn(line);
    if (typeof entry?.['id'] === 'string' && typeof entry['thread_name'] === 'string') {
      names.set(entry['id'], { name: entry['thread_name'], line });
    }
  }
  return names;
}

/** The time of the last line that has one. */
const lastTime = (text: string) =>
  [...text.slice(-200_000).matchAll(/"timestamp":"(\d{4}-[^"]+Z)"/g)].at(-1)?.[1];

/**
 * The chats the user may pick: of this project, or every one for a global setup. Only wanted
 * ones are read whole.
 */
export async function collectChats(
  target: ScopeTarget,
  places: ChatPlaces,
  { wanted, onSkipped }: PickedOnlyOptions,
): Promise<CollectedFile[]> {
  const path = pathsOf(places.platform);
  const root = rootOf(target, places);
  const [files, names] = await Promise.all([chatFiles(path, places), namesOfChats(path, places)]);
  const all = [...files].filter(([id]) => wanted(chatItemId(id)));
  const chats = await eachOf(all, async ([id, copies]): Promise<CollectedFile[]> => {
    const skip = (title: string, reason: string) => {
      onSkipped?.(`chat "${oneLine(title)}"`, printableLine(reason));
      return [];
    };
    const [file] = copies;
    const name = names.get(id)?.name;
    try {
      const head = file === undefined ? null : await headOf(file);
      const cwd = head?.['cwd'];
      if (file === undefined || head === null || typeof cwd !== 'string') return [];
      if (!isOwnChat(head)) return [];
      if (target.kind === 'project' && movedFolder(cwd, root, ANY_FOLDER) === null) return [];
      if (copies.length > 1) return skip(name ?? id, 'it went back to an earlier point in Codex');
      if (head['history_base'] !== undefined && head['history_base'] !== null) {
        return skip(name ?? id, 'it goes on from another chat, which it needs');
      }
      const content = await contentOf(file);
      if ('reason' in content) return skip(name ?? id, content.reason);
      const text = content.toString('utf8');
      const title = oneLine(name ?? firstPrompt(text)) || 'Untitled chat';
      const saved = await packed(`${CHATS_PREFIX}${id}.json`, content, {
        title,
        ...(target.kind === 'global' && {
          project: cwd.split(/[\\/]/).filter(Boolean).pop(),
        }),
        updatedAt: lastTime(text) ?? new Date().toISOString(),
        says: sha256(compared(content, root)),
        own: {
          file: file.name.replace(/\.zst$/, ''),
          root,
          ...(name !== undefined && { name: names.get(id)?.line ?? '' }),
        },
      });
      return 'path' in saved ? [saved] : skip(title, tooLarge(saved.tooLarge, ' compressed'));
    } catch (error) {
      return skip(name ?? id, error instanceof Error ? error.message : String(error));
    }
  });
  return chats.flat();
}

/** The thing a saved chat is, for the list the user ticks. */
export function chatItem(id: string, file: CollectedFile): SetupItem {
  const { saved, size, common } = chatThing(file);
  const project = saved?.project === undefined ? '' : `${saved.project}: `;
  return { ...common, id: chatItemId(id), label: `${project}${chatLabel(id, saved, size)}` };
}

export interface ChatsDeps extends ChatPlaces {
  readonly writer: Pick<ReturnType<typeof createFileWriter>, 'restoreFolder'>;
}

/** A saved chat with its place on this PC. */
interface Chat {
  readonly key: string;
  readonly id: string;
  readonly saved: Saved;
  readonly folder: string;
  readonly name: string;
  /** As it is written here. */
  readonly content: Uint8Array;
  readonly overwrite: boolean;
}

/**
 * The saved chats among `context.files`: where each goes, and what to do with one that went on
 * in its own way on both PCs, asked before anything is written.
 */
export async function planChats(
  context: Pick<
    RestorePlanContext,
    'files' | 'target' | 'reporter' | 'askConflict' | 'conflictAnswer'
  >,
  deps: ChatsDeps,
  summary: string[],
): Promise<() => Promise<RestoreReport>> {
  const report: MutableReport = { written: [], skipped: [], backups: [], warnings: [] };
  const files = context.files.filter((file) => chatIdOf(file.path) !== null);
  if (files.length === 0) return () => Promise.resolve(report);
  const path = pathsOf(deps.platform);
  const root = rootOf(context.target, deps);
  const here = await chatFiles(path, deps);

  const stepFor = async (native: string, content: Uint8Array) => {
    const mine = await readFile(native).then(wholeLines, () => null);
    return chatStep(mine === null ? null : compared(mine, root), compared(content, root));
  };

  const chats: Chat[] = [];
  for (const file of files) {
    const id = chatIdOf(file.path) ?? '';
    const saved = savedIn(file);
    const original = saved === null ? null : await unpacked(saved);
    const name = saved?.own?.['file'] ?? '';
    const [, year, month, day, ofName] = ROLLOUT.exec(name) ?? [];
    if (saved === null || original === null || ofName !== id || name.endsWith('.zst')) {
      context.reporter.warn(
        `Not put back, as its saved copy is damaged: ${printableLine(file.path)}`,
      );
      continue;
    }
    const from = saved.own?.['root'] ?? root;
    const moved = movedChat(new TextDecoder().decode(original), from, root);
    const content = new TextEncoder().encode(moved);
    const [mine] = here.get(id) ?? [];
    if (mine?.name.endsWith('.zst')) {
      // Codex packed it away here, so nobody went on with it; it is there and stays.
      continue;
    }
    const folder =
      mine === undefined
        ? path.join(deps.baseDir, 'sessions', year ?? '', month ?? '', day ?? '')
        : path.dirname(mine.native);
    let overwrite = false;
    if ((await stepFor(path.join(folder, mine?.name ?? name), content)) === 'differs') {
      const answer = await context.askConflict?.(file.path, {
        overwriteAllowed: true,
        message: chatConflictMessage(saved.title),
      });
      overwrite = (answer ?? context.conflictAnswer) === 'overwrite';
    }
    chats.push({ key: file.path, id, saved, folder, name: mine?.name ?? name, content, overwrite });
  }
  if (chats.length > 0) summary.push(`chats: ${String(chats.length)}`);

  async function putBack(chat: Chat): Promise<void> {
    const native = path.join(chat.folder, chat.name);
    // Looked at again: Codex may have written to it since the question.
    const step = await stepFor(native, chat.content);
    if (step === 'differs' && !chat.overwrite) {
      report.skipped.push(chat.key);
      return;
    }
    if (step === 'differs') {
      const done = await deps.writer.restoreFolder(
        chat.folder,
        [{ path: chat.name, content: chat.content, executable: false }],
        () => Promise.resolve('overwrite'),
      );
      report.backups.push(...done.backups);
      report.warnings.push(...done.warnings);
      if (done.written.length === 0) {
        report.skipped.push(chat.key);
        return;
      }
    } else if (step !== 'keep') {
      await writeFileAtomically(native, chat.content, { ...PRIVATE_FILE, platform: deps.platform });
    }
    const named = await addName(chat);
    if (step === 'keep' && !named) return;
    if (step !== 'keep') {
      const time = new Date(Math.min(Date.now(), Date.parse(chat.saved.updatedAt)));
      await utimes(native, time, time);
    }
    report.written.push(chat.key);
  }

  /** Gives the chat its saved name, unless it has one here. */
  async function addName({ id, saved }: Chat): Promise<boolean> {
    const line = saved.own?.['name'];
    const entry = line === undefined ? null : lineIn(line);
    if (entry?.['id'] !== id || typeof entry['thread_name'] !== 'string') return false;
    if ((await namesOfChats(path, deps)).has(id)) return false;
    const { thread_name, updated_at } = entry;
    await appendFile(
      path.join(deps.baseDir, INDEX),
      `${JSON.stringify({ id, thread_name, updated_at })}\n`,
      { mode: PRIVATE_FILE.mode },
    );
    return true;
  }

  return async () => {
    for (const chat of chats) {
      // One that cannot be written is skipped with a warning; it never stops the rest.
      try {
        await putBack(chat);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        report.skipped.push(chat.key);
        report.warnings.push(
          `Skipped the chat "${printableLine(chat.saved.title)}": ${printableLine(reason)}`,
        );
      }
    }
    return report;
  };
}

/** What pull says of the chats it put back: how to open them. */
export function chatsNote(written: readonly string[], target: ScopeTarget): string | null {
  const [first] = written.flatMap((path) => chatIdOf(path) ?? []);
  if (first === undefined) return null;
  return target.kind === 'project'
    ? 'Your chats of this project are here. Open one with `codex resume` in this folder.'
    : `Your chats are here. Open one with \`codex resume\` in its project's folder, or by its id: \`codex resume ${first}\`.`;
}
