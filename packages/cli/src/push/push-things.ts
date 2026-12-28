import type { SourceOs } from '@agentnomad/contracts';

import type { CollectedFile, ItemGroup } from '../agents/adapter.ts';
import type { PushSelection } from '../items/choose-items.ts';
import { joinSetups, type ListedItem, type SplitSetup } from '../items/setup-items.ts';

/** The saved copy a push changes in part. */
export interface SavedCopy extends SplitSetup {
  readonly sourceOs: SourceOs;
}

/** What a push changes in the saved copy, by the things' names, for its summary. */
export interface SetupChanges {
  readonly added: readonly string[];
  readonly updated: readonly string[];
  /** New or updated things of an `optIn` group (keys, memory), apart from the two above. */
  readonly private: readonly string[];
  readonly removed: readonly string[];
  readonly kept: readonly string[];
}

/** The new saved copy: chosen things from this PC, the others as they were saved. */
export interface ThingsPlan {
  /** In portable form. */
  readonly files: readonly CollectedFile[];
  readonly sourceOs: SourceOs;
  readonly changes: SetupChanges;
  /** Things whose saved copy this PC does not follow, noted for its next push. */
  readonly leftOut: readonly string[];
}

/**
 * Puts the new saved copy together. The OS it names is where its hooks come from, as pull uses it
 * to say that a hook likely does not run on another OS.
 */
export function planThings(input: {
  readonly groups: readonly ItemGroup[];
  readonly here: SplitSetup;
  readonly saved: SavedCopy | null;
  readonly listed: readonly ListedItem[];
  readonly selection: PushSelection;
  readonly leftOutBefore: ReadonlySet<string>;
  readonly os: SourceOs;
}): ThingsPlan {
  const { groups, here, saved, listed, selection, leftOutBefore, os } = input;
  const { take, keep, remove } = selection;
  const optIn = new Set(groups.filter((group) => group.optIn === true).map((group) => group.id));
  const labels = (matches: (entry: ListedItem) => boolean) =>
    listed.filter(matches).map(({ item }) => item.label);
  const keptHooks = saved?.items.some((item) => item.osSpecific === true && keep.has(item.id));
  return {
    files: joinSetups([
      { from: here, take },
      ...(saved === null ? [] : [{ from: saved, take: keep }]),
    ]),
    sourceOs: saved !== null && keptHooks === true ? saved.sourceOs : os,
    changes: {
      added: labels(
        ({ item, state }) => take.has(item.id) && state === 'only-here' && !optIn.has(item.group),
      ),
      updated: labels(
        ({ item, state }) => take.has(item.id) && state === 'changed' && !optIn.has(item.group),
      ),
      private: labels(
        ({ item, state }) => take.has(item.id) && state !== 'same' && optIn.has(item.group),
      ),
      removed: labels(({ item }) => remove.has(item.id)),
      kept: labels(
        ({ item, state }) => keep.has(item.id) || (take.has(item.id) && state === 'same'),
      ),
    },
    leftOut: listed
      .filter(
        ({ item, state }) =>
          // Things only picked by themselves are always kept, so there is nothing to note.
          item.pickedOnly !== true &&
          keep.has(item.id) &&
          (state === 'only-saved' || leftOutBefore.has(item.id)),
      )
      .map(({ item }) => item.id),
  };
}

/**
 * A push of everything that still keeps the saved copy of what this PC left out of its pull, and
 * of things that are only ever picked by themselves (chats).
 */
export function everythingBut(
  listed: readonly ListedItem[],
  leftOut: ReadonlySet<string>,
): PushSelection {
  const ids = (matches: (entry: ListedItem) => boolean) =>
    new Set(listed.filter(matches).map(({ item }) => item.id));
  const keep = ids(
    ({ item, state }) =>
      state !== 'only-here' && (item.pickedOnly === true || leftOut.has(item.id)),
  );
  return {
    keep,
    take: ids(({ item, state }) => state !== 'only-saved' && !keep.has(item.id)),
    remove: ids(({ item, state }) => state === 'only-saved' && !keep.has(item.id)),
  };
}
