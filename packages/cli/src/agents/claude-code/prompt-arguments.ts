import type { PromptText } from '../portable.ts';
import { segments } from '../shared/translation.ts';

/*
 * The arguments in a Claude Code command (skills docs, 2.1.358): `$ARGUMENTS`, `$ARGUMENTS[0]`
 * and `$0` for the first, and `$name` for one its frontmatter declares. `\$1` is plain text.
 */

export function readPrompt(body: string, names: readonly string[]): PromptText {
  const named = names.filter((name) => /^[A-Za-z_]\w*$/.test(name));
  const pattern = new RegExp(
    `\\\\\\$(?=\\d|ARGUMENTS${named.map((name) => `|${name}\\b`).join('')})|\\$ARGUMENTS\\[(\\d+)\\]|\\$ARGUMENTS\\b|\\$(\\d+)${named.length === 0 ? '' : `|\\$(${named.join('|')})\\b`}`,
    'g',
  );
  return segments<string | { argument: 'all' | number }>(body, pattern, (match) => {
    if (match[0].startsWith('\\')) return '$';
    const index = match[1] ?? match[2];
    if (index !== undefined) return { argument: Number(index) + 1 };
    return { argument: match[3] === undefined ? 'all' : names.indexOf(match[3]) + 1 };
  });
}

/** `one`: only the first argument is used, which elsewhere takes all that was typed. */
export function writePrompt(prompt: PromptText): string {
  const used = prompt.flatMap((piece) => (typeof piece === 'string' ? [] : [piece.argument]));
  const onlyFirst = used.length > 0 && used.every((argument) => argument === 1);
  return prompt
    .map((piece) => {
      if (typeof piece === 'string') return piece.replace(/\$(?=\d|ARGUMENTS)/g, '\\$');
      return piece.argument === 'all' || onlyFirst
        ? '$ARGUMENTS'
        : `$${String(piece.argument - 1)}`;
    })
    .join('');
}
