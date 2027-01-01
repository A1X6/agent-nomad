import { hasUnsafeNumber } from '@agentnomad/core';

import { isJsonObject, joinJsonParts, settingsObject } from '../../system/json.ts';
import type { CollectedFile, SetupItem } from '../adapter.ts';
import { settingsFile } from './file-gathering.ts';

/*
 * Putting a setup's files together into single things (`SetupItem`), for any agent's `items`
 * rules: each thing gets whole files or its part of a settings file other things are in too.
 */

/**
 * The settings file as an object, or `null` when it is none or holds a number JSON cannot keep: such
 * a file is one thing, as taking a part of it would write the number back changed.
 */
export function parsed(file: CollectedFile): Record<string, unknown> | null {
  const value = settingsObject(file.content, file.path);
  return value === null || hasUnsafeNumber(value) ? null : value;
}

/** `foo.md` → `foo`; a folder's name stays. */
export const withoutExtension = (name: string) => name.replace(/\.(md|json|js|ts|mjs)$/i, '');

/** Collects the parts of each thing, in the order first seen. */
export class ItemBuilder<G extends string = string> {
  readonly #items = new Map<
    string,
    { group: G; label: string; part?: string; osSpecific?: boolean; files: CollectedFile[] }
  >();

  add(
    id: string,
    group: G,
    label: string,
    file: CollectedFile,
    options: {
      readonly part?: string;
      readonly relabel?: boolean;
      readonly osSpecific?: boolean;
    } = {},
  ): void {
    const known = this.#items.get(id);
    if (known === undefined) {
      this.#items.set(id, {
        group,
        label,
        files: [file],
        ...(options.part !== undefined && { part: options.part }),
        ...(options.osSpecific === true && { osSpecific: true }),
      });
      return;
    }
    if (options.relabel === true) Object.assign(known, { label, group });
    // Two parts of one file for the same thing (its on/off setting and its answers) are one.
    const index = known.files.findIndex((entry) => entry.path === file.path);
    const before = known.files[index];
    if (before === undefined) known.files.push(file);
    else known.files[index] = joinParts(before, file);
  }

  remove(id: string): void {
    this.#items.delete(id);
  }

  items(): SetupItem[] {
    return [...this.#items].map(([id, item]) => ({ id, ...item }));
  }
}

/** Two parts of one settings file put together; a file that is none stays as it is. */
function joinParts(a: CollectedFile, b: CollectedFile): CollectedFile {
  const [first, second] = [parsed(a), parsed(b)];
  const joined = first === null || second === null ? null : joinJsonParts(first, second);
  return isJsonObject(joined) ? { ...a, content: settingsFile(a.path, joined).content } : a;
}

/** A part of the settings file `whole`: an object with only these entries. */
export const partOf = (whole: CollectedFile, value: Record<string, unknown>): CollectedFile => ({
  ...whole,
  content: settingsFile(whole.path, value).content,
});

/** The things by label, whatever their case. */
export const byLabel = (a: SetupItem, b: SetupItem): number => {
  const [left, right] = [a.label.toLowerCase(), b.label.toLowerCase()];
  return left < right ? -1 : left > right ? 1 : 0;
};
