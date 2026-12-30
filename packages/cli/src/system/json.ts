import { isPlainObject, parseJsonText } from '@agentnomad/core';
import * as z from 'zod';

/** Any JSON object, its values unchecked: the first check of a settings or state file. */
export const JsonObjectSchema = z.record(z.string(), z.unknown());

/** A JSON object: not an array, not `null`. */
export const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The strings of a JSON array, or none when `value` is not one. */
export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** JSON read with a schema: the value, or why it could not be read (DUP-04). */
export type JsonResult<T> = { readonly value: T } | { readonly problem: string };

/**
 * Parses JSON text (or UTF-8 bytes) and checks it with `schema`. Never throws: a failure
 * comes back as a short `problem` the caller can show, e.g. "not valid JSON".
 */
export function parseJsonWith<S extends z.ZodType>(
  schema: S,
  content: string | Uint8Array,
): JsonResult<z.infer<S>> {
  let json: unknown;
  try {
    json = JSON.parse(typeof content === 'string' ? content : new TextDecoder().decode(content));
  } catch {
    return { problem: 'not valid JSON' };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { value: parsed.data };
  const issue = parsed.error.issues[0];
  const where = issue?.path.map(String).join('.') ?? '';
  return { problem: `${where === '' ? '' : `${where}: `}${issue?.message ?? 'unexpected format'}` };
}

/** A settings file as a JSON object, also with comments and trailing commas; `null`: it is none. */
export function settingsObject(content: string | Uint8Array): Record<string, unknown> | null {
  const value = parseJsonText(
    typeof content === 'string' ? content : new TextDecoder().decode(content),
  );
  return isPlainObject(value) ? value : null;
}

/** Whether a settings file's text is JSON only when comments and trailing commas are allowed. */
export function holdsComments(text: string): boolean {
  if (settingsObject(text) === null) return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

/** The value of a {@link JsonResult}, or `null` when it could not be read. */
export const valueOrNull = <T>(result: JsonResult<T>): T | null =>
  'value' in result ? result.value : null;

/** JSON with every object's keys sorted, so two values with the same keys compare equal. */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isJsonObject(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );

/** What names one entry of a JSON list: its `id` (with its `scope`) or its `name`, else all of it. */
function entryKey(entry: unknown): string {
  if (isJsonObject(entry)) {
    if (typeof entry['id'] === 'string') return canonicalJson(['id', entry['id'], entry['scope']]);
    if (typeof entry['name'] === 'string') return canonicalJson(['name', entry['name']]);
  }
  return canonicalJson(entry);
}

/**
 * Two parts of one JSON file put together: objects key by key, lists entry by entry. Where
 * both have the same key or entry, `first` wins.
 */
export function joinJsonParts(first: unknown, second: unknown): unknown {
  if (isJsonObject(first) && isJsonObject(second)) {
    // A Map keeps a key named "__proto__" plain data.
    const joined = new Map(Object.entries(first));
    for (const [key, value] of Object.entries(second)) {
      joined.set(key, joined.has(key) ? joinJsonParts(joined.get(key), value) : value);
    }
    return Object.fromEntries(joined);
  }
  if (Array.isArray(first) && Array.isArray(second)) {
    const known = new Set(first.map(entryKey));
    return [
      ...(first as unknown[]),
      ...(second as unknown[]).filter((entry) => !known.has(entryKey(entry))),
    ];
  }
  return first;
}
