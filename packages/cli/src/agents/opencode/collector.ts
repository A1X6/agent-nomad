import { readdir, realpath, stat } from 'node:fs/promises';

import { MAX_BUNDLE_BYTES } from '@agentnomad/contracts';

import { formatSize } from '../../ui/format-size.ts';
import type { CollectedFile, CollectOptions, Collector, ScopeTarget } from '../adapter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import {
  bundlePathInside,
  createFileGatherer,
  uniqueByPath,
  type FileGatherer,
} from '../shared/file-gathering.ts';
import { folderFiles } from '../shared/folder-files.ts';
import { homeFilesIn, homeProgramReason } from '../shared/home-programs.ts';
import type { ProgramCli } from '../shared/program-cli.ts';
import {
  isNamed,
  pointedToBy,
  skillFilesOf,
  type NamedFolder,
  type PlaceContext,
} from './named-files.ts';
import { configIn, programsIn } from './opencode-config.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';
import { HOME_PREFIX, isDocument, isRefused, SKIPPED_NAMES } from './restore-rules.ts';

export interface CollectorOptions extends PlaceContext {
  /** Finds `git` (`findGit`), so an ignored file of a named folder never comes along. */
  readonly git: () => Promise<ProgramCli | null>;
}

/** Never from a named folder: clutter, and `.env` files (keys), whatever git says of them. */
const isSkipped = (path: string) =>
  path
    .split('/')
    .some((part) => SKIPPED_NAMES.has(part) || /^\.env(\.(?!example$).*)?$/i.test(part));

/**
 * The OpenCode collector, for the global setup (its config folder and the skills agents share) and
 * a project (its root files, `.opencode/` and its shared skills), with what their settings name.
 */
export function createOpencodeCollector(context: CollectorOptions): Collector {
  const path = pathsOf(context.platform);
  const shared = DATA.sharedSkills.split('/');

  /** Where a setup's files are, and what they are called in the bundle. */
  const placesOf = (target: ScopeTarget) => {
    if (target.kind === 'global') {
      const own = (name: string) => [path.join(context.baseDir, name), name] as const;
      return {
        files: DATA.global.files.map(own),
        // The shared skills last: one linked from OpenCode's own folder is saved there.
        folders: [
          ...DATA.global.folders.map(own),
          [path.join(context.homedir, ...shared), HOME_PREFIX + DATA.sharedSkills] as const,
        ],
      };
    }
    const at = (name: string) => [path.join(target.projectDir, name), name] as const;
    const own = (name: string) =>
      [path.join(target.projectDir, '.opencode', name), `.opencode/${name}`] as const;
    return {
      files: [...DATA.project.rootFiles.map(at), ...DATA.project.files.map(own)],
      folders: [
        ...DATA.project.folders.map(own),
        [path.join(target.projectDir, ...shared), DATA.sharedSkills] as const,
      ],
    };
  };

  /** The text files under a folder that a pattern may find, by bundle path. */
  async function documentsIn(folder: string, prefix: string, deep: boolean) {
    const found: (readonly [string, string])[] = [];
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (SKIPPED_NAMES.has(entry.name)) continue;
      const place = [path.join(folder, entry.name), `${prefix}/${entry.name}`] as const;
      if (entry.isDirectory()) {
        if (deep) found.push(...(await documentsIn(...place, deep)));
      } else if (isDocument(entry.name)) found.push(place);
    }
    return found;
  }

  /** What a folder the settings name adds to the setup; what cannot come along is said. */
  async function filesOfFolder(
    folder: NamedFolder,
    target: ScopeTarget,
    onSkipped: (what: string, reason: string) => void,
  ): Promise<CollectedFile[]> {
    if (!(await stat(folder.nativePath).catch(() => null))?.isDirectory()) {
      onSkipped(folder.what, 'there is no such folder on this PC');
      return [];
    }
    // The folder of a project may be a link: it must stay inside the project, as its files must.
    const within = target.kind === 'project' ? target.projectDir : folder.nativePath;
    const { files } = await folderFiles(await realpath(folder.nativePath), {
      platform: context.platform,
      homedir: context.homedir,
      git: await context.git(),
      skippedNames: SKIPPED_NAMES,
      isSkipped,
      within,
      onSkipped: (file, reason) => {
        onSkipped(`${folder.what}: ${file}`, reason);
      },
    });
    const skills = folder.kind === 'skills' ? skillFilesOf(files.map((file) => file.path)) : null;
    const taken = files.filter((file) => skills === null || skills.has(file.path));
    if (taken.reduce((total, file) => total + file.content.byteLength, 0) > MAX_BUNDLE_BYTES) {
      onSkipped(
        folder.what,
        `its files are over the ${formatSize(MAX_BUNDLE_BYTES)} a saved setup can hold`,
      );
      return [];
    }
    return taken.map((file) => ({ ...file, path: `${folder.bundlePath}/${file.path}` }));
  }

  /** What the settings among `found` point to. */
  async function named(
    target: ScopeTarget,
    found: readonly CollectedFile[],
    files: FileGatherer,
    onSkipped: (what: string, reason: string) => void,
  ): Promise<CollectedFile[]> {
    const pointed = pointedToBy(target, found, context);
    for (const { what, reason } of pointed.leftOut) onSkipped(what, reason);
    const more: CollectedFile[] = [];
    for (const { nativePath, bundlePath, pattern } of pointed.documents) {
      const places =
        pattern === null
          ? [[nativePath, bundlePath] as const]
          : (await documentsIn(nativePath, bundlePath, pattern.deep)).filter(([, each]) =>
              pattern.matches.test(each),
            );
      for (const [native, each] of places) {
        const file = await files.readIfFile(native, each);
        if (file) more.push(file);
      }
    }
    for (const folder of pointed.folders) {
      more.push(...(await filesOfFolder(folder, target, onSkipped)));
    }
    // By pull's own rule, so nothing is saved that pull would refuse.
    const allowed = isNamed(
      pointed,
      more.map((file) => file.path),
    );
    return more.filter((file) => allowed(file.path) && !isRefused(target.kind, file.path));
  }

  /** Names each program of the user's own the settings start that this setup does not hold. */
  async function namePrograms(
    target: ScopeTarget,
    found: readonly CollectedFile[],
    onSkipped: (what: string, reason: string) => void,
  ): Promise<void> {
    const saved = new Set(found.map((file) => file.path));
    const folder = target.kind === 'global' ? context.baseDir : target.projectDir;
    for (const file of found) {
      for (const { what, words } of programsIn(configIn(file) ?? {})) {
        for (const { native, shown } of await homeFilesIn(words, context)) {
          const inside = bundlePathInside(path, folder, native);
          const inHome = bundlePathInside(path, context.homedir, native);
          // One in the project is there on the other PC too.
          if (inside !== null && (target.kind === 'project' || saved.has(inside))) continue;
          if (inHome === null || !saved.has(HOME_PREFIX + inHome)) {
            onSkipped(what, homeProgramReason(shown));
          }
        }
      }
    }
  }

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
      const leftOut = (each: string) => isRefused(target.kind, each);
      for (const [native, bundlePath] of places.folders) {
        found.push(...(await files.walk(native, bundlePath, leftOut, seen)));
      }
      const elsewhere = await named(target, found, files, (what, reason) =>
        options.onSkipped?.(what, reason),
      );
      const all = uniqueByPath([...found, ...elsewhere]);
      if (options.onSkipped) await namePrograms(target, all, options.onSkipped);
      return all;
    },
  };
}
