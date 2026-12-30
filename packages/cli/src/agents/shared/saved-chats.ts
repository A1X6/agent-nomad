import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import { MAX_BUNDLE_BYTES } from '@agentnomad/contracts';
import * as z from 'zod';

import { parseJsonWith, valueOrNull } from '../../system/json.ts';
import { formatSize } from '../../ui/format-size.ts';
import { printableLine } from '../../ui/printable.ts';
import { RESERVED_DIR, type CollectedFile, type SetupItem } from '../adapter.ts';
import { jsonFile } from './file-gathering.ts';

/*
 * Past chats in a saved setup, for any agent: one small JSON file per chat, with the agent's own
 * copy of it compressed inside. How an agent keeps its chats is the agent's own code.
 */

/** The group chats are listed under. */
export const CHATS_GROUP = 'chats';

/** One file per chat: in a project setup `<id>.json`, in a global one `<folder>/<id>.json`. */
export const CHATS_PREFIX = `${RESERVED_DIR}/chats/`;
/** Chats over this are never read whole, on push or when unpacked by pull. */
export const MAX_CHAT_BYTES = 64 * 1024 * 1024;
/** How many chats are read and compressed at once. */
const AT_ONCE = 4;
const TITLE_LENGTH = 60;

/**
 * A saved chat. `data` is its file compressed, as base64url: that alphabet has no `/`, so making
 * the bundle's home paths portable can never change it.
 */
const SavedSchema = z.looseObject({
  title: z.string(),
  /** The name of the folder it was started in. */
  project: z.string().optional(),
  updatedAt: z.iso.datetime(),
  /** What two copies are compared by, when their own files differ and still say the same. */
  says: z.string().optional(),
  /** Facts of the agent's own, e.g. the chat's file name there. */
  own: z.record(z.string(), z.string()).optional(),
  /** Of the file itself, before compression. */
  bytes: z.int().min(1).max(MAX_CHAT_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  data: z.string().regex(/^[A-Za-z0-9_-]+$/),
});
export type Saved = z.infer<typeof SavedSchema>;

const zip = promisify(gzip);
const unzip = promisify(gunzip);
export const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');

/** Read once per file: a list of chats asks for the same one many times. */
const savedByFile = new WeakMap<CollectedFile, { readonly saved: Saved | null }>();

export function savedIn(file: CollectedFile): Saved | null {
  const known = savedByFile.get(file);
  if (known !== undefined) return known.saved;
  const saved = valueOrNull(parseJsonWith(SavedSchema, file.content));
  savedByFile.set(file, { saved });
  return saved;
}

export const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
};

/** Runs `work` on each of `all`, at most {@link AT_ONCE} at a time; the order is kept. */
export async function eachOf<T, R>(all: readonly T[], work: (one: T) => Promise<R>): Promise<R[]> {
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

/** The saved form of a file; `null` when it is too large even compressed. */
export async function packed(
  bundlePath: string,
  content: Uint8Array,
  facts: Pick<Saved, 'title' | 'updatedAt' | 'says' | 'own'> & {
    readonly project?: string | undefined;
  },
): Promise<CollectedFile | { readonly tooLarge: number }> {
  const data = await zip(content);
  if (data.byteLength >= MAX_BUNDLE_BYTES) return { tooLarge: data.byteLength };
  const saved: Saved = {
    title: facts.title,
    ...(facts.project !== undefined && { project: facts.project }),
    updatedAt: facts.updatedAt,
    ...(facts.says !== undefined && { says: facts.says }),
    ...(facts.own !== undefined && { own: facts.own }),
    bytes: content.byteLength,
    sha256: sha256(content),
    data: data.toString('base64url'),
  };
  return jsonFile(bundlePath, saved);
}

export const tooLarge = (size: number, how: string) =>
  `it is ${formatSize(size)}${how}, and a saved setup holds ${formatSize(MAX_BUNDLE_BYTES)}`;

export const chatItemId = (sessionId: string) => `chats/${sessionId}`;

/** A file's own content out of its saved form; `null` when it is damaged. */
export async function unpacked(saved: Saved): Promise<Uint8Array | null> {
  const packedBytes = Buffer.from(saved.data, 'base64url');
  const content = await unzip(packedBytes, { maxOutputLength: MAX_CHAT_BYTES }).catch(() => null);
  return content !== null && sha256(content) === saved.sha256 ? new Uint8Array(content) : null;
}

/** How big a saved chat is in the setup, as shown. */
const savedSize = (file: CollectedFile, saved: Saved | null) =>
  formatSize(saved === null ? file.content.byteLength : Math.round(saved.data.length * 0.75));

/** What every saved chat's thing has in common, and its size as text. */
export function chatThing(file: CollectedFile): {
  readonly saved: Saved | null;
  readonly size: string;
  readonly common: Pick<SetupItem, 'group' | 'pickedOnly' | 'fingerprint' | 'files'>;
} {
  const saved = savedIn(file);
  return {
    saved,
    size: savedSize(file, saved),
    common: {
      group: CHATS_GROUP,
      pickedOnly: true,
      files: [file],
      ...(saved !== null && { fingerprint: saved.says ?? saved.sha256 }),
    },
  };
}

/** `Fix the build (2026-12-28, 12 KB)`; a copy that cannot be read by its id. */
export const chatLabel = (id: string, saved: Saved | null, size: string): string =>
  saved === null ? id : `${saved.title} (${saved.updatedAt.slice(0, 10)}, ${size})`;

/** The newest chats first. */
export function byDate(a: SetupItem, b: SetupItem): number {
  const date = ({ files: [file] }: SetupItem) =>
    (file === undefined ? null : savedIn(file))?.updatedAt ?? '';
  return date(a) === date(b) ? 0 : date(a) > date(b) ? -1 : 1;
}

/** What to do with a saved chat here. */
export type ChatStep =
  /** `extends`: this PC's copy is the start of the saved one, so nothing here is lost. */
  | 'write'
  | 'extends'
  /** The same, or this PC's copy goes on after the saved one. */
  | 'keep'
  /** Each goes on in its own way. */
  | 'differs';

const startsWith = (longer: Uint8Array, start: Uint8Array) =>
  Buffer.from(longer.buffer, longer.byteOffset, start.byteLength).equals(start);

/** For a chat whose file only grows; `here`: this PC's copy, `null` when it has none. */
export function chatStep(here: Uint8Array | null, saved: Uint8Array): ChatStep {
  if (here === null) return 'write';
  if (here.byteLength >= saved.byteLength) return startsWith(here, saved) ? 'keep' : 'differs';
  return startsWith(saved, here) ? 'extends' : 'differs';
}

/** A chat's file without a last line that is still being written. */
export const wholeLines = (content: Buffer) => content.subarray(0, content.lastIndexOf(0x0a) + 1);

/** Only the user reads their chats, as the agents write them. */
export const PRIVATE_FILE = { mode: 0o600, dirMode: 0o700 } as const;

/** What pull asks about a chat that has no copy with all of it. */
export const chatConflictMessage = (title: string): string =>
  `The chat "${printableLine(title)}" went on in its own way on both PCs. Overwrite puts the saved one here and keeps yours as a backup; Merge and Skip leave yours as it is.`;
