import type { PlatformPath } from 'node:path';

import type { CollectedFile, ScopeTarget } from '../adapter.ts';
import { isSensitiveHomePath } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { bundlePathInside } from '../shared/file-gathering.ts';
import { configIn, fileReferences, instructionPaths, skillPaths } from './opencode-config.ts';
import { HOME_DOCUMENTS_PREFIX, isDocument, isRefused } from './restore-rules.ts';

/*
 * What OpenCode's settings point to outside the synced folders: documents in `instructions` are
 * saved with the setup; skill folders, patterns and `{file:}` texts are named, never taken.
 */

export interface PlaceContext {
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

/** A document the settings name, with where it is here and in the bundle. */
interface NamedDocument {
  readonly nativePath: string;
  readonly bundlePath: string;
}

export interface PointedTo {
  readonly documents: readonly NamedDocument[];
  /** What push leaves out, with why. */
  readonly leftOut: readonly { readonly what: string; readonly reason: string }[];
}

/** An entry as a path here: `~/` is the home folder, a relative one starts at `from`. */
function nativeOf(path: PlatformPath, entry: string, from: string, homedir: string): string {
  if (/^~[\\/]/.test(entry)) return path.join(homedir, entry.slice(2));
  return path.isAbsolute(entry) ? path.normalize(entry) : path.join(from, entry);
}

/** Where a document goes in the bundle, or why it is left out. */
function placeOf(
  target: ScopeTarget,
  native: string,
  context: PlaceContext,
): { readonly bundlePath: string } | { readonly reason: string } {
  const path = pathsOf(context.platform);
  if (!isDocument(native)) {
    return { reason: 'agentnomad saves only Markdown and plain text that instructions name' };
  }
  const folder = target.kind === 'global' ? context.baseDir : target.projectDir;
  const inside = bundlePathInside(path, folder, native);
  if (inside !== null) {
    return isRefused(target.kind, inside)
      ? { reason: 'it is in a folder agentnomad never syncs' }
      : { bundlePath: inside };
  }
  if (target.kind === 'project') return { reason: 'it is outside the project' };
  const inHome = bundlePathInside(path, context.homedir, native);
  if (inHome === null) return { reason: 'it is outside the home folder' };
  return isSensitiveHomePath(inHome)
    ? { reason: 'it is in a folder for keys and logins' }
    : { bundlePath: HOME_DOCUMENTS_PREFIX + inHome };
}

/** What the settings files among `files` point to. */
export function pointedToBy(
  target: ScopeTarget,
  files: readonly CollectedFile[],
  context: PlaceContext,
): PointedTo {
  const path = pathsOf(context.platform);
  // Relative entries start at the project; in the global settings, wherever OpenCode runs.
  const from = target.kind === 'global' ? context.baseDir : target.projectDir;
  const documents = new Map<string, NamedDocument>();
  const leftOut = new Map<string, string>();
  for (const file of files) {
    const config = configIn(file);
    if (config === null) continue;
    for (const entry of instructionPaths(config)) {
      const what = `instructions "${entry}" (${file.path})`;
      if (/[*?[\]{}]/.test(entry)) {
        leftOut.set(what, 'it is a pattern; the files it finds are not saved');
        continue;
      }
      const nativePath = nativeOf(path, entry, from, context.homedir);
      const place = placeOf(target, nativePath, context);
      if ('reason' in place) leftOut.set(what, place.reason);
      else documents.set(nativePath, { nativePath, bundlePath: place.bundlePath });
    }
    for (const entry of skillPaths(config)) {
      leftOut.set(
        `skills folder "${entry}" (${file.path})`,
        "only the skills in OpenCode's own skills/ folder are saved",
      );
    }
    for (const entry of fileReferences(config)) {
      leftOut.set(
        `{file:${entry}} (${file.path})`,
        'such files often hold keys; copy it to the other PC yourself',
      );
    }
  }
  return {
    documents: [...documents.values()],
    leftOut: [...leftOut].map(([what, reason]) => ({ what, reason })),
  };
}
