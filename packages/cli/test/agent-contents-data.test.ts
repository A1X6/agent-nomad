import { expect, it } from 'vitest';

import { readmeSection, tableRows } from './readme.ts';
import { CODEX_CONTENTS, OPENCODE_CONTENTS } from '../src/index.ts';

/** A cell as the list help prints; a capital that only starts the sentence in lower case. */
const items = (cell: string | undefined) =>
  (cell ?? '')
    .split(', ')
    .map((item) =>
      /^[A-Z][a-z]/.test(item) ? item.charAt(0).toLowerCase() + item.slice(1) : item,
    );

it.each([
  { heading: '### OpenCode', contents: OPENCODE_CONTENTS },
  { heading: '### Codex', contents: CODEX_CONTENTS },
])('help and the README name the same items: $heading', ({ heading, contents }) => {
  /** The README's table, by the bold words of its first cell. */
  const table = new Map(
    tableRows(readmeSection(heading)).map(([row = '', ...cells]) => [
      /\*\*(.+?)\*\*/.exec(row)?.[1] ?? row,
      cells,
    ]),
  );
  const { global, globalNever, project, projectNever, globalAlso, globalNeverAlso } = contents;
  // An item with a comma of its own is two in the table.
  const row = (name: string) => table.get(name)?.map(items);
  const split = (all: readonly string[]) => all.flatMap((item) => item.split(', '));
  expect(row('Global')).toEqual([split(global), split(globalNever)]);
  expect(row('Project')).toEqual([split(project), split(projectNever)]);
  const named = table.get('Named by your settings') ?? [];
  const words = (cell: string | undefined) => (cell ?? '').toLowerCase().split('; ');
  expect(words(named[0])).toEqual(globalAlso.map((item) => item.toLowerCase()));
  expect(words(named[1])).toEqual(globalNeverAlso.map((item) => item.toLowerCase()));
});
