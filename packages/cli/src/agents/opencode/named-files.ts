import type { PlatformPath } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CollectedFile, ScopeTarget } from '../adapter.ts';
import { foldedName, homePathProblem, underFolder } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { bundlePathInside } from '../shared/file-gathering.ts';
import {
  configIn,
  fileReferences,
  instructionPaths,
  localReferences,
  pluginFolders,
  skillPaths,
} from './opencode-config.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';
import { HOME_PREFIX, isDocument, isRefused, isSetupPath } from './restore-rules.ts';

/*
 * What OpenCode's settings point to outside its own folders, by its docs: documents and patterns
 * in `instructions`, prompt texts in `{file:}`, folders in `skills`, and local plugin folders.
 * Push takes them along, and pull lets a file outside OpenCode's folders in only when the setup's
 * own settings name it, by this same rule. What cannot come along is named, with why.
 */

export interface PlaceContext {
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

/** Text files the settings name: where to look, and which bundle paths that gives. */
interface NamedDocuments {
  /** The file, or the folder a pattern starts in. */
  readonly nativePath: string;
  readonly bundlePath: string;
  /** For a pattern: which bundle paths it finds; `deep`: also in folders below. */
  readonly pattern: { readonly matches: RegExp; readonly deep: boolean } | null;
}

/** A folder the settings name, with everything of it that belongs to a setup. */
export interface NamedFolder {
  readonly kind: 'skills' | 'plugin';
  readonly nativePath: string;
  readonly bundlePath: string;
  /** How messages name it. */
  readonly what: string;
}

export interface PointedTo {
  readonly documents: readonly NamedDocuments[];
  readonly folders: readonly NamedFolder[];
  /** What push leaves out, with why. */
  readonly leftOut: readonly { readonly what: string; readonly reason: string }[];
}

/** An entry as a path here: `~/` is the home folder, a relative one starts at `from`. */
function nativeOf(path: PlatformPath, entry: string, from: string, homedir: string): string {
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
function placeOf(
  target: ScopeTarget,
  native: string,
  context: PlaceContext,
): { readonly bundlePath: string } | { readonly reason: string } {
  const path = pathsOf(context.platform);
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
  // Without case on every OS: Windows and macOS see `.Config` as `.config`.
  const own = foldedName(bundlePathInside(path, context.homedir, context.baseDir) ?? '');
  const folded = foldedName(inHome);
  if (own !== '' && (underFolder(own, folded) || underFolder(folded, own))) {
    return { reason: "it is, or holds, OpenCode's own folder" };
  }
  const other = DATA.global.otherSetups.find(
    ({ folder }) => underFolder(folded, folder) || underFolder(folder, folded),
  );
  if (other !== undefined) return { reason: other.reason };
  const problem = homePathProblem(inHome);
  return problem === null
    ? { bundlePath: HOME_PREFIX + inHome }
    : { reason: `it is in ${problem}` };
}

const NO_DOCUMENT = 'agentnomad takes only Markdown and plain text along from there';

/** The start of a pattern that has no wildcard, and the rest; `null`: no pattern this reads. */
function splitPattern(entry: string): { readonly start: string; readonly rest: string } | null {
  const parts = entry.split(/[\\/]/);
  const first = parts.findIndex((part) => /[*?[\]{}]/.test(part));
  if (first === -1) return null;
  return { start: parts.slice(0, first).join('/'), rest: parts.slice(first).join('/') };
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `*`, `?`, `**` and `{a,b}` as a regular expression; `null` for a form it does not read. */
function patternSource(rest: string): string | null {
  if (/[[\]!]|\{[^}]*\{/.test(rest)) return null;
  const source = rest
    .split(/(\*\*\/|\*\*|\*|\?|\{[^{}]*\})/)
    .map((piece) => {
      if (piece === '**/') return '(?:[^/]+/)*';
      if (piece === '**') return '.*';
      if (piece === '*') return '[^/]*';
      if (piece === '?') return '[^/]';
      return piece.startsWith('{')
        ? `(?:${piece.slice(1, -1).split(',').map(escaped).join('|')})`
        : escaped(piece);
    })
    .join('');
  return source;
}

/** What the settings files among `files` point to. */
export function pointedToBy(
  target: ScopeTarget,
  files: readonly CollectedFile[],
  context: PlaceContext,
): PointedTo {
  const path = pathsOf(context.platform);
  const root = target.kind === 'global' ? context.baseDir : target.projectDir;
  const documents = new Map<string, NamedDocuments>();
  const folders = new Map<string, NamedFolder>();
  const leftOut = new Map<string, string>();

  const addDocument = (what: string, entry: string, from: string) => {
    const pattern = splitPattern(entry);
    const place = placeOf(target, nativeOf(path, pattern?.start ?? entry, from, context.homedir), {
      ...context,
    });
    if (pattern !== null && ['', '.', '~'].includes(pattern.start)) {
      leftOut.set(what, 'it is a pattern without a folder; name a folder, e.g. docs/*.md');
      return;
    }
    if ('reason' in place) {
      leftOut.set(what, place.reason);
      return;
    }
    const nativePath = nativeOf(path, pattern?.start ?? entry, from, context.homedir);
    const { bundlePath } = place;
    if (pattern === null) {
      if (isDocument(entry)) documents.set(bundlePath, { nativePath, bundlePath, pattern: null });
      else leftOut.set(what, NO_DOCUMENT);
      return;
    }
    const source = patternSource(pattern.rest);
    if (source === null) {
      leftOut.set(what, 'agentnomad cannot read this kind of pattern');
      return;
    }
    documents.set(`${bundlePath}/${pattern.rest}`, {
      nativePath,
      bundlePath,
      pattern: {
        matches: new RegExp(`^${escaped(bundlePath)}/${source}$`),
        deep: pattern.rest.includes('/') || pattern.rest.includes('**'),
      },
    });
  };

  const addFolder = (kind: NamedFolder['kind'], what: string, entry: string, from: string) => {
    const nativePath = nativeOf(path, entry, from, context.homedir);
    const place = placeOf(target, nativePath, context);
    if ('reason' in place) leftOut.set(what, place.reason);
    // One inside OpenCode's own folders is part of the setup already.
    else if (!isSetupPath(target.kind, `${place.bundlePath}/x`)) {
      folders.set(`${kind} ${place.bundlePath}`, {
        kind,
        nativePath,
        bundlePath: place.bundlePath,
        what,
      });
    }
  };

  for (const file of files) {
    const config = configIn(file);
    if (config === null) continue;
    // Where the settings file is: its plugins and `{file:}` start there.
    const beside = file.path.startsWith('.opencode/') ? path.join(root, '.opencode') : root;
    const named = (name: string, entry: string) => `${name} "${entry}" (${file.path})`;
    for (const entry of instructionPaths(config)) {
      addDocument(named('instructions', entry), entry, root);
    }
    for (const entry of skillPaths(config)) {
      const what = named('skills folder', entry);
      // A relative one in the global settings means a folder of whatever project is open.
      if (target.kind === 'global' && !/^~[\\/]/.test(entry) && !path.isAbsolute(entry)) {
        leftOut.set(what, 'it belongs to each project; save it with the project');
      } else addFolder('skills', what, entry, root);
    }
    for (const entry of pluginFolders(config)) {
      addFolder('plugin', named('plugin folder', entry), entry, beside);
    }
    for (const entry of localReferences(config)) {
      leftOut.set(
        named('reference', entry),
        'it is a folder with your own files; have it on the other PC too',
      );
    }
    for (const { entry, isPrompt } of fileReferences(config)) {
      const what = `{file:${entry}} (${file.path})`;
      if (isPrompt) addDocument(what, entry, beside);
      else leftOut.set(what, 'such files often hold keys; copy it to the other PC yourself');
    }
  }
  return {
    documents: [...documents.values()],
    folders: [...folders.values()],
    leftOut: [...leftOut].map(([what, reason]) => ({ what, reason })),
  };
}

/**
 * The files of a named skill folder that OpenCode reads as skills, by path from it (its skills
 * page): Markdown at the top, and every folder with a `SKILL.md`, with all it holds.
 */
export function skillFilesOf(paths: readonly string[]): Set<string> {
  const skills = paths
    .filter((path) => path.endsWith('/SKILL.md'))
    .map((path) => path.slice(0, -'/SKILL.md'.length));
  return new Set(
    paths.filter(
      (path) => /^[^/]+\.md$/.test(path) || skills.some((folder) => underFolder(path, folder)),
    ),
  );
}

/** Whether the settings name this bundle path: a document, or a file of a folder they name. */
export function isNamed(
  { documents, folders }: PointedTo,
  all: readonly string[],
): (path: string) => boolean {
  const inFolders = new Set(
    folders.flatMap(({ kind, bundlePath }) => {
      const inside = all
        .filter((path) => path.startsWith(`${bundlePath}/`))
        .map((path) => path.slice(bundlePath.length + 1));
      const taken = kind === 'skills' ? skillFilesOf(inside) : inside;
      return [...taken].map((path) => `${bundlePath}/${path}`);
    }),
  );
  return (path) =>
    inFolders.has(path) ||
    (isDocument(path) &&
      documents.some(({ bundlePath, pattern }) =>
        pattern === null ? bundlePath === path : pattern.matches.test(path),
      ));
}
