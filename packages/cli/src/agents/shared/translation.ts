import type { CollectedFile } from '../adapter.ts';
import type { VariableText } from '../portable.ts';

/*
 * Small pieces every adapter's half of a conversion needs.
 */

export const textFile = (path: string, text: string, executable = false): CollectedFile => ({
  path,
  content: new TextEncoder().encode(text),
  executable,
});

export const textOf = (file: Pick<CollectedFile, 'content'>): string =>
  new TextDecoder().decode(file.content);

/** `text` cut at each match of `pattern`, the matches turned into something else, or other text. */
export function segments<T>(
  text: string,
  pattern: RegExp,
  turn: (match: RegExpMatchArray) => T,
): (string | T)[] {
  const found: (string | T)[] = [];
  // Text beside text is one text, so what is looked for in it is never cut in two.
  const add = (piece: string | T) => {
    const before = found.at(-1);
    if (typeof piece === 'string' && typeof before === 'string') {
      found[found.length - 1] = before + piece;
    } else found.push(piece);
  };
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > end) add(text.slice(end, match.index));
    add(turn(match));
    end = match.index + match[0].length;
  }
  if (end < text.length || found.length === 0) add(text.slice(end));
  return found;
}

/** The variables of texts that have a fallback, which not every agent can write. */
export const fallbacksIn = (texts: readonly VariableText[]): string[] => [
  ...new Set(
    texts
      .flat()
      .flatMap((piece) =>
        typeof piece !== 'string' && piece.fallback !== undefined ? [piece.variable] : [],
      ),
  ),
];

/** A name that is safe as a file name on every OS, `/` for folders kept. */
export const isPlainName = (name: string): boolean =>
  /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/.test(name) && !name.includes('..');

/** `settings left out: hooks, model`, or nothing. */
export const leftOutSettings = (names: readonly string[]): string[] =>
  names.length === 0 ? [] : [`left out: ${names.join(', ')}`];
