import { sameBytes } from '@agentnomad/contracts';

import type { CollectedFile, SetupItem, SetupItems } from '../adapter.ts';
import type { PromptText, Reading, SkillFile, VariableText } from '../portable.ts';
import { HOME_PREFIX } from './bundle-paths.ts';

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

/** Whether a switch in frontmatter is on: agents take `yes`, `on` and `1` for `true` as well. */
export const isOn = (value: unknown): boolean =>
  value === true ||
  (['string', 'number'].includes(typeof value) && /^(true|yes|on|1)$/i.test(String(value).trim()));

/** The switch most agents have for a skill that only the user starts. */
export const NOT_BY_ITSELF = 'disable-model-invocation';

/** A `SKILL.md` that says in the way every agent reads that only the user starts it. */
export function startedByUser(content: Uint8Array): Uint8Array {
  const text = new TextDecoder().decode(content);
  const line = new RegExp(`^(\\s*)["']?${NOT_BY_ITSELF}["']?\\s*:.*$`, 'm');
  const [top = ''] = /^(\uFEFF?---[ \t]*\r?\n)[\s\S]*?\n---/.exec(text) ?? [];
  const said = `${NOT_BY_ITSELF}: true`;
  const changed =
    top === ''
      ? `---\n${said}\n---\n\n${text}`
      : line.test(top)
        ? top.replace(line, `$1${said}`) + text.slice(top.length)
        : text.replace(/^(\uFEFF?---[ \t]*\r?\n)/, `$1${said}\n`);
  return new TextEncoder().encode(changed);
}

/** Shell blocks (`` !\`git diff\` ``) in a prompt, which run before it is sent. */
export const hasShellBlock = (prompt: PromptText): boolean =>
  /!`[^`]+`/.test(prompt.map((piece) => (typeof piece === 'string' ? piece : 'x')).join(''));

/** The file in a project's root that more than one agent reads for a new worktree. */
export const WORKTREE_FILES = '.worktreeinclude';

/** That file in the shared form; `null`: the thing is another one. */
export function readWorktreeFiles({ files }: SetupItem): Reading | null {
  const [file] = files;
  return file?.path !== WORKTREE_FILES
    ? null
    : { parts: [{ kind: 'worktree-files', text: textOf(file) }], lost: [] };
}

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

/**
 * What a saved setup has of a skill in the folder several agents share (`.agents/skills/`): a second
 * one of the same name beside it would be shown twice, or hide it.
 */
export function sharedCopy(
  saved: readonly CollectedFile[],
  folder: string,
  { name, files }: { readonly name: string; readonly files: readonly SkillFile[] },
): 'none' | 'same' | 'other' {
  const start = [`${HOME_PREFIX}${folder}${name}/`, `${folder}${name}/`].find((each) =>
    saved.some((file) => file.path.startsWith(each)),
  );
  if (start === undefined) return 'none';
  const isThere = (file: SkillFile) =>
    saved.some((each) => each.path === start + file.path && sameBytes(each.content, file.content));
  return files.every(isThere) ? 'same' : 'other';
}

/**
 * `files` with those the saved copy has of the same things (`ids`): hooks or imports are one thing, so
 * a new one takes the place of the saved one, whose files its settings still name.
 */
export function withSavedOf(
  items: SetupItems,
  ids: readonly string[],
  files: readonly CollectedFile[],
  saved: readonly CollectedFile[],
): CollectedFile[] {
  const written = new Set(items.split(files).map((item) => item.id));
  const taken = new Set(files.map((file) => file.path));
  const more = items
    .split(saved)
    .filter((item) => ids.includes(item.id) && written.has(item.id))
    .flatMap((item) => item.files)
    // A settings file is the translator's own matter.
    .filter((file) => !taken.has(file.path) && !/\.(jsonc?|toml)$/.test(file.path));
  return [...files, ...new Map(more.map((file) => [file.path, file])).values()];
}

/** A name that is safe as a file name on every OS, `/` for folders kept. */
export const isPlainName = (name: string): boolean =>
  /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/.test(name) && !name.includes('..');

/** `settings left out: hooks, model`, or nothing. */
export const leftOutSettings = (names: readonly string[]): string[] =>
  names.length === 0 ? [] : [`left out: ${names.join(', ')}`];
