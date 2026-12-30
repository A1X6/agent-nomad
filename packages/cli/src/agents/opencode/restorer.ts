import type { CollectedFile, ConflictToAsk, Restorer, ScopeTarget } from '../adapter.ts';
import {
  createFileWriter,
  sameForRestore,
  type FileWriterOptions,
  type MutableReport,
} from '../shared/file-writer.ts';
import { isRedirectVariable, reviewRunnable } from './command-review.ts';
import type { PlaceContext } from '../shared/named-places.ts';
import { isNamed, pointedToBy } from './named-files.ts';
import { destinationOf } from './restore-rules.ts';

/**
 * Writes a pulled OpenCode setup to this PC: only paths the collector could have produced, each
 * with the user's answer from pull's plan step.
 */
export function createOpencodeRestorer(options: PlaceContext & FileWriterOptions): Restorer {
  const writer = createFileWriter(options);

  /** Where each of `files` goes, given what their own settings name. */
  const destinations = (target: ScopeTarget, files: readonly CollectedFile[]) => {
    const named = isNamed(
      pointedToBy(target, files, options),
      files.map((file) => file.path),
    );
    return (path: string) => destinationOf(target.kind, path, named);
  };

  return {
    reviewRunnable,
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
      return report;
    },
  };
}
