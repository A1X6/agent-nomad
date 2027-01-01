import type { CollectedFile, ScopeTarget } from '../adapter.ts';
import { underFolder } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { nativeOf, placeOf, type PlaceContext, type PlaceRules } from '../shared/named-places.ts';
import {
  configIn,
  fileReferences,
  instructionPaths,
  localReferences,
  pluginFolders,
  skillPaths,
  soundFiles,
} from './opencode-config.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';
import { isDocument, isRefused, isSetupPath } from './restore-rules.ts';

/*
 * What OpenCode's settings point to outside its own folders, by its docs: documents and patterns
 * in `instructions`, prompt texts in `{file:}`, folders in `skills`, and local plugin folders.
 * Push takes them along, and pull lets a file outside OpenCode's folders in only when the setup's
 * own settings name it, by this same rule. What cannot come along is named, with why.
 */

/** Text files the settings name: where to look, and which bundle paths that gives. */
interface NamedDocuments {
  /** The file, or the folder a pattern starts in. */
  readonly nativePath: string;
  readonly bundlePath: string;
  /** For a pattern: which bundle paths it finds; `deep`: also in folders below. */
  readonly pattern: { readonly matches: RegExp; readonly deep: boolean } | null;
}

/** A folder the settings name, with everything of it that belongs to a setup. */
interface NamedFolder {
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

/** What {@link placeOf} needs to know of OpenCode. */
const PLACE_RULES: PlaceRules = {
  agentName: 'OpenCode',
  isRefused,
  otherSetups: DATA.global.otherSetups,
};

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
    const nativePath = nativeOf(path, pattern?.start ?? entry, from, context.homedir);
    const place = placeOf(target, nativePath, context, PLACE_RULES);
    if (pattern !== null && ['', '.', '~'].includes(pattern.start)) {
      leftOut.set(what, 'it is a pattern without a folder; name a folder, e.g. docs/*.md');
      return;
    }
    if ('reason' in place) {
      leftOut.set(what, place.reason);
      return;
    }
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
    const place = placeOf(target, nativePath, context, PLACE_RULES);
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
    for (const entry of soundFiles(config)) {
      leftOut.set(named('sound', entry), 'it is a sound file; have it on the other PC too');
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
  // The folder is one skill itself.
  if (paths.includes('SKILL.md')) return new Set(paths);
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
