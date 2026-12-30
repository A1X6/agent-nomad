import { join } from 'node:path';

import { BACKUP_MARKER, backupStamp } from '@agentnomad/core';
import * as z from 'zod';

import { writeFileAtomically } from '../../system/files.ts';
import { canonicalJson, parseJsonWith, valueOrNull } from '../../system/json.ts';
import { printableLine } from '../../ui/printable.ts';
import type {
  CollectedFile,
  PickedOnlyOptions,
  RestorePlanContext,
  RestoreReport,
  ScopeTarget,
  SetupItem,
} from '../adapter.ts';
import type { MutableReport } from '../shared/file-writer.ts';
import {
  CHATS_PREFIX,
  chatItemId,
  chatLabel,
  chatThing,
  eachOf,
  MAX_CHAT_BYTES,
  oneLine,
  packed,
  savedIn,
  sha256,
  tooLarge,
  unpacked,
} from '../shared/saved-chats.ts';
import type { OpencodeSessions } from './session-cli.ts';

/*
 * OpenCode chats, saved only when the user picks each one. OpenCode lists chats per project, so
 * they are part of a project's setup, never of the global one. A chat it exports on one PC and
 * imports on another keeps its id and goes on with everything said before (checked on 2.7.0
 * against a stand-in model); it never imports over a chat that is already there.
 */

const SESSION_ID = /^ses_[A-Za-z0-9]{1,64}$/;

/** A saved chat's id from its bundle path; `null`: no chat of OpenCode. */
export function chatIdOf(bundlePath: string): string | null {
  if (!bundlePath.startsWith(CHATS_PREFIX) || !bundlePath.endsWith('.json')) return null;
  const id = bundlePath.slice(CHATS_PREFIX.length, -'.json'.length);
  return SESSION_ID.test(id) ? id : null;
}

/** What of an exported chat is read here; everything else in it is OpenCode's own. */
const ExportSchema = z.looseObject({
  info: z.looseObject({ id: z.string() }),
  messages: z.array(z.looseObject({ id: z.string(), type: z.string().optional() })),
});
type Exported = z.infer<typeof ExportSchema>;

const exportedIn = (text: string | Uint8Array): Exported | null =>
  valueOrNull(parseJsonWith(ExportSchema, text));

/** What was said, whatever the PC and the folder: two copies that agree here are the same chat. */
const says = ({ messages }: Exported) => sha256(new TextEncoder().encode(canonicalJson(messages)));

/** The chat's title, else its first prompt. */
function titleOf(listed: string | undefined, { messages }: Exported): string {
  const typed = messages.find(({ type }) => type === 'user')?.['text'];
  return oneLine(listed ?? (typeof typed === 'string' ? typed : '')) || 'Untitled chat';
}

const reasonOf = (error: unknown) =>
  printableLine(error instanceof Error ? error.message : String(error));

/** The chats of this project the user may pick; only wanted ones are read. */
export async function collectChats(
  target: ScopeTarget,
  sessions: OpencodeSessions | null,
  { wanted, onSkipped }: PickedOnlyOptions,
): Promise<CollectedFile[]> {
  if (target.kind === 'global' || sessions === null) return [];
  const { projectDir } = target;
  const listed = await sessions.list(projectDir).catch((error: unknown) => {
    onSkipped?.('past chats', reasonOf(error));
    return [];
  });
  const files = await eachOf(
    listed.filter(({ id }) => SESSION_ID.test(id) && wanted(chatItemId(id))),
    async ({ id, title, updated }): Promise<CollectedFile[]> => {
      const name = `chat "${oneLine(title ?? id)}"`;
      try {
        const text = await sessions.read(id, projectDir);
        const chat = text === null ? null : exportedIn(text);
        if (text === null || chat === null || chat.messages.length === 0) return [];
        const content = new TextEncoder().encode(text);
        if (content.byteLength > MAX_CHAT_BYTES) {
          onSkipped?.(name, tooLarge(content.byteLength, ''));
          return [];
        }
        const file = await packed(`${CHATS_PREFIX}${id}.json`, content, {
          title: titleOf(title, chat),
          updatedAt: new Date(updated).toISOString(),
          says: says(chat),
        });
        if ('path' in file) return [file];
        onSkipped?.(name, tooLarge(file.tooLarge, ' compressed'));
      } catch (error) {
        onSkipped?.(name, reasonOf(error));
      }
      return [];
    },
  );
  return files.flat();
}

/** The thing a saved chat is, for the list the user ticks. */
export function chatItem(id: string, file: CollectedFile): SetupItem {
  const { saved, size, common } = chatThing(file);
  return { ...common, id: chatItemId(id), label: chatLabel(id, saved, size) };
}

/** The newest chats first. */
export function byDate(a: SetupItem, b: SetupItem): number {
  const date = ({ files: [file] }: SetupItem) =>
    (file === undefined ? null : savedIn(file))?.updatedAt ?? '';
  return date(a) === date(b) ? 0 : date(a) > date(b) ? -1 : 1;
}

