import { readdir } from 'node:fs/promises';

import { exists } from '../../system/files.ts';
import type { CollectedFile, CollectOptions, Collector, ScopeTarget } from '../adapter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { createFileGatherer, uniqueByPath, type FileGatherer } from '../shared/file-gathering.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { nameHomePrograms } from '../shared/home-programs.ts';
import { namedFolderFiles, type PlaceContext } from '../shared/named-places.ts';
import type { ProgramCli } from '../shared/program-cli.ts';
import { isNamed, pointedToBy, skillFilesOf } from './named-files.ts';
import { configIn, programsIn } from './opencode-config.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';
import { isDocument, isRefused, SKIPPED_NAMES } from './restore-rules.ts';

export interface CollectorOptions extends PlaceContext {
  /** Finds `git` (`findGit`), so an ignored file of a named folder never comes along. */
  readonly git: () => Promise<ProgramCli | null>;
}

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
    const git = pointed.folders.length === 0 ? null : await context.git();
    for (const folder of pointed.folders) {
      more.push(
        ...(await namedFolderFiles(folder, {
          ...context,
          target,
          git,
          skippedNames: SKIPPED_NAMES,
          ...(folder.kind === 'skills' && { pick: skillFilesOf }),
          onSkipped,
        })),
      );
    }
    // By pull's own rule, so nothing is saved that pull would refuse.
    const allowed = isNamed(
      pointed,
      more.map((file) => file.path),
    );
    return more.filter((file) => allowed(file.path) && !isRefused(target.kind, file.path));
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
      if (target.kind === 'project') {
        // What OpenCode reads of a Claude Code setup (its instructions and skills pages).
        const at = (...parts: string[]) => exists(path.join(target.projectDir, ...parts));
        const reason = 'OpenCode reads it too; it is saved with your Claude Code setup';
        if (!all.some((file) => file.path === 'AGENTS.md') && (await at('CLAUDE.md'))) {
          options.onSkipped?.('CLAUDE.md', reason);
        }
        if (await at('.claude', 'skills')) options.onSkipped?.('.claude/skills', reason);
      }
      if (options.onSkipped) {
        await nameHomePrograms(
          all.flatMap((file) => programsIn(configIn(file) ?? {})),
          {
            homedir: context.homedir,
            platform: context.platform,
            target: target.kind,
            folder: target.kind === 'global' ? context.baseDir : target.projectDir,
            saved: new Set(all.map((file) => file.path)),
          },
          options.onSkipped,
        );
      }
      return all;
    },
  };
}
