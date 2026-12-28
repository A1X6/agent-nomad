import { RESERVED_DIR, type CollectedFile, type ItemGroup } from '../agents/adapter.ts';
import { ITEM_QUESTIONS } from '../cli/help-text.ts';
import type { ChoiceGroup, Prompter } from '../ui/prompter.ts';
import { printableLine } from '../ui/printable.ts';
import {
  idsNamed,
  joinSetups,
  sameContent,
  someNames,
  type ListedItem,
  type SplitSetup,
} from './setup-items.ts';

/*
 * What the user chooses to save or restore, thing by thing: the questions, and the same answers
 * from `--only` and `--remove`. Nothing is written or uploaded here.
 */

/** Everything, as before; a list to tick; or things named by flags. */
export type HowToChoose =
  | { readonly kind: 'all' }
  | { readonly kind: 'choose' }
  | {
      readonly kind: 'named';
      readonly only: readonly string[];
      readonly remove: readonly string[];
    };

/**
 * Asks whether to take everything or choose, unless flags already say. Without a terminal it is
 * everything, as before this question existed.
 */
export async function askHow(
  which: 'push' | 'pull',
  prompter: Pick<Prompter, 'select' | 'interactive'>,
  flags: {
    readonly only?: readonly string[] | undefined;
    readonly remove?: readonly string[] | undefined;
    /** Another flag already says what goes in, or `--yes`. */
    readonly answered: boolean;
  },
): Promise<HowToChoose> {
  if (flags.only !== undefined || flags.remove !== undefined) {
    return { kind: 'named', only: flags.only ?? [], remove: flags.remove ?? [] };
  }
  if (flags.answered || prompter.interactive === false) return { kind: 'all' };
  const text = ITEM_QUESTIONS[which];
  const kind = await prompter.select(text.how, [
    { value: 'all', label: 'Everything', hint: text.allHint },
    { value: 'choose', label: 'Let me choose', hint: text.chooseHint },
  ]);
  return { kind };
}

const labelOf = ({ item }: ListedItem) => printableLine(item.label);

/** The list under its group labels, each thing with a word on how it differs. */
function choiceGroups(
  groups: readonly ItemGroup[],
  listed: readonly ListedItem[],
  tag: (entry: ListedItem) => string | null,
): ChoiceGroup<string>[] {
  return groups.flatMap((group) => {
    const choices = listed
      .filter(({ item }) => item.group === group.id)
      .map((entry) => {
        const word = tag(entry);
        return {
          value: entry.item.id,
          label: `${labelOf(entry)}${word === null ? '' : ` [${word}]`}`,
        };
      });
    return choices.length === 0 ? [] : [{ label: group.label, choices }];
  });
}

/** What a push does with each thing of the two copies; a thing in none of them is left alone. */
export interface PushSelection {
  /** Saved from this PC. */
  readonly take: ReadonlySet<string>;
  /** Stay as the saved copy has them. */
  readonly keep: ReadonlySet<string>;
  /** Taken out of the saved copy. */
  readonly remove: ReadonlySet<string>;
}

const isSaved = ({ state }: ListedItem) => state !== 'only-here';
const isHere = ({ state }: ListedItem) => state !== 'only-saved';
const idsOf = (listed: readonly ListedItem[]) => new Set(listed.map(({ item }) => item.id));

/** `--only` and `--remove`: the named things change, everything else saved stays as it is. */
export function namedForPush(
  listed: readonly ListedItem[],
  names: { readonly only: readonly string[]; readonly remove: readonly string[] },
): PushSelection {
  const removed = idsNamed(names.remove, listed);
  const only = idsNamed(names.only, listed);
  const remove = idsOf(listed.filter((entry) => isSaved(entry) && removed.has(entry.item.id)));
  const take = idsOf(
    listed.filter(
      (entry) => isHere(entry) && only.has(entry.item.id) && !removed.has(entry.item.id),
    ),
  );
  const keep = idsOf(
    listed.filter(
      (entry) => isSaved(entry) && !take.has(entry.item.id) && !remove.has(entry.item.id),
    ),
  );
  return { take, keep, remove };
}

const PUSH_TAGS = {
  same: null,
  changed: 'changed here',
  'only-here': 'new',
  'only-saved': 'only in your saved copy',
} as const;

/**
 * The list push shows. The ticks are what the saved copy will hold. The first time everything but
 * private things is ticked; later what is saved already is, so one new tick adds one thing. A
 * thing that differs starts unticked when the saved one may be the newer (`mayBeNewer`).
 * `before`: the ticks of an earlier answer, when the list is shown again.
 */
