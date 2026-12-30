import { realpath, stat } from 'node:fs/promises';
import type { PlatformPath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAX_BUNDLE_BYTES } from '@agentnomad/contracts';

import { formatSize } from '../../ui/format-size.ts';
import type { CollectedFile, ScopeTarget } from '../adapter.ts';
import { foldedName, HOME_PREFIX, homePathProblem, underFolder } from './bundle-paths.ts';
import { pathsOf } from './detector-system.ts';
import { bundlePathInside } from './file-gathering.ts';
import { folderFiles } from './folder-files.ts';
import type { ProgramCli } from './program-cli.ts';

/*
 * Files and folders an agent's settings point to outside its own folders, for any adapter: where
 * they are here, where they go in a bundle, and which never come along.
 */

export interface PlaceContext {
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

/** The agent's own rules for {@link placeOf}. */
export interface PlaceRules {
  /** As in "it is, or holds, OpenCode's own folder". */
  readonly agentName: string;
  readonly isRefused: (target: ScopeTarget['kind'], bundlePath: string) => boolean;
  /** Other programs' folders in the home folder, with why nothing is taken from them. */
  readonly otherSetups: readonly { readonly folder: string; readonly reason: string }[];
}

/** Told what push leaves out, with why. */
export type LeftOut = (what: string, reason: string) => void;

/** An entry as a path here: `~/` is the home folder, a relative one starts at `from`. */
export function nativeOf(path: PlatformPath, entry: string, from: string, homedir: string): string {
  if (/^~[\\/]/.test(entry)) return path.join(homedir, entry.slice(2));
  if (/^file:/i.test(entry)) {
    try {
      return path.normalize(fileURLToPath(entry, { windows: path.sep === '\\' }));
    } catch {
      return entry;
    }
  }
  return path.isAbsolute(entry) ? path.normalize(entry) : path.join(from, entry);
}

/** Where a path goes in the bundle, or why it is left out. */
export function placeOf(
  target: ScopeTarget,
  native: string,
  context: PlaceContext,
  rules: PlaceRules,
): { readonly bundlePath: string } | { readonly reason: string } {
  const path = pathsOf(context.platform);
  const folder = target.kind === 'global' ? context.baseDir : target.projectDir;
  const inside = bundlePathInside(path, folder, native);
  if (inside !== null) {
    return rules.isRefused(target.kind, inside)
      ? { reason: 'it is in a folder agentnomad never syncs' }
      : { bundlePath: inside };
  }
  if (target.kind === 'project') return { reason: 'it is outside the project' };
  const inHome = bundlePathInside(path, context.homedir, native);
  if (inHome === null) return { reason: 'it is outside the home folder' };
  // Without case on every OS: Windows and macOS see `.Config` as `.config`.
  const own = foldedName(bundlePathInside(path, context.homedir, context.baseDir) ?? '');
  const folded = foldedName(inHome);
  if (own !== '' && (underFolder(own, folded) || underFolder(folded, own))) {
    return { reason: `it is, or holds, ${rules.agentName}'s own folder` };
  }
  const other = rules.otherSetups.find(
    ({ folder }) => underFolder(folded, folder) || underFolder(folder, folded),
  );
  if (other !== undefined) return { reason: other.reason };
  const problem = homePathProblem(inHome);
  return problem === null
    ? { bundlePath: HOME_PREFIX + inHome }
    : { reason: `it is in ${problem}` };
}

/** Never from a named folder: `.env` files (keys), whatever git says of them. */
const isEnvFile = (name: string) => /^\.env(\.(?!example$).*)?$/i.test(name);

/** What reading a folder the settings name needs to know. */
export interface NamedFolderOptions extends PlaceContext {
  readonly target: ScopeTarget;
  /** `git` when it is on this PC, so an ignored file never comes along. */
  readonly git: ProgramCli | null;
  readonly skippedNames: ReadonlySet<string>;
  /** Of the paths in the folder, the ones to take; without it all. */
  readonly pick?: (paths: readonly string[]) => ReadonlySet<string>;
  readonly onSkipped: LeftOut;
}

/** The files of a folder the settings name, by bundle path; what cannot come along is said. */
export async function namedFolderFiles(
  folder: { readonly nativePath: string; readonly bundlePath: string; readonly what: string },
  options: NamedFolderOptions,
): Promise<CollectedFile[]> {
  const { onSkipped, skippedNames, target } = options;
  if (!(await stat(folder.nativePath).catch(() => null))?.isDirectory()) {
    onSkipped(folder.what, 'there is no such folder on this PC');
    return [];
  }
  const { files } = await folderFiles(await realpath(folder.nativePath), {
    platform: options.platform,
    homedir: options.homedir,
    git: options.git,
    skippedNames,
    isSkipped: (each) => each.split('/').some((part) => skippedNames.has(part) || isEnvFile(part)),
    // The folder of a project may be a link: it must stay inside the project, as its files must.
    within: target.kind === 'project' ? target.projectDir : folder.nativePath,
    onSkipped: (file, reason) => {
      onSkipped(`${folder.what}: ${file}`, reason);
    },
  });
  const picked = options.pick?.(files.map((file) => file.path));
  const taken = files.filter((file) => picked === undefined || picked.has(file.path));
  if (taken.reduce((total, file) => total + file.content.byteLength, 0) > MAX_BUNDLE_BYTES) {
    onSkipped(
      folder.what,
      `its files are over the ${formatSize(MAX_BUNDLE_BYTES)} a saved setup can hold`,
    );
    return [];
  }
  return taken.map((file) => ({ ...file, path: `${folder.bundlePath}/${file.path}` }));
}
