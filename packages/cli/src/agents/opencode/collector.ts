import type { CollectedFile, CollectOptions, Collector, ScopeTarget } from '../adapter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { createFileGatherer, uniqueByPath } from '../shared/file-gathering.ts';
import { pointedToBy, type PlaceContext } from './instruction-files.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';
import { isRefused, SKIPPED_NAMES } from './restore-rules.ts';

/**
 * The OpenCode collector, for the global setup (its config folder) and a project (its root files
 * and `.opencode/`), with the documents their `instructions` name.
 */
export function createOpencodeCollector(context: PlaceContext): Collector {
  const path = pathsOf(context.platform);

  /** Where a setup's files are, and what they are called in the bundle. */
  const placesOf = (target: ScopeTarget) => {
    if (target.kind === 'global') {
      return {
        files: DATA.global.files.map((name) => [path.join(context.baseDir, name), name] as const),
        folders: DATA.global.folders.map(
          (name) => [path.join(context.baseDir, name), name] as const,
        ),
      };
    }
    const own = (name: string) =>
      [path.join(target.projectDir, '.opencode', name), `.opencode/${name}`] as const;
    return {
      files: [
        ...DATA.project.rootFiles.map(
          (name) => [path.join(target.projectDir, name), name] as const,
        ),
        ...DATA.project.files.map(own),
      ],
      folders: DATA.project.folders.map(own),
    };
  };

  return {
    async collect(target: ScopeTarget, options: CollectOptions) {
      const files = createFileGatherer(context.platform, {
        skippedNames: SKIPPED_NAMES,
        homedir: context.homedir,
        // A cloned repository is not trusted: its links must stay inside the project.
        ...(target.kind === 'project' && { within: target.projectDir }),
        ...(options.onSkipped && { onSkipped: options.onSkipped }),
      });
      const places = placesOf(target);
      const found: CollectedFile[] = [];
      for (const [native, bundlePath] of places.files) {
        const file = await files.readIfFile(native, bundlePath);
        if (file) found.push(file);
      }
      const seen = new Set<string>();
      for (const [native, bundlePath] of places.folders) {
        const leftOut = (each: string) => isRefused(target.kind, each);
        found.push(...(await files.walk(native, bundlePath, leftOut, seen)));
      }
      const pointed = pointedToBy(target, found, context);
      for (const { what, reason } of pointed.leftOut) options.onSkipped?.(what, reason);
      for (const { nativePath, bundlePath } of pointed.documents) {
        const file = await files.readIfFile(nativePath, bundlePath);
        if (file) found.push(file);
      }
      return uniqueByPath(found);
    },
  };
}
