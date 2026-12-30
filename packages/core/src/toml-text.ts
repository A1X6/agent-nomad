import { parse, patch, stringify, TomlFormat } from '@decimalturn/toml-patch';

import { isPlainObject, same } from './json-text.ts';

/*
 * TOML files people write by hand (Codex's `config.toml`): read them, and change values without
 * losing the comments, the order or the layout around them. Parsing and editing are
 * `@decimalturn/toml-patch`'s.
 */

/** Tables as `[a.b]` sections, as people write them; only what is deeper goes on one line. */
const SECTION_DEPTH = 3;

const layout = (text?: string): TomlFormat => {
  const format = text === undefined ? TomlFormat.default() : TomlFormat.autoDetectFormat(text);
  format.inlineTableStart = SECTION_DEPTH;
  return format;
};

/** Whether JSON can say the value too: no date, no whole number past the safe range, no `inf`. */
function isPlainData(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(isPlainData);
  return (
    isPlainObject(value) && !(value instanceof Date) && Object.values(value).every(isPlainData)
  );
}

/**
 * The settings in TOML text; `undefined`: it is no TOML, or holds a value (a date, a huge number)
 * that the rest of agentnomad, which works on JSON values, could not write back as it was.
 */
export function parseTomlText(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = parse(text);
    return isPlainObject(value) && isPlainData(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `[a]` with nothing in it but the `[a.b]` right after it, which says it already. */
const EMPTY_PARENT = /^\[([^\]\n]+)\]\r?\n\r?\n(?=\[\1\.)/gm;

const sections = (value: Record<string, unknown>, format: TomlFormat): string => {
  const text = stringify(value, format);
  const short = text.replace(EMPTY_PARENT, '');
  return same(parseTomlText(short), value) ? short : text;
};

export const tomlText = (value: Record<string, unknown>): string => sections(value, layout());

/**
 * `target` in two: what `from` has a place for, and the tables that are new (`mcp_servers.x`), which
 * read best as sections of their own at the end of the file.
 */
function withoutNewTables(from: Record<string, unknown>, target: Record<string, unknown>) {
  const kept = new Map<string, unknown>();
  const added = new Map<string, unknown>();
  for (const [key, value] of Object.entries(target)) {
    const before = Object.hasOwn(from, key) ? from[key] : undefined;
    if (!isPlainObject(value) || (before !== undefined && !isPlainObject(before))) {
      kept.set(key, value);
    } else if (before === undefined) added.set(key, value);
    else {
      const isNew = ([name, each]: [string, unknown]) =>
        isPlainObject(each) && !Object.hasOwn(before, name);
      const entries = Object.entries(value);
      kept.set(key, Object.fromEntries(entries.filter((entry) => !isNew(entry))));
      const tables = entries.filter(isNew);
      if (tables.length > 0) added.set(key, Object.fromEntries(tables));
    }
  }
  return { kept: Object.fromEntries(kept), added: Object.fromEntries(added) };
}

/**
 * `text`, a TOML file, changed so that it says `target`: only what differs is written, and
 * everything else in the file stays as the user wrote it. `undefined` when it cannot be.
 */
export function editTomlText(text: string, target: Record<string, unknown>): string | undefined {
  const from = parseTomlText(text);
  if (from === undefined) return undefined;
  if (same(from, target)) return text;
  const attempts = [
    () => {
      const { kept, added } = withoutNewTables(from, target);
      const edited = same(from, kept) ? text : patch(text, kept, layout(text));
      if (Object.keys(added).length === 0) return edited;
      const gap =
        edited === '' || edited.endsWith('\n\n') ? '' : edited.endsWith('\n') ? '\n' : '\n\n';
      return edited + gap + sections(added, layout(text));
    },
    () => patch(text, target, layout(text)),
  ];
  for (const attempt of attempts) {
    try {
      const edited = attempt();
      // Never trusted blindly: a file it could not change as asked is left to the caller.
      if (same(parseTomlText(edited), target)) return edited;
    } catch {
      // The next way, or none.
    }
  }
  return undefined;
}