export async function askForPush(
  prompter: Pick<Prompter, 'groupMultiselect' | 'multiselect' | 'select'>,
  setup: string,
  groups: readonly ItemGroup[],
  listed: readonly ListedItem[],
  mayBeNewer: (id: string) => boolean,
  before?: ReadonlySet<string>,
): Promise<PushSelection> {
  const optIn = new Set(groups.filter((group) => group.optIn === true).map((group) => group.id));
  const firstSave = !listed.some(isSaved);
  const initial = listed
    .filter(({ item, state }) => {
      if (before !== undefined) return before.has(item.id);
      if (firstSave) return !optIn.has(item.group);
      if (state === 'only-here') return false;
      return state !== 'changed' || !mayBeNewer(item.id);
    })
    .map(({ item }) => item.id);
  const ticked = new Set(
    await prompter.groupMultiselect(
      ITEM_QUESTIONS.push.list(setup),
      choiceGroups(groups, listed, ({ state }) => PUSH_TAGS[state]),
      { required: false, initial },
    ),
  );
  const unticked = listed.filter((entry) => isSaved(entry) && !ticked.has(entry.item.id));
  const remove = await askWhatToRemove(prompter, unticked);
  const chosen = listed.filter(({ item }) => ticked.has(item.id));
  return {
    take: idsOf(chosen.filter(isHere)),
    keep: new Set([
      ...idsOf(chosen.filter((entry) => !isHere(entry))),
      ...idsOf(unticked.filter(({ item }) => !remove.has(item.id))),
    ]),
    remove,
  };
}

/** Unticked things that are saved: keep the saved copy (the default) or take them out. */
async function askWhatToRemove(
  prompter: Pick<Prompter, 'multiselect' | 'select'>,
  unticked: readonly ListedItem[],
): Promise<ReadonlySet<string>> {
  if (unticked.length === 0) return new Set();
  const answer = await prompter.select(
    ITEM_QUESTIONS.push.unticked(someNames(unticked.map(labelOf))),
    [
      { value: 'keep', label: 'Keep them saved as they are' },
      { value: 'remove', label: 'Remove them from the saved copy' },
      ...(unticked.length > 1 ? [{ value: 'each' as const, label: 'Choose which to remove' }] : []),
    ],
  );
  if (answer === 'keep') return new Set();
  if (answer === 'remove') return idsOf(unticked);
  return new Set(
    await prompter.multiselect(
      'Which ones to remove from the saved copy?',
      unticked.map((entry) => ({ value: entry.item.id, label: labelOf(entry) })),
      { required: false, initial: [] },
    ),
  );
}

/** The list pull shows: what the saved copy has, all ticked but what was left out last time. */
export async function askForPull(
  prompter: Pick<Prompter, 'groupMultiselect'>,
  setup: string,
  groups: readonly ItemGroup[],
  listed: readonly ListedItem[],
  leftOutBefore: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const saved = listed.filter(isSaved);
  const optIn = new Set(groups.filter((group) => group.optIn === true).map((group) => group.id));
  return new Set(
    await prompter.groupMultiselect(
      ITEM_QUESTIONS.pull.list(setup),
      choiceGroups(groups, saved, ({ item, state }) => {
        // Pull does not look for these on this PC, so it cannot say how they compare.
        if (optIn.has(item.group) || item.part !== undefined) return null;
        return state === 'changed' ? 'different here' : state === 'only-saved' ? 'new here' : null;
      }),
      {
        required: false,
        initial: saved.map(({ item }) => item.id).filter((id) => !leftOutBefore.has(id)),
      },
    ),
  );
}

/**
 * The files pull restores for the picked things. A JSON file that also holds things not picked, in
 * either copy (another server of `.mcp.json`), is filled up with this PC's own parts, so choosing
 * "Overwrite" for it never drops what was not picked.
 */
export function pickedFiles(
  saved: SplitSetup,
  here: SplitSetup,
  picked: ReadonlySet<string>,
): CollectedFile[] {
  const inPart = new Set(
    [...saved.items, ...here.items]
      .filter((item) => !picked.has(item.id))
      .flatMap((item) => item.files.map((file) => file.path)),
  );
  const rest = new Set(here.items.map((item) => item.id).filter((id) => !picked.has(id)));
  const filled = new Map(
    joinSetups([
      { from: saved, take: picked },
      { from: here, take: rest },
    ]).map((file) => [file.path, file]),
  );
  return joinSetups([{ from: saved, take: picked }]).map((file) => {
    if (!inPart.has(file.path) || file.path.startsWith(`${RESERVED_DIR}/`)) return file;
    const whole = filled.get(file.path) ?? file;
    const mine = here.files.find((entry) => entry.path === file.path);
    return mine !== undefined && sameContent(mine, whole) ? mine : whole;
  });
}
