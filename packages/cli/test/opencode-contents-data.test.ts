import { expect, it } from 'vitest';

import { readmeSection, tableRows } from './readme.ts';
import { OPENCODE_CONTENTS } from '../src/index.ts';

/** The README's OpenCode table, by the bold words of its first cell. */
const TABLE = new Map(
  tableRows(readmeSection('### OpenCode')).map(([row = '', ...cells]) => [
    /\*\*(.+?)\*\*/.exec(row)?.[1] ?? row,
    cells,
  ]),
);

/** A cell as the list help prints; a capital that only starts the sentence in lower case. */
const items = (cell: string | undefined) =>
  (cell ?? '')
    .split(', ')
    .map((item) =>
      /^[A-Z][a-z]/.test(item) ? item.charAt(0).toLowerCase() + item.slice(1) : item,
    );

it('help and the README name the same items of an OpenCode setup', () => {
  const { global, globalNever, project, projectNever, globalAlso, globalNeverAlso } =
    OPENCODE_CONTENTS;
  const row = (name: string) => TABLE.get(name)?.map(items);
  expect(row('Global')).toEqual([global, globalNever]);
  expect(row('Project')).toEqual([project, projectNever]);
  const named = TABLE.get('Named by your settings') ?? [];
  const words = (cell: string | undefined) => (cell ?? '').toLowerCase().split('; ');
  expect(words(named[0])).toEqual(globalAlso.map((item) => item.toLowerCase()));
  expect(words(named[1])).toEqual(globalNeverAlso.map((item) => item.toLowerCase()));
});
