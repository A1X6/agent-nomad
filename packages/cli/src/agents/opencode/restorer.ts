import type { CollectedFile, ConflictToAsk, Restorer, ScopeTarget } from '../adapter.ts';
import {
  createFileWriter,
  sameForRestore,
  type FileWriterOptions,
  type MutableReport,
} from '../shared/file-writer.ts';
import { isRedirectVariable, reviewRunnable } from './command-review.ts';
import { readingsOf } from '../shared/moved-folder.ts';
import type { PlaceContext } from '../shared/named-places.ts';
import { isNamed, pointedToBy } from './named-files.ts';
import { OPENCODE_PATHS } from './opencode-paths.data.ts';
import { destinationOf } from './restore-rules.ts';

/**
 * Writes a pulled OpenCode setup to this PC: only paths the collector could have produced, each
 * with the user's answer from pull's plan step.
 */
export function createOpencodeRestorer(options: PlaceContext & FileWriterOptions): Restorer {
  const writer = createFileWriter({ ...options, whole: OPENCODE_PATHS.wholeSettings });

  /** Where each of `files` goes, given what their own settings name. */
  const destinations = (target: ScopeTarget, files: readonly CollectedFile[]) => {
    const all = files.map((file) => file.path);
    const named = readingsOf(options, '.config/opencode').map((context) =>
      isNamed(pointedToBy(target, files, context), all),
    );
    return (path: string) =>
      destinationOf(target.kind, path, (each) => named.some((isPart) => isPart(each)));
  };

  return {
    reviewRunnable,
    merged: writer.merged,
    isRedirectVariable,

    conflicts(incoming, current): ConflictToAsk[] {
      const here = new Map(current.map((file) => [file.path, file]));
      return [...incoming]
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .flatMap((file) => {
          const mine = here.get(file.path);
          return mine === undefined ||
            sameForRestore(options.platform, file.path, mine.content, file.content)
            ? []
            : [{ path: file.path, question: { overwriteAllowed: true } }];
        });
    },

    async restore(target, files, onConflict) {
      const report: MutableReport = { written: [], skipped: [], backups: [], warnings: [] };
      const destination = destinations(target, files);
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
        await writer.writeEntry(file, native, ask, report);
      });
      // Of two settings files in one folder, OpenCode reads the one with comments last.
      for (const path of report.written.filter((each) => /(^|\/)opencode\.jsonc?$/.test(each))) {
        const other = path.endsWith('c') ? path.slice(0, -1) : `${path}c`;
        const folder = target.kind === 'global' ? options.baseDir : target.projectDir;
        if (files.some((file) => file.path === other)) continue;
        if ((await writer.readExisting(writer.resolver.toNativePath(folder, other))) === null)
          continue;
        report.warnings.push(
          `This folder has ${path} and ${other} now. OpenCode uses both, and where they differ ${path.endsWith('c') ? path : other} counts.`,
        );
      }
      return report;
    },
  };
}
