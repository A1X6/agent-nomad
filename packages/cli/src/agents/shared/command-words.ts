/*
 * The words of a command line, for any agent: what a program gets, and every path a command may run.
 */

/**
 * Words of a command line, like a shell splits them: quoted and unquoted parts next to each
 * other form one word (`"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh`), quotes removed.
 */
export function commandWords(command: string): string[] {
  return [...command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g)].map((match) =>
    match[0].replace(
      /"([^"]*)"|'([^']*)'/g,
      (_quoted, double?: string, single?: string) => double ?? single ?? '',
    ),
  );
}

/** What a program runs, by its ending; one without any is one too. */
export const RUNS =
  /\.([cm]?[jt]sx?|py|sh|bash|zsh|fish|ps1|cmd|bat|rb|pl|php|lua|exe)$|(^|\/)[^./]+$/i;

/**
 * Whether the words of a command name the file at `path` (from the folder the setup or the home folder
 * starts in), or a folder it is in (`uv --directory ~/.claude/skills/a run server.py`). Not one of the
 * big folders: `skills` alone names no script in it.
 */
export function isNamedBy(words: readonly string[], path: string): boolean {
  const ends = (part: string) => words.some((word) => word === part || word.endsWith(`/${part}`));
  if (ends(path)) return true;
  const parts = path.split('/');
  return (
    RUNS.test(path) &&
    parts.some((_part, index) => index >= 2 && ends(parts.slice(0, index).join('/')))
  );
}

/** Shell operators, which end a word without a space: `a.sh;`, `a.sh&&b`, `$(cat a.sh)`. */
const SHELL_OPERATORS = /[;&|()<>`]+/;
/** Everything that can end a word: white space, quotes and shell operators. */
const WORD_ENDS = /[\s"';&|()<>`]+/;

/**
 * Every word of a command that can name a script (SEC-01): each word; the words of a
 * command line a word carries (`bash -c "a.sh; true"`, `pwsh -Command "& 'a.ps1' -Flag"`,
 * `cmd /c "a.cmd && b"`), again inside those, at any depth; and the parts of all of them
 * between white space, quotes and shell operators. The whole words stay in, so a quoted
 * path with spaces is found too. Extra words only make the review show more, never less.
 */
export function pathWords(words: readonly string[]): string[] {
  const found = new Set<string>();
  const add = (word: string) => {
    if (word === '' || found.has(word)) return;
    found.add(word);
    for (const part of word.split(WORD_ENDS)) found.add(part);
    for (const part of word.split(SHELL_OPERATORS)) add(part);
    // Each pass removes a pair of quotes or splits the word, so this ends.
    if (/[\s"']/.test(word)) commandWords(word).forEach(add);
  };
  words.forEach(add);
  found.delete('');
  return [...found];
}
