import { sameBytes } from '@agentnomad/contracts';
import { strFromU8, strToU8 } from 'fflate';

import { isPlainObject } from './json-text.ts';
import type { FileConflict, MergeStrategy, PlannedWrite } from './merge.ts';
import {
  hasUnsafeNumber,
  settingsFormatOf,
  settingsText,
  type SettingsFormat,
} from './settings-format.ts';

/**
 * Suffixes for files the merge strategies create. They go after the original extension,
 * so Claude Code never loads a backup or copy as a real skill, command or agent. Collectors
 * skip files with these markers (T25, T26).
 */
export const BACKUP_MARKER = '.agentnomad-backup-';
export const INCOMING_MARKER = '.agentnomad-incoming-';

export interface MergeStrategyOptions {
  /** Clock for backup and copy names; injectable so tests are deterministic. */
  readonly now?: () => Date;
}

export interface MergeStrategies {
  readonly jsonMerge: MergeStrategy;
  readonly tomlMerge: MergeStrategy;
  readonly textSideBySide: MergeStrategy;
  readonly overwrite: MergeStrategy;
}

/** `2026-09-24T17:42:50.123Z` to `20260924T174250Z`: sortable, and no colons (Windows-safe). */
export function backupStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
}

/**
 * The file as a settings object, or `undefined` when it cannot be read as one or holds a number a
 * merge would change (such files are kept side by side instead).
 */
function settingsIn(format: SettingsFormat, bytes: Uint8Array) {
  const value = format.parse(strFromU8(bytes));
  return value !== undefined && !hasUnsafeNumber(value) ? value : undefined;
}

/**
 * Merges key by key: objects merge recursively, everything else (including arrays) is
 * replaced by the incoming value. Built through a Map and `Object.fromEntries`, so a key
 * named `__proto__` stays plain data and cannot change other objects.
 */
function deepMerge(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const merged = new Map<string, unknown>(Object.entries(existing));
  for (const [key, value] of Object.entries(incoming)) {
    const current = merged.get(key);
    merged.set(
      key,
      isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value,
    );
  }
  return Object.fromEntries(merged);
}

/**
 * The conflict strategies (T11): JSON and TOML merge by key, text side by side, overwrite with a
 * backup. All pure: they return planned writes.
 */
export function createMergeStrategies(options: MergeStrategyOptions = {}): MergeStrategies {
  const now = options.now ?? (() => new Date());

  const textSideBySide: MergeStrategy = {
    name: 'text-side-by-side',
    appliesTo: () => true,
    resolve: ({ path, existing, incoming }: FileConflict): readonly PlannedWrite[] =>
      sameBytes(existing, incoming)
        ? []
        : [{ path: `${path}${INCOMING_MARKER}${backupStamp(now())}`, content: incoming }],
  };

  const overwrite: MergeStrategy = {
    name: 'overwrite',
    appliesTo: () => true,
    resolve: ({ path, existing, incoming }: FileConflict): readonly PlannedWrite[] =>
      sameBytes(existing, incoming)
        ? []
        : [
            { path: `${path}${BACKUP_MARKER}${backupStamp(now())}`, content: existing },
            { path, content: incoming },
          ],
  };

  /** Merges key by key; a file with comments is changed in place, so the user's comments stay. */
  const mergeByKey = (name: string, files: RegExp): MergeStrategy => ({
    name,
    appliesTo: (path) => files.test(path),
    resolve(conflict: FileConflict): readonly PlannedWrite[] {
      if (sameBytes(conflict.existing, conflict.incoming)) return [];
      const format = settingsFormatOf(conflict.path);
      const existing = settingsIn(format, conflict.existing);
      const incoming = settingsIn(format, conflict.incoming);
      // Cannot merge safely: keep the existing file and write the incoming one next to it.
      if (!existing || !incoming) return textSideBySide.resolve(conflict);

      const merged = deepMerge(existing, incoming);
      const content = strToU8(settingsText(conflict.path, merged, strFromU8(conflict.existing)));
      return sameBytes(content, conflict.existing) ? [] : [{ path: conflict.path, content }];
    },
  });

  return {
    jsonMerge: mergeByKey('json-merge', /\.jsonc?$/i),
    tomlMerge: mergeByKey('toml-merge', /\.toml$/i),
    textSideBySide,
    overwrite,
  };
}

/** The strategies a restorer chooses from; an agent passes the merges its files need. */
export interface MergeChoices {
  /** Format-aware merges in order of preference, e.g. `[jsonMerge]`. */
  readonly merges: readonly MergeStrategy[];
  /** For "merge" when none of `merges` applies: keep both copies. */
  readonly fallback: MergeStrategy;
  /** For "overwrite". */
  readonly overwrite: MergeStrategy;
}

/**
 * The strategy for the user's choice: "overwrite" always overwrites (with a backup);
 * "merge" uses the first of `merges` that applies to the file and keeps both copies of
 * everything else.
 */
export function selectMergeStrategy(
  choices: MergeChoices,
  choice: 'merge' | 'overwrite',
  path: string,
): MergeStrategy {
  if (choice === 'overwrite') return choices.overwrite;
  return choices.merges.find((strategy) => strategy.appliesTo(path)) ?? choices.fallback;
}
