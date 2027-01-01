import { sameBytes, type BundleFile } from '@agentnomad/contracts';
import { hasUnsafeNumber, settingsFormatOf, settingsText } from '@agentnomad/core';

import type { CollectedFile, ItemGroup, SetupItem, SetupItems } from '../agents/adapter.ts';
import { ENV_BUNDLE_PATH, envSectionFile, parseEnvSection } from '../env/env-section.ts';
import { toBundleFiles, rawFiles } from '../push/bundle-files.ts';
import { canonicalJson, isJsonObject, joinJsonParts, settingsObject } from '../system/json.ts';

/*
 * A setup as single things (a skill, an MCP server, a setting) that can be added, updated or
 * removed on their own, for any agent. The agent says how its files split into things
 * (`SetupItems`); this module puts chosen things of two copies (this PC's and the saved one)
 * back together. Pure: no questions, no files, no network.
 *
 * Both copies are compared and joined in their portable form (`{{HOME}}` for the home folder),
 * so the same skill saved on Windows and macOS counts as the same.
 */

/** The group of environment values, which agentnomad saves itself, for every agent. */
const PRIVATE_GROUP = 'private';

/** The id of a saved environment value, e.g. `env/GITHUB_TOKEN`. */
const ENV_ITEM = 'env/';

const envItemId = (name: string): string => `${ENV_ITEM}${name}`;

/** The variable names among chosen ids. */
export const envNamesIn = (ids: Iterable<string>): string[] =>
  [...ids].filter((id) => id.startsWith(ENV_ITEM)).map((id) => id.slice(ENV_ITEM.length));

/** The agent's groups, with one for environment values when it has none itself. */
export const groupsOf = (rules: SetupItems): readonly ItemGroup[] =>
  rules.groups.some((group) => group.id === PRIVATE_GROUP)
    ? rules.groups
    : [...rules.groups, { id: PRIVATE_GROUP, label: 'Private (keys)', optIn: true }];

/** One copy of a setup (this PC's or the saved one), split into its things. */
export interface SplitSetup {
  readonly files: readonly CollectedFile[];
  readonly items: readonly SetupItem[];
  /** The agent's own (`SetupItems.orderCounts`). */
  readonly orderCounts?: OrderCounts | undefined;
}

type OrderCounts = (path: readonly string[]) => boolean;

/** One item per saved environment value; a damaged section stays one item, so it is not lost. */
function envItems(file: CollectedFile): SetupItem[] {
  const section = parseEnvSection(file.content);
  if (section === null) {
    return [{ id: 'env', group: PRIVATE_GROUP, label: 'Environment values', files: [file] }];
  }
  return Object.entries(section.variables).map(([name, value]) => ({
    id: envItemId(name),
    group: PRIVATE_GROUP,
    label: `${name} (value)`,
    files: [envSectionFile({ variables: { [name]: value } })],
  }));
}

/** Splits a setup's files with the agent's rules, and the environment values with ours. */
export function splitSetup(rules: SetupItems, files: readonly CollectedFile[]): SplitSetup {
  const env = files.find((file) => file.path === ENV_BUNDLE_PATH);
  return {
    files,
    orderCounts: rules.orderCounts,
    items: [
      ...rules.split(files.filter((file) => file !== env)),
      ...(env === undefined ? [] : envItems(env)),
    ],
  };
}

/** Whether a setup holds things that are only picked by themselves (chats). */
export const holdsPicked = (rules: SetupItems, files: readonly CollectedFile[]): boolean =>
  rules.pickedOnly !== undefined && rules.split(files).some((item) => item.pickedOnly === true);

/** The settings file as an object; `null` also when writing it back would change a number in it. */
function jsonObjectIn(file: CollectedFile): Record<string, unknown> | null {
  const value = settingsObject(file.content, file.path);
  return value === null || hasUnsafeNumber(value) ? null : value;
}

/** Whether the settings whose order counts have the same order in both. */
function sameOrder(
  a: unknown,
  b: unknown,
  orderCounts: OrderCounts,
  path: readonly string[] = [],
): boolean {
  if (!isJsonObject(a) || !isJsonObject(b)) return true;
  if (path.length > 0 && orderCounts(path)) return JSON.stringify(a) === JSON.stringify(b);
  return Object.entries(a).every(([key, value]) =>
    sameOrder(value, b[key], orderCounts, [...path, key]),
  );
}

