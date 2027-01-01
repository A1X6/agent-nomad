import type { CollectedFile, ReviewedEntry, RunnableEntry } from '../adapter.ts';

/*
 * Showing what in a pulled setup runs programs, for any agent: one entry per thing, and which of
 * them are new or changed against this PC. What counts as such a thing is each agent's own rule.
 */

/** JSON with sorted keys, so two copies of the same object compare equal. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Restored paths use forward slashes on Windows (T10), existing ones often backslashes, which JSON
 * writes twice.
 */
export const slashes = (command: string) => command.replace(/\\+/g, '/');

/** One thing that runs programs: the file it is in, what it is, what runs, and what is compared. */
export const entry = (
  file: string,
  label: string,
  command: string,
  identity = slashes(command),
) => ({
  file,
  label,
  command,
  identity,
});

/**
 * A part of a file that cannot be read as Claude Code expects (SEC-01): shown as its JSON,
 * so pull still asks about it instead of leaving it out of the review.
 */
export const unreadable = (file: string, label: string, value: unknown) =>
  entry(file, `${label} (unreadable)`, stable(value), slashes(stable(value)));

/** Something a file forbids, asks about or turns off: `setting` says it, in the words of `text`. */
export interface Limit {
  readonly setting: string;
  readonly text: string;
}

/**
 * The limits of this PC's files that are gone once the incoming ones are written: a list a merge
 * replaces, and with `replaces` all that only the file here says.
 */
export function lostLimits(
  incoming: readonly CollectedFile[],
  current: readonly CollectedFile[],
  limitsOf: (file: CollectedFile) => {
    readonly has: ReadonlySet<string>;
    readonly limits: readonly Limit[];
  },
  replaces: boolean,
): ReviewedEntry[] {
  const here = new Map(current.map((file) => [file.path, file]));
  return incoming.flatMap((file) => {
    const before = here.get(file.path);
    if (before === undefined) return [];
    const now = limitsOf(file);
    const kept = new Set(now.limits.map(({ setting, text }) => slashes(`${setting} ${text}`)));
    return limitsOf(before)
      .limits.filter(
        ({ setting, text }) =>
          (replaces || now.has.has(setting)) && !kept.has(slashes(`${setting} ${text}`)),
      )
      .map(({ setting, text }) => ({
        ...entry(file.path, `${setting} in ${file.path}`, `no longer: ${text}`),
        change: 'changed' as const,
        removes: text,
      }));
  });
}

/**
 * The entries that are not already on this PC exactly as they are. `isList`: labels many entries
 * share (each hook, each rule): a new one beside others is new, never a change of the others.
 */
export function newOrChanged(
  entries: readonly RunnableEntry[],
  here: readonly RunnableEntry[],
  isList: (label: string) => boolean,
): ReviewedEntry[] {
  // Lookup tables, not a search per entry: a setup may hold thousands (PERF-01).
  const hereLabels = new Map<string, Set<string>>();
  for (const existing of here) {
    const identities = hereLabels.get(existing.label) ?? new Set<string>();
    identities.add(existing.identity);
    hereLabels.set(existing.label, identities);
  }
  return entries
    .filter((item) => hereLabels.get(item.label)?.has(item.identity) !== true)
    .map((item) => ({
      ...item,
      // A named entry (not one of a list) that is here with another definition is a change.
      change:
        !isList(item.label) && hereLabels.has(item.label) ? ('changed' as const) : ('new' as const),
    }));
}
