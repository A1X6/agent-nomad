import { editJsonText, isPlainObject, isStrictJson, parseJsonText } from './json-text.ts';
import { editTomlText, parseTomlText, tomlText } from './toml-text.ts';

/**
 * A number `JSON.parse` could not keep, anywhere inside `value`: a whole number past the safe
 * range (T45), or one too large for a double (`1e400` is `Infinity`, written back as `null`).
 */
export function hasUnsafeNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  }
  if (Array.isArray(value)) return value.some(hasUnsafeNumber);
  if (isPlainObject(value)) return Object.values(value).some(hasUnsafeNumber);
  return false;
}

/** How a kind of settings file is read, written and changed; its values are JSON values. */
export interface SettingsFormat {
  /** The settings; `undefined`: the text is no settings object of this kind. */
  parse(text: string): Record<string, unknown> | undefined;
  write(value: Record<string, unknown>): string;
  /**
   * `text` changed so that it says `target`, with its comments and layout; `undefined` when it
   * cannot be, or has none worth keeping.
   */
  edit(
    text: string,
    target: Record<string, unknown>,
    ordered?: (path: readonly string[]) => boolean,
  ): string | undefined;
}

const JSON_FORMAT: SettingsFormat = {
  parse(text) {
    const value = parseJsonText(text);
    return isPlainObject(value) ? value : undefined;
  },
  write: (value) => `${JSON.stringify(value, null, 2)}\n`,
  // Plain JSON has no comments: it is written anew.
  edit: (text, target, ordered) =>
    isStrictJson(text) ? undefined : editJsonText(text, target, ordered),
};

const TOML_FORMAT: SettingsFormat = {
  parse: parseTomlText,
  write: tomlText,
  edit: (text, target) => editTomlText(text, target),
};

/** The format of a settings file by its name: TOML, else JSON (also with comments). */
export const settingsFormatOf = (path: string): SettingsFormat =>
  /\.toml$/i.test(path) ? TOML_FORMAT : JSON_FORMAT;

/**
 * `value` as the text of the file `path`, with the comments of `before`, its older text. `ordered`:
 * the settings whose keys must keep the order they have in `value`.
 */
export function settingsText(
  path: string,
  value: Record<string, unknown>,
  before?: string,
  ordered?: (path: readonly string[]) => boolean,
): string {
  const format = settingsFormatOf(path);
  return (
    (before === undefined ? undefined : format.edit(before, value, ordered)) ?? format.write(value)
  );
}