/** Whether two files say the same: the same bytes, or the same settings. */
export function sameContent(
  a: CollectedFile,
  b: CollectedFile,
  orderCounts?: OrderCounts,
): boolean {
  if (sameBytes(a.content, b.content)) return true;
  const [left, right] = [jsonObjectIn(a), jsonObjectIn(b)];
  return (
    left !== null &&
    right !== null &&
    canonicalJson(left) === canonicalJson(right) &&
    (orderCounts === undefined || sameOrder(left, right, orderCounts))
  );
}

/** Whether two sets of files hold the same paths with the same contents. */
export function sameFiles(
  a: readonly CollectedFile[],
  b: readonly CollectedFile[],
  orderCounts?: OrderCounts,
): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(b.map((file) => [file.path, file]));
  return a.every((file) => {
    const other = byPath.get(file.path);
    return other !== undefined && sameContent(file, other, orderCounts);
  });
}

/** `files` with the comments of `before`, where a settings file there says the same or less. */
export const withComments = (
  files: readonly CollectedFile[],
  before: readonly CollectedFile[],
): CollectedFile[] =>
  files.map((file) => {
    const old = before.find((each) => each.path === file.path);
    const value = old === undefined ? null : jsonObjectIn(file);
    if (old === undefined || value === null) return file;
    const content = settingsFormatOf(file.path).edit(new TextDecoder().decode(old.content), value);
    return content === undefined ? file : { ...file, content: new TextEncoder().encode(content) };
  });

/** One copy and the ids of the things to take from it. */
export interface Taking {
  readonly from: SplitSetup;
  readonly take: ReadonlySet<string>;
}

/**
 * The files of the chosen things of each copy, put together. A file whose every part comes
 * from one copy is that copy's file, byte for byte; a settings file with parts of both, or only some
 * of its parts, is written again. Where two copies give the same thing, the earlier one wins.
 */
export function joinSetups(takings: readonly Taking[]): CollectedFile[] {
  const byPath = new Map<string, { copy: number; file: CollectedFile }[]>();
  /** `<copy>` → paths with a part that was not taken. */
  const incomplete = takings.map(() => new Set<string>());
  takings.forEach(({ from, take }, copy) => {
    for (const item of from.items) {
      for (const file of item.files) {
        if (!take.has(item.id)) incomplete[copy]?.add(file.path);
        else byPath.set(file.path, [...(byPath.get(file.path) ?? []), { copy, file }]);
      }
    }
  });
  return [...byPath].flatMap(([path, parts]) => {
    const [first] = parts;
    if (first === undefined) return [];
    const { copy } = first;
    if (parts.every((part) => part.copy === copy) && incomplete[copy]?.has(path) !== true) {
      const whole = takings[copy]?.from.files.find((file) => file.path === path);
      if (whole !== undefined) return [whole];
    }
    const values = parts.map((part) => jsonObjectIn(part.file));
    if (parts.length === 1 || values.some((value) => value === null)) return [first.file];
    const joined = values.reduce<unknown>(
      (before, value, index) => (index === 0 ? value : joinJsonParts(before, value)),
      null,
    );
    if (!isJsonObject(joined)) return [first.file];
    // Changed in the whole file it is from, so the comments there stay.
    const whole = takings[copy]?.from.files.find((file) => file.path === path);
    inOrderOf(
      joined,
      values.filter(isJsonObject),
      takings.flatMap(({ from }) => {
        const file = from.files.find((each) => each.path === path);
        const value = file === undefined ? null : jsonObjectIn(file);
        return value === null ? [] : [value];
      }),
    );
    const before = whole === undefined ? undefined : new TextDecoder().decode(whole.content);
    return [
      {
        ...first.file,
        content: new TextEncoder().encode(
          settingsText(path, joined, before, takings[copy]?.from.orderCounts),
        ),
      },
    ];
  });
}

/**
 * Puts the lists of `joined` that several things (`parts`) made up in the order they have in the files
 * they are from: things are sorted by name, and the order of plugins counts. The copy that has most of
 * a list gives its order; what is only in another one goes last. A list that is one thing stays.
 */
function inOrderOf(
  joined: Record<string, unknown>,
  parts: readonly Record<string, unknown>[],
  copies: readonly Record<string, unknown>[],
) {
  for (const [key, value] of Object.entries(joined)) {
    const [from, before] = [parts, copies].map((all) => all.map((each) => each[key]));
    if (from === undefined || before === undefined) continue;
    if (isJsonObject(value)) {
      inOrderOf(value, from.filter(isJsonObject), before.filter(isJsonObject));
    } else if (Array.isArray(value) && from.filter(Array.isArray).length > 1) {
      const list = (value as unknown[]).map((each) => ({ each, id: canonicalJson(each) }));
      const orders = before
        .filter(Array.isArray)
        .map((each: unknown[]) => new Map(each.map((entry, at) => [canonicalJson(entry), at])));
      const held = (order: ReadonlyMap<string, number>) =>
        list.filter(({ id }) => order.has(id)).length;
      const [order] = orders.sort((x, y) => held(y) - held(x));
      if (order === undefined) continue;
      const placeOf = (id: string) => order.get(id) ?? list.length + order.size;
      joined[key] = list.sort((x, y) => placeOf(x.id) - placeOf(y.id)).map(({ each }) => each);
    }
  }
}

