import { sameBytes } from '@agentnomad/contracts';
import { strFromU8, strToU8 } from 'fflate';

import { isPlainObject, same } from './json-text.ts';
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
  /** Settings a merge does not mix. */
  readonly whole?: readonly WholeSetting[];
  /** Lists a merge puts together (`permissions.deny`), so that it takes no protection away. */
  readonly joined?: readonly string[];
}

/**
 * A setting that is one thing: half of one server and half of another is no server, and this PC's key
 * must never go to another address. It is taken whole, always (as rules are, whose order counts) or
 * only when it is another one than here; else it merges by key, so what this PC added stays.
 */
export interface WholeSetting {
  /** Its keys; `*` is any: `mcp_servers.*`. */
  readonly setting: string;
  /** It is the same one while all of these (`url`, `settings.baseURL`) say the same. */
  readonly same?: readonly string[] | undefined;
  /** Only those of `same` that the incoming one has count. */
  readonly ifGiven?: boolean | undefined;
  /** When it is another one, only these keys of the one here go; the rest still merges by key. */
  readonly drops?: readonly string[] | undefined;
  /** What signs in to the address in `same`: one saved without an address is for another than here. */
  readonly signIn?: readonly string[] | undefined;
  /** Ways to write it that exclude each other, by their keys: it is the same one in the same way. */
  readonly either?: readonly (readonly string[])[] | undefined;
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

/** Whether the keys `path` lead to a setting that `pattern` (`mcp_servers.*`) names. */
export const matchesKeys = (pattern: string, path: readonly string[]): boolean => {
  const parts = pattern.split('.');
  return (
    parts.length === path.length && parts.every((part, at) => part === '*' || part === path[at])
  );
};

/** Whether the order of the keys in a setting counts: one that is always taken whole. */
export const isOrderedBy =
  (whole: readonly WholeSetting[]) =>
  (path: readonly string[]): boolean =>
    whole.some(
      ({ setting, same: keys, either }) =>
        keys === undefined && either === undefined && matchesKeys(setting, path),
    );

const valueAt = (value: unknown, keys: string): unknown =>
  keys
    .split('.')
    .reduce<unknown>(
      (inner, key) => (isPlainObject(inner) && Object.hasOwn(inner, key) ? inner[key] : undefined),
      value,
    );

/** A value with one kind of slash: pull writes `C:/x` where a file here may say `C:\\x`. */
function withOneSlash(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\\+/g, '/');
  if (Array.isArray(value)) return value.map(withOneSlash);
  return isPlainObject(value)
    ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, withOneSlash(each)]))
    : value;
}
const says = (a: unknown, b: unknown) => same(withOneSlash(a), withOneSlash(b));

/** Whether something that only `existing` has, at any depth, is gone with `incoming` in its place. */
function loses(existing: unknown, incoming: unknown): boolean {
  if (Array.isArray(existing)) {
    const now: unknown[] = Array.isArray(incoming) ? incoming : [];
    return existing.some((each) => !now.some((other) => says(each, other)));
  }
  if (!isPlainObject(existing)) return false;
  return (
    !isPlainObject(incoming) ||
    Object.entries(existing).some(
      ([key, value]) => !Object.hasOwn(incoming, key) || loses(value, incoming[key]),
    )
  );
}

/** `value` without the keys `keys` (`options.apiKey`) lead to. */
function without(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const [first = '', ...rest] = keys;
  const inner = value[first];
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, each]): [string, unknown][] => {
      if (key !== first) return [[key, each]];
      return rest.length > 0 && isPlainObject(inner) ? [[key, without(inner, rest)]] : [];
    }),
  );
}

/** The incoming setting, without a key that would go to the address only this PC has. */
function withoutStraySignIn(
  { same: keys = [], signIn = [] }: WholeSetting,
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const has = (value: Record<string, unknown>) =>
    keys.some((key) => /url|api$|resourceName/i.test(key) && valueAt(value, key) !== undefined);
  if (signIn.length === 0 || !has(existing) || has(incoming)) return incoming;
  return signIn.reduce((left, key) => without(left, key.split('.')), incoming);
}

/** Whether a value `existing` has, at any depth, is another one in `incoming`. */
const replaces = (existing: unknown, incoming: unknown): boolean =>
  isPlainObject(existing) && isPlainObject(incoming)
    ? Object.entries(existing).some(
        ([key, value]) => Object.hasOwn(incoming, key) && replaces(value, incoming[key]),
      )
    : !says(existing, incoming);

