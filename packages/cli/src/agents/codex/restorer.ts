import { stat } from 'node:fs/promises';

import { canonicalJson, settingsObject } from '../../system/json.ts';
import type {
  CollectedFile,
  ConflictResolver,
  ConflictToAsk,
  Restorer,
  ScopeTarget,
} from '../adapter.ts';
import {
  createFileWriter,
  sameForRestore,
  type FileWriterOptions,
  type MutableReport,
} from '../shared/file-writer.ts';
import { readingsOf } from '../shared/moved-folder.ts';
import type { PlaceContext } from '../shared/named-places.ts';
import {
  configIn,
  isConfigPath,
  isGlobalConfig,
  splitLocal,
  withLocalOf,
  withoutLocal,
} from './codex-config.ts';
import { CODEX_PATHS } from './codex-paths.data.ts';
import { isRedirectVariable, reviewRunnable } from './command-review.ts';
import { isNamed, moreInstructionsHere, pointedToBy } from './named-files.ts';
import { destinationOf } from './restore-rules.ts';

/** Whether two settings files say the same, whatever their comments and order. */
const sameSettings = (a: CollectedFile, b: CollectedFile): boolean => {
  const [left, right] = [configIn(a), configIn(b)];
  return left !== null && right !== null && canonicalJson(left) === canonicalJson(right);
};

/**
 * Writes a pulled Codex setup to this PC: only paths the collector could have produced, each with
 * the user's answer from pull's plan step. The settings that belong to this PC (`localSettings`)
 * are never taken from a bundle, and never changed here, whatever the answer.
 */
export function createCodexRestorer(options: PlaceContext & FileWriterOptions): Restorer {
  const writer = createFileWriter({ ...options, whole: CODEX_PATHS.wholeSettings });

  /** Where each of `files` goes, given what their own settings name. */
  const destinations = async (target: ScopeTarget, files: readonly CollectedFile[]) => {
    const moreInstructions = target.kind === 'project' ? await moreInstructionsHere(options) : [];
    const named = readingsOf({ ...options, moreInstructions }, '.codex').map((context) =>
      isNamed(pointedToBy(target, files, context)),
    );
    return (path: string) =>
      destinationOf(target.kind, path, (each) => named.some((isPart) => isPart(each)));
  };

  /** Says when a merge left both ways to set what Codex may do: it follows only one. */
  async function warnOfBothWays(
    name: string,
    native: string,
    mine: Record<string, unknown> | null,
    theirs: Record<string, unknown> | null,
    report: MutableReport,
  ): Promise<void> {
    const now = await writer.readExisting(native);
    const merged = now instanceof Uint8Array ? settingsObject(now, name) : null;
    const ways = (config: Record<string, unknown> | null) =>
      CODEX_PATHS.permissionWays.filter((keys) => keys.some((key) => config?.[key] !== undefined))
        .length;
    if (ways(merged) > 1 && ways(theirs) < 2 && ways(mine) < 2) {
      report.warnings.push(
        `${name} now has both sandbox_mode and default_permissions, one from this PC and one from the saved setup. Codex follows only one of them: keep the one you want.`,
      );
    }
  }

  /** Writes a settings file that Codex writes to as well, beside what is this PC's own in it. */
  async function writeConfig(
    file: CollectedFile,
    native: string,
    ask: ConflictResolver,
    report: MutableReport,
  ): Promise<void> {
    const saved = withoutLocal(file);
    if (saved === null) return;
    const existing = await writer.readExisting(native);
    const text = existing instanceof Uint8Array ? new TextDecoder().decode(existing) : null;
    const here = text === null ? null : settingsObject(text, file.path);
    const theirs = configIn(saved);
    if (text === null || here === null || theirs === null) {
      await writer.writeEntry(saved, native, ask, report);
      return;
    }
    const mine = splitLocal(here).shared;
    if (canonicalJson(mine) === canonicalJson(theirs)) return;
    const both = withLocalOf(text, saved);
    if (Object.keys(mine).length > 0) {
      await writer.writeEntry(both, native, ask, report);
      await warnOfBothWays(file.path, native, mine, theirs, report);
      return;
    }
    // Only this PC's own settings are here, and all of them stay: nothing to ask or back up.
    const { mode } = await stat(native);
    await writer.writeAtomically(native, both.content, mode & 0o777);
    report.written.push(file.path);
  }

  return {
    merged: writer.merged,
    reviewRunnable: (incoming, current, how) => reviewRunnable(incoming, current, options, how),
    isRedirectVariable,

    conflicts(incoming, current): ConflictToAsk[] {
      const here = new Map(current.map((file) => [file.path, file]));
      return [...incoming]
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .flatMap((file) => {
          const mine = here.get(file.path);
          return mine === undefined ||
            sameForRestore(options.platform, file.path, mine.content, file.content) ||
            (isGlobalConfig(file.path) && sameSettings(mine, withoutLocal(file) ?? mine))
            ? []
            : [{ path: file.path, question: { overwriteAllowed: true } }];
        });
    },

    async restore(target, files, onConflict) {
      const report: MutableReport = { written: [], skipped: [], backups: [], warnings: [] };
      const destination = await destinations(target, files);
      await writer.writeEach(files, onConflict, report, async (file, ask) => {
        const place = destination(file.path);
        if (place.kind === 'metadata') return;
        if (place.kind === 'refused') {
          writer.refuse(file, place.reason, report);
          return;
        }
        const folder =
          place.kind === 'home'
            ? options.homedir
            : target.kind === 'global'
              ? options.baseDir
              : target.projectDir;
        const native = writer.resolver.toNativePath(folder, place.path);
        if (target.kind === 'global' && isGlobalConfig(file.path)) {
          await writeConfig(file, native, ask, report);
        } else {
          const before = isConfigPath(file.path) ? await writer.readExisting(native) : null;
          await writer.writeEntry(file, native, ask, report);
          if (before instanceof Uint8Array) {
            const mine = settingsObject(before, file.path);
            await warnOfBothWays(file.path, native, mine, configIn(file), report);
          }
        }
      });
      return report;
    },
  };
}