/** How a thing on this PC compares with the saved copy. */
type ItemState = 'same' | 'changed' | 'only-here' | 'only-saved';

/** One thing of either copy, for the list the user ticks. */
export interface ListedItem {
  readonly item: SetupItem;
  readonly state: ItemState;
}

/** The things of both copies in the order of the agent's groups, each with its state. */
export function compareSetups(
  groups: readonly ItemGroup[],
  here: SplitSetup,
  saved: SplitSetup,
): ListedItem[] {
  const savedById = new Map(saved.items.map((item) => [item.id, item]));
  const hereIds = new Set(here.items.map((item) => item.id));
  const listed: ListedItem[] = [
    ...here.items.map((item): ListedItem => {
      const other = savedById.get(item.id);
      if (other === undefined) return { item, state: 'only-here' };
      const same =
        item.fingerprint !== undefined && other.fingerprint !== undefined
          ? item.fingerprint === other.fingerprint
          : sameFiles(item.files, other.files, saved.orderCounts ?? here.orderCounts);
      return { item, state: same ? 'same' : 'changed' };
    }),
    ...saved.items
      .filter((item) => !hereIds.has(item.id))
      .map((item): ListedItem => ({ item, state: 'only-saved' })),
  ];
  const place = new Map(groups.map((group, index) => [group.id, index]));
  const order = ({ item }: ListedItem) => place.get(item.group) ?? groups.length;
  // `sort` is stable: inside a group the agent's own order stays.
  return listed.sort((a, b) => order(a) - order(b));
}

/** A name given to `--only` or `--remove` that is no group and no thing of the setups. */
export class UnknownItemsError extends Error {
  constructor(flag: string, names: readonly string[], known: readonly string[]) {
    super(
      [
        `Nothing in ${known.length === 0 ? 'the setup' : 'the setups'} is called ${names.map((name) => `"${name}"`).join(', ')} (${flag}). Nothing was changed.`,
        ...(known.length === 0 ? [] : [`Use a group or one of these: ${known.join(', ')}`]),
      ].join('\n'),
    );
    this.name = 'UnknownItemsError';
  }
}

/** The ids `names` stand for among `listed`: a group's id stands for everything in it. */
export function idsNamed(names: readonly string[], listed: readonly ListedItem[]): Set<string> {
  return new Set(
    listed
      .filter(({ item }) => names.includes(item.id) || names.includes(item.group))
      .map(({ item }) => item.id),
  );
}

/** The names that match nothing in `listed`. */
export const unmatchedNames = (names: readonly string[], listed: readonly ListedItem[]): string[] =>
  names.filter((name) => !listed.some(({ item }) => item.id === name || item.group === name));

/** Files in portable form: this PC's home folder as `{{HOME}}`, as a bundle holds them. */
export const portableFiles = (
  files: readonly CollectedFile[],
  resolver: Parameters<typeof toBundleFiles>[1],
): CollectedFile[] => rawFiles(toBundleFiles(files, resolver));

/** Files already in portable form as bundle entries. */
export const portableBundleFiles = (files: readonly CollectedFile[]): BundleFile[] =>
  toBundleFiles(files, { toPortableText: (text) => text });

/** At most this many names in one line of a summary. */
const NAMES_SHOWN = 12;

/** `a, b, c`, or the first ones `and 20 more`. */
export function someNames(names: readonly string[]): string {
  if (names.length <= NAMES_SHOWN) return names.join(', ');
  return `${names.slice(0, NAMES_SHOWN).join(', ')} and ${String(names.length - NAMES_SHOWN)} more`;
}

/** One line per group with things in it: `Skills & agents: review, deploy`. */
export function groupLines(
  groups: readonly ItemGroup[],
  items: readonly Pick<SetupItem, 'group' | 'label'>[],
): string[] {
  return groups.flatMap((group) => {
    const labels = items.filter((item) => item.group === group.id).map((item) => item.label);
    return labels.length === 0 ? [] : [`${group.label}: ${someNames(labels)}`];
  });
}
