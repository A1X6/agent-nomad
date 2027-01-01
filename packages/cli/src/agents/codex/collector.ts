import { readdir } from 'node:fs/promises';

import { exists } from '../../system/files.ts';
import type { CollectedFile, CollectOptions, Collector, ScopeTarget } from '../adapter.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { createFileGatherer, uniqueByPath, type FileGatherer } from '../shared/file-gathering.ts';
import { nameHomePrograms } from '../shared/home-programs.ts';
import { namedFolderFiles, type LeftOut, type PlaceContext } from '../shared/named-places.ts';
import type { ProgramCli } from '../shared/program-cli.ts';
import {
  configIn,
  isGlobalConfig,
  localMarketplacesIn,
  programsOf,
  withoutLocal,
} from './codex-config.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';
import { isNamed, moreInstructionsHere, pointedToBy } from './named-files.ts';
import { isRefused, SKIPPED_NAMES } from './restore-rules.ts';

export interface CollectorOptions extends PlaceContext {
  /** Finds `git` (`findGit`), so an ignored file of a plugin folder never comes along. */
  readonly git: () => Promise<ProgramCli | null>;
}

/**
 * The Codex collector, for the global setup (Codex's folder and what agents share in the home
 * folder) and a project (its root files, `.codex/` and `.agents/`), with what their settings name.
 */
export function createCodexCollector(context: CollectorOptions): Collector {
  const path = pathsOf(context.platform);
  const [skills, plugins] = [DATA.sharedSkills, DATA.sharedPlugins];

  /** Where a setup's files are, and what they are called in the bundle. */
  async function placesOf(target: ScopeTarget, includeMemory: boolean) {
    const under = (folder: string, prefix: string) => (name: string) =>
      [path.join(folder, ...name.split('/')), `${prefix}${name}`] as const;
    if (target.kind === 'global') {
      const own = under(context.baseDir, '');
      const home = under(context.homedir, HOME_PREFIX);
      const entries = await readdir(context.baseDir).catch(() => []);
      return {
        files: [
          ...entries.filter(isGlobalConfig).map(own),
          ...DATA.global.files.map(own),
          ...DATA.pluginLists.map((name) => home(`${plugins}/${name}`)),
        ],
        // The shared skills last: one linked from Codex's own folder is saved there.
        folders: [
          ...DATA.global.folders.map(own),
          ...(includeMemory ? DATA.global.memoryFolders.map(own) : []),
          home(skills),
        ],
      };
    }
    const top = under(target.projectDir, '');
    const own = under(path.join(target.projectDir, '.codex'), '.codex/');
    return {
      files: [...DATA.project.rootFiles.map(top), ...DATA.project.files.map(own)],
      folders: [...DATA.project.folders.map(own), top(skills), top(plugins)],
    };
  }

  /** A settings file as it is saved; one Codex cannot read either is left out, and said. */
  function savedForm(file: CollectedFile, onSkipped: LeftOut): CollectedFile | null {
    if (!isGlobalConfig(file.path)) return file;
    const config = configIn(file);
    if (config === null) {
      onSkipped(file.path, 'it cannot be read as TOML; `codex doctor` says what is wrong in it');
      return null;
    }
    for (const name of localMarketplacesIn(config)) {
      onSkipped(
        `plugin source ${name}`,
        'it is a folder on this PC; add it on the other PC with `codex plugin marketplace add`',
      );
    }
    return withoutLocal(file);
  }

  /** What the settings among `found` point to. */
  async function named(
    target: ScopeTarget,
    found: readonly CollectedFile[],
    files: FileGatherer,
    onSkipped: LeftOut,
  ): Promise<CollectedFile[]> {
    const pointed = pointedToBy(target, found, {
      ...context,
      moreInstructions: target.kind === 'project' ? await moreInstructionsHere(context) : [],
    });
    for (const { what, reason } of pointed.leftOut) onSkipped(what, reason);
    for (const { nativePath, what, reason } of pointed.notTaken) {
      if (await exists(nativePath)) onSkipped(what, reason);
    }
    const more: CollectedFile[] = [];
    for (const { nativePath, bundlePath, what, required } of pointed.files) {
      const file = await files.readIfFile(nativePath, bundlePath);
      if (file) more.push(file);
      else if (required) onSkipped(what, 'there is no such file on this PC');
    }
    const git = pointed.folders.length === 0 ? null : await context.git();
    for (const folder of pointed.folders) {
      const options = { ...context, target, git, skippedNames: SKIPPED_NAMES, onSkipped };
      more.push(...(await namedFolderFiles(folder, options)));
    }
    // By pull's own rule, so nothing is saved that pull would refuse.
    const allowed = isNamed(pointed);
    return more.filter((file) => allowed(file.path) && !isRefused(target.kind, file.path));
  }

  return {
    async collect(target: ScopeTarget, options: CollectOptions) {
      const onSkipped: LeftOut = (what, reason) => options.onSkipped?.(what, reason);
      const files = createFileGatherer(context.platform, {
        skippedNames: SKIPPED_NAMES,
        homedir: context.homedir,
        // A cloned repository is not trusted: its links must stay inside the project.
        ...(target.kind === 'project' && { within: target.projectDir }),
        onSkipped,
      });
      const places = await placesOf(target, options.includeMemory);
      const read: CollectedFile[] = [];
      for (const [native, bundlePath] of places.files) {
        const file = await files.readIfFile(native, bundlePath);
        if (file) read.push(file);
      }
      const seen = new Set<string>();
      const leftOut = (each: string) => isRefused(target.kind, each);
      for (const [native, bundlePath] of places.folders) {
        read.push(...(await files.walk(native, bundlePath, leftOut, seen)));
      }
      const saved = read.flatMap((file) => savedForm(file, onSkipped) ?? []);
      const elsewhere = await named(target, saved, files, onSkipped);
      const all = uniqueByPath([...saved, ...elsewhere]);
      if (options.onSkipped) {
        const programs = all.flatMap((file) =>
          programsOf(file).map(({ path: keys, words, cwd }) => ({
            what: keys.slice(0, 2).join(' '),
            words,
            cwd,
          })),
        );
        const folder = target.kind === 'global' ? context.baseDir : target.projectDir;
        const held = new Set(all.map((file) => file.path));
        await nameHomePrograms(
          programs,
          { ...context, target: target.kind, folder, saved: held },
          onSkipped,
        );
      }
      return all;
    },
  };
}