export interface ChatsDeps {
  readonly sessions: () => Promise<OpencodeSessions | null>;
  /** Where the backup of a replaced chat goes: OpenCode's config folder. */
  readonly baseDir: string;
  readonly platform: NodeJS.Platform;
  readonly now: () => Date;
}

/** A saved chat to put back, and the copy here it replaces. */
interface Chat {
  readonly key: string;
  readonly id: string;
  readonly title: string;
  readonly exported: string;
  readonly replaces: boolean;
}

/**
 * The saved chats among `context.files`, and what to do with one that is here already: kept when
 * it holds all of the saved one, else asked about before anything is written.
 */
export async function planChats(
  context: Pick<
    RestorePlanContext,
    'files' | 'target' | 'reporter' | 'askConflict' | 'conflictAnswer'
  >,
  deps: ChatsDeps,
  summary: string[],
): Promise<() => Promise<RestoreReport>> {
  const { target, reporter } = context;
  const report: MutableReport = { written: [], skipped: [], backups: [], warnings: [] };
  const files = context.files.filter((file) => chatIdOf(file.path) !== null);
  if (target.kind === 'global' || files.length === 0) return () => Promise.resolve(report);
  const { projectDir } = target;
  const sessions = await deps.sessions();
  if (sessions === null) {
    reporter.warn(
      'Saved chats are not put back: OpenCode 2 is not on this PC. Install it and pull again.',
    );
    return () => Promise.resolve({ ...report, skipped: files.map((file) => file.path) });
  }

  const chats: Chat[] = [];
  for (const file of files) {
    const id = chatIdOf(file.path) ?? '';
    const saved = savedIn(file);
    const content = saved === null ? null : await unpacked(saved);
    const chat = content === null ? null : exportedIn(content);
    if (saved === null || content === null || chat?.info.id !== id) {
      reporter.warn(`Not put back, as its saved copy is damaged: ${printableLine(file.path)}`);
      continue;
    }
    const title = printableLine(saved.title);
    let text: string | null;
    try {
      text = await sessions.read(id, projectDir);
    } catch (error) {
      report.skipped.push(file.path);
      report.warnings.push(`Skipped the chat "${title}": ${reasonOf(error)}`);
      continue;
    }
    const here = text === null ? null : exportedIn(text);
    const mine = new Set(here?.messages.map((message) => message.id));
    if (here !== null && chat.messages.every((message) => mine.has(message.id))) continue;
    if (text !== null) {
      const theirs = new Set(chat.messages.map((message) => message.id));
      const news = [...mine].every((message) => theirs.has(message))
        ? 'has more in its saved copy than on this PC'
        : 'went on in its own way on both PCs';
      const answer = await context.askConflict?.(file.path, {
        overwriteAllowed: true,
        message: `The chat "${title}" ${news}. Overwrite puts the saved one here and keeps yours as a backup file, without the chats of its subagents; Merge and Skip leave yours as it is.`,
      });
      if ((answer ?? context.conflictAnswer) !== 'overwrite') {
        report.skipped.push(file.path);
        report.warnings.push(
          `Left as it is: the chat "${title}" ${news}. To take the saved one, pull again and answer Overwrite (or use --overwrite).`,
        );
        continue;
      }
    }
    chats.push({
      key: file.path,
      id,
      title,
      exported: new TextDecoder().decode(content),
      replaces: text !== null,
    });
  }
  if (chats.length > 0) summary.push(`chats: ${String(chats.length)}`);

  /** Puts the saved chat in place of the one here, which is kept in a file first. */
  async function replace(from: OpencodeSessions, chat: Chat): Promise<void> {
    // Read again: OpenCode may have added to it since the question.
    const mine = await from.read(chat.id, projectDir);
    if (mine === null) {
      await from.add(chat.exported, projectDir);
      return;
    }
    const backup = join(deps.baseDir, `${chat.id}.json${BACKUP_MARKER}${backupStamp(deps.now())}`);
    await writeFileAtomically(backup, mine, {
      mode: 0o600,
      dirMode: 0o700,
      platform: deps.platform,
    });
    report.backups.push(backup);
    await from.remove(chat.id, projectDir);
    try {
      await from.add(chat.exported, projectDir);
    } catch (error) {
      await from.add(mine, projectDir);
      throw error;
    }
  }

  return async () => {
    for (const chat of chats) {
      // One that cannot be written is skipped with a warning; it never stops the rest.
      try {
        if (chat.replaces) await replace(sessions, chat);
        else await sessions.add(chat.exported, projectDir);
        report.written.push(chat.key);
      } catch (error) {
        report.skipped.push(chat.key);
        report.warnings.push(`Skipped the chat "${chat.title}": ${reasonOf(error)}`);
      }
    }
    return report;
  };
}

/** What pull says of the chats it put back: how to open them. */
export const chatsNote = (written: readonly string[]): string | null =>
  written.some((path) => chatIdOf(path) !== null)
    ? 'Your chats of this project are here. Open one with /sessions in OpenCode, started in this folder.'
    : null;