/** Whether `incoming` is another thing than `existing`, so the two must not be mixed. */
function isAnother(
  { same: keys, either, ifGiven }: WholeSetting,
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): boolean {
  if (keys === undefined && either === undefined) return true;
  const differs = (key: string) => {
    const given = valueAt(incoming, key);
    return !(ifGiven === true && given === undefined) && !says(valueAt(existing, key), given);
  };
  if (keys?.some(differs) === true) return true;
  const waysOf = (value: Record<string, unknown>) =>
    (either ?? []).flatMap((way, index) =>
      way.some((key) => valueAt(value, key) !== undefined) ? [index] : [],
    );
  const [here, there] = [waysOf(existing), waysOf(incoming)];
  return here.length > 0 && there.length > 0 && here.join() !== there.join();
}

/**
 * Merges key by key: objects merge recursively, everything else (including arrays and the
 * `whole` settings that are another one) is replaced by the incoming value. Built through a Map and `Object.fromEntries`, so a key
 * named `__proto__` stays plain data and cannot change other objects.
 */
function deepMerge(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  { whole = [], joined = [] }: Pick<MergeStrategyOptions, 'whole' | 'joined'>,
  /** Told when something only this PC had goes with a setting that is replaced. */
  onDropped: (key: string) => void,
  path: readonly string[] = [],
): Record<string, unknown> {
  const merged = new Map<string, unknown>(Object.entries(existing));
  for (const [given, value] of Object.entries(incoming)) {
    // A path as a key: `C:/x` and `C:\\x` are one.
    const key = merged.has(given)
      ? given
      : (Object.keys(existing).find((each) => says(each, given)) ?? given);
    const current = merged.get(key);
    const at = [...path, key];
    if (!isPlainObject(current) || !isPlainObject(value)) {
      const isJoined = joined.some((pattern) => matchesKeys(pattern, at));
      if (isJoined && Array.isArray(current) && Array.isArray(value)) {
        const all: unknown[] = [];
        for (const each of [...(value as unknown[]), ...(current as unknown[])]) {
          if (!all.some((has) => says(each, has))) all.push(each);
        }
        merged.set(key, all);
        continue;
      }
      if (loses(current, value)) onDropped(at.join('.'));
      merged.set(key, value);
      continue;
    }
    const rule = whole.find(({ setting }) => matchesKeys(setting, at));
    // Half of a server, or a key of it, that is replaced may be the only copy of it.
    const safe = rule === undefined ? value : withoutStraySignIn(rule, current, value);
    if (rule !== undefined && replaces(current, safe)) onDropped(at.join('.'));
    if (rule?.drops !== undefined && isAnother(rule, current, value)) {
      const { drops } = rule;
      const rest = Object.entries(current).filter(
        ([name]) => !drops.includes(name) || Object.hasOwn(value, name),
      );
      if (rest.length < Object.keys(current).length) onDropped(at.join('.'));
      const kept = Object.fromEntries(rest);
      merged.set(key, deepMerge(kept, value, { whole, joined }, onDropped, at));
      continue;
    }
    if (rule === undefined || !isAnother(rule, current, value)) {
      merged.set(key, deepMerge(current, safe, { whole, joined }, onDropped, at));
      continue;
    }
    if (loses(current, value)) onDropped(at.join('.'));
    merged.set(key, value);
  }
  return Object.fromEntries(merged);
}

/**
 * The conflict strategies (T11): JSON and TOML merge by key, text side by side, overwrite with a
 * backup. All pure: they return planned writes.
 */
export function createMergeStrategies(options: MergeStrategyOptions = {}): MergeStrategies {
  const now = options.now ?? (() => new Date());
  const whole = options.whole ?? [];

  const textSideBySide: MergeStrategy = {
    name: 'text-side-by-side',
    appliesTo: () => true,
    resolve: ({ path, existing, incoming }: FileConflict): readonly PlannedWrite[] =>
      sameBytes(existing, incoming)
        ? []
        : [{ path: `${path}${INCOMING_MARKER}${backupStamp(now())}`, content: incoming }],
  };

  const backupOf = ({ path, existing }: Pick<FileConflict, 'path' | 'existing'>): PlannedWrite => ({
    path: `${path}${BACKUP_MARKER}${backupStamp(now())}`,
    content: existing,
  });

  const overwrite: MergeStrategy = {
    name: 'overwrite',
    appliesTo: () => true,
    resolve: ({ path, existing, incoming }: FileConflict): readonly PlannedWrite[] =>
      sameBytes(existing, incoming)
        ? []
        : [backupOf({ path, existing }), { path, content: incoming }],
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

      const dropped: string[] = [];
      const merged = deepMerge(existing, incoming, options, (key) => dropped.push(key));
      const content = strToU8(
        settingsText(conflict.path, merged, strFromU8(conflict.existing), isOrderedBy(whole)),
      );
      if (sameBytes(content, conflict.existing)) return [];
      const write = { path: conflict.path, content };
      return dropped.length > 0 ? [backupOf(conflict), write] : [write];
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
