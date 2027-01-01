import { readFile } from 'node:fs/promises';

import { isJsonObject, settingsObject, strings } from '../../system/json.ts';
import type { CollectedFile, ScopeTarget } from '../adapter.ts';
import { extensionOf, foldsNames, HOME_PREFIX } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { bundlePathInside } from '../shared/file-gathering.ts';
import { nativeOf, placeOf, type PlaceContext, type PlaceRules } from '../shared/named-places.ts';
import { configIn, MAIN_CONFIG, programsOf, valuesAt, walkSettings } from './codex-config.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';
import { isRefused, isSetupPath } from './restore-rules.ts';

/*
 * What a Codex setup points to outside its fixed files and folders: instruction files its settings
 * name, scripts in Codex's own folder that its hooks and servers start, and the folders of the
 * user's own plugins. Push takes them along, and pull lets such a file in only when the setup's
 * own settings name it, by this same rule. What cannot come along is named, with why.
 */

const PLACE_RULES: PlaceRules = {
  agentName: 'Codex',
  isRefused,
  otherSetups: DATA.global.otherSetups,
};

interface NamedPlace {
  readonly nativePath: string;
  readonly bundlePath: string;
  /** How messages name it. */
  readonly what: string;
}

export interface PointedTo {
  /** Files; one that is not there is said only when a setting names it as its file. */
  readonly files: readonly (NamedPlace & { readonly required: boolean })[];
  /** Folders of the user's own plugins. */
  readonly folders: readonly NamedPlace[];
  /** What push leaves out, with why. */
  readonly leftOut: readonly { readonly what: string; readonly reason: string }[];
  /** The same, said only when the file is there. */
  readonly notTaken: readonly {
    readonly nativePath: string;
    readonly what: string;
    readonly reason: string;
  }[];
}

/** Codex's folder as a command may write it. */
const CODEX_HOME = /^(\$CODEX_HOME|\$\{CODEX_HOME\}|%CODEX_HOME%|\$env:CODEX_HOME)(?=[\\/])/i;
const HOME = /^(~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)(?=[\\/]|$)/i;

/** A word of a command with the folders in it that Codex and the shell know. */
export const placed = (word: string, context: Pick<PlaceContext, 'baseDir' | 'homedir'>): string =>
  word.replace(CODEX_HOME, () => context.baseDir).replace(HOME, () => context.homedir);

/** The local folders of a plugin list (`marketplace.json`), as they are written there. */
function pluginFoldersIn(file: CollectedFile): { name: string; folder: string }[] {
  const { plugins } = settingsObject(file.content) ?? {};
  if (!Array.isArray(plugins)) return [];
  return (plugins as unknown[]).flatMap((plugin) => {
    if (!isJsonObject(plugin)) return [];
    const { source, name } = plugin;
    const folder =
      typeof source === 'string'
        ? source
        : isJsonObject(source) && source['source'] === 'local'
          ? source['path']
          : undefined;
    return typeof folder === 'string' && /^\.{1,2}[\\/]/.test(folder)
      ? [{ name: typeof name === 'string' ? name : folder, folder }]
      : [];
  });
}

/** More names of instruction files, from Codex's own settings on this PC. */
export async function moreInstructionsHere(context: PlaceContext): Promise<readonly string[]> {
  const file = pathsOf(context.platform).join(context.baseDir, MAIN_CONFIG);
  const text = await readFile(file, 'utf8').catch(() => '');
  return strings(settingsObject(text, MAIN_CONFIG)?.[DATA.moreInstructions.setting]);
}

const PLUGIN_LISTS = DATA.pluginLists.map((name) => `${DATA.sharedPlugins}/${name}`);

