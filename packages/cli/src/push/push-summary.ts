import type { BundleScope } from '@agentnomad/contracts';

import type { AgentAdapter } from '../agents/adapter.ts';
import { CONTENT_GROUPS } from '../cli/help-text.ts';
import { someNames } from '../items/setup-items.ts';
import { printableLine } from '../ui/printable.ts';
import type { SetupChanges } from './push-things.ts';

/** One choice in push's summary: the flag that makes it and what was chosen (T115). */
export interface ChosenContent {
  /** E.g. `--memory`. */
  readonly flag: string;
  /** E.g. `yes`, `no`, or the environment values' names. */
  readonly chosen: string;
}

/** What the summary needs of one planned upload. */
interface SummaryUpload {
  readonly adapter: Pick<AgentAdapter, 'contents'>;
  /** E.g. `Claude Code global setup`. */
  readonly setup: string;
  readonly scope: BundleScope;
  readonly bundle: { readonly files: readonly unknown[] };
  readonly chosen: readonly ChosenContent[];
  /** Its things by group (`Basics: model, theme`), instead of the agent's general list. */
  readonly groups?: readonly string[];
  /** What changes in the saved copy, when the user chose single things. */
  readonly changes?: SetupChanges;
}

/** `Added: review`, `Removed: github`, `Stay as they are saved: 12`: only what there is. */
export function changeLines(changes: SetupChanges): string[] {
  const line = (label: string, names: readonly string[]) =>
    names.length === 0 ? [] : [`${label}: ${someNames(names.map(printableLine))}`];
  return [
    ...line('Added', changes.added),
    ...line('Updated', changes.updated),
    // Never cut short: the user must see every key and memory that goes in.
    ...(changes.private.length === 0
      ? []
      : [`Private, added or updated: ${changes.private.map(printableLine).join(', ')}`]),
    ...line('Removed from the saved copy', changes.removed),
    ...(changes.kept.length === 0
      ? []
      : [`Stay as they are saved: ${String(changes.kept.length)}`]),
  ];
}

/**
 * What push shows before it asks to upload (T115): per setup, its files, what is always in it
 * and what the user chose, under the group headings of `push --help`.
 */
export function pushSummary(uploads: readonly SummaryUpload[]): string {
  const groups = CONTENT_GROUPS.push;
  return [
    'Ready to save:',
    ...uploads.flatMap(({ adapter, setup, scope, bundle, chosen, groups: things, changes }) => {
      const { contents } = adapter;
      const always =
        contents === undefined
          ? []
          : scope.kind === 'global'
            ? [...contents.global, ...contents.globalAlso]
            : [...contents.project, ...contents.projectAlso];
      const count = bundle.files.length;
      const title = `  The ${setup}: ${String(count)} file${count === 1 ? '' : 's'}`;
      if (changes !== undefined)
        return [title, ...changeLines(changes).map((each) => `    ${each}`)];
      const chosenLine = `    ${groups.chosen}: ${chosen.map((choice) => `${choice.flag} ${choice.chosen}`).join('; ')}`;
      if (things !== undefined) {
        return [title, ...things.map((each) => `    ${each}`), chosenLine];
      }
      return [
        title,
        ...(always.length > 0 ? [`    ${groups.always}: ${always.join(', ')}`] : []),
        chosenLine,
      ];
    }),
  ].join('\n');
}

/** The one question after the summary; yes is the default. */
export function uploadQuestion(count: number): string {
  return `Upload ${count === 1 ? 'it' : `these ${String(count)} setups`} now? Nothing is saved until you say yes.`;
}