/** What the files of a setup point to. */
export function pointedToBy(
  target: ScopeTarget,
  files: readonly CollectedFile[],
  context: PlaceContext & { readonly moreInstructions?: readonly string[] },
): PointedTo {
  const path = pathsOf(context.platform);
  const root = target.kind === 'global' ? context.baseDir : target.projectDir;
  const found = new Map<string, NamedPlace & { readonly required: boolean }>();
  const folders = new Map<string, NamedPlace>();
  const leftOut = new Map<string, string>();
  const notTaken: { nativePath: string; what: string; reason: string }[] = [];

  // Codex reads these in a folder without an `AGENTS.md`; the names may come from either settings.
  const { setting, extensions } = DATA.moreInstructions;
  const names = [
    ...(context.moreInstructions ?? []),
    ...files.flatMap((file) => strings(configIn(file)?.[setting])),
  ];
  for (const name of target.kind === 'project' ? names : []) {
    // Codex takes no path here either.
    if (/[\\/]/.test(name) || isRefused('project', name) || isSetupPath('project', name)) continue;
    const nativePath = path.join(root, name);
    if (!extensions.includes(extensionOf(name))) {
      notTaken.push({
        nativePath,
        what: name,
        reason: `agentnomad takes only ${extensions.join(', ')} files as more instructions`,
      });
      continue;
    }
    found.set(name, { nativePath, bundlePath: name, what: name, required: false });
  }

  for (const file of files) {
    const config = configIn(file);
    if (config !== null) {
      for (const { path: keys, value } of walkSettings(config)) {
        if (typeof value === 'string' && DATA.secretFileKeys.includes(keys.at(-1) ?? '')) {
          leftOut.set(
            `${keys.join('.')} "${value}" (${file.path})`,
            'keys and certificates are never saved; have that file on the other PC too',
          );
        }
      }
      const beside = target.kind === 'global' ? root : path.join(root, '.codex');
      for (const { setting, extensions } of DATA.fileSettings) {
        for (const entry of valuesAt(config, setting)) {
          const what = `${setting} "${entry}" (${file.path})`;
          const nativePath = nativeOf(path, entry, beside, context.homedir);
          const place = placeOf(target, nativePath, context, PLACE_RULES);
          if ('reason' in place) leftOut.set(what, place.reason);
          else if (!extensions.includes(extensionOf(place.bundlePath))) {
            leftOut.set(what, `agentnomad takes only ${extensions.join(' and ')} files from there`);
          } else if (!isSetupPath(target.kind, place.bundlePath)) {
            found.set(place.bundlePath, {
              nativePath,
              bundlePath: place.bundlePath,
              what,
              required: true,
            });
          }
        }
      }
    }

    // A script beside the settings; everything in a project is there on the other PC too.
    if (target.kind === 'global') {
      for (const { words, cwd } of programsOf(file)) {
        const from = cwd === undefined ? null : placed(cwd, context);
        for (const word of words) {
          const named = placed(word, context);
          const nativePath = path.normalize(
            from === null || path.isAbsolute(named) ? named : path.join(from, named),
          );
          if (!path.isAbsolute(nativePath)) continue;
          const bundlePath = bundlePathInside(path, context.baseDir, nativePath);
          if (bundlePath === null || extensionOf(bundlePath) === '') continue;
          // Written in other letters it is the same file where names fold.
          const folded = foldsNames(context.platform) ? bundlePath.toLowerCase() : bundlePath;
          if (isRefused('global', bundlePath) || isSetupPath('global', folded)) continue;
          found.set(bundlePath, {
            nativePath,
            bundlePath,
            what: `script ${bundlePath}`,
            required: false,
          });
        }
      }
    }

    const list = file.path.startsWith(HOME_PREFIX)
      ? file.path.slice(HOME_PREFIX.length)
      : file.path;
    if (PLUGIN_LISTS.includes(list)) {
      // Its paths start at the folder that holds `.agents/`.
      const top = target.kind === 'global' ? context.homedir : target.projectDir;
      for (const { name, folder } of pluginFoldersIn(file)) {
        const what = `plugin folder ${name}`;
        const nativePath = path.join(top, folder);
        const inOwn = bundlePathInside(path, context.baseDir, nativePath);
        const place =
          target.kind === 'global' && inOwn !== null && /^plugins\/[^/.][^/]*$/.test(inOwn)
            ? isRefused('global', inOwn)
              ? { reason: 'it is in a folder agentnomad never syncs' }
              : { bundlePath: inOwn }
            : placeOf(target, nativePath, context, PLACE_RULES);
        if ('reason' in place) leftOut.set(what, place.reason);
        else if (!isSetupPath(target.kind, `${place.bundlePath}/x`)) {
          folders.set(place.bundlePath, { nativePath, bundlePath: place.bundlePath, what });
        }
      }
    }
  }
  return {
    files: [...found.values()],
    folders: [...folders.values()],
    leftOut: [...leftOut].map(([what, reason]) => ({ what, reason })),
    notTaken,
  };
}

/** Whether the settings name this bundle path: a file, or one in a folder they name. */
export const isNamed =
  ({ files, folders }: PointedTo) =>
  (path: string): boolean =>
    files.some(({ bundlePath }) => bundlePath === path) ||
    folders.some(({ bundlePath }) => path.startsWith(`${bundlePath}/`));
