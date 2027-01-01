import { settingsObject } from '../../system/json.ts';
import { jsonFile } from '../shared/file-gathering.ts';
import { sourceOsOf, windowsNameProblem } from '@agentnomad/core';

import { freeSuffix } from '../../system/files.ts';
import { printableLine } from '../../ui/printable.ts';
import type {
  CollectedFile,
  ConflictResolver,
  ConflictToAsk,
  RestoreContext,
  RestoreReport,
  Restorer,
  ScopeTarget,
} from '../adapter.ts';
import { createFileWriter, sameForRestore, type MutableReport } from '../shared/file-writer.ts';
import { readingsOf } from '../shared/moved-folder.ts';
import { findAutoMemory, findSharedAutoMemory } from './auto-memory.ts';
import {
  claudeJsonFileOf,
  claudeJsonQuestion,
  createClaudeJsonMerge,
  isClaudeJsonPath,
} from './claude-json-merge.ts';
import {
  GLOBAL_MEMORY_FILES,
  globalImportPlace,
  importsOf,
  PROJECT_MEMORY_FILES,
  projectImportPlace,
  type ImportPlace,
  type MemoryFileNames,
} from './claude-md-imports.ts';
import { reviewRunnable } from './command-review.ts';
import { GLOBAL_SETTINGS_FILES, JOINED_LISTS, WHOLE_SETTINGS } from './global-paths.ts';
import { PLUGIN_SOURCE_SETTINGS } from './reviewed-settings.ts';
import { hooksJsonIn } from './runnable-markdown.ts';
import { hookScripts, projectHookScripts } from './hook-scripts.ts';
import { PROJECT_SETTINGS_FILES, SHARED_AUTO_MEMORY } from './project-paths.ts';
import {
  globalDestination,
  isPullMetadata,
  projectDestination,
  type RestoreDestination,
} from './restore-rules.ts';
import { isRedirectVariable } from './reviewed-settings.ts';
import type { ClaudeRunningCheck } from './running-claude.ts';
import { pathWords } from '../shared/command-words.ts';
import { settingsCommands } from './settings-commands.ts';

/** What pull's plan step decided for this restore (T61). */
interface ClaudeRestoreContext extends RestoreContext {
  /**
   * Leave `~/.claude.json` as it is, with the "was running" warning: Claude Code was open
   * when the plan asked, and the user chose to skip it.
   */
  readonly leaveClaudeJson?: boolean;
}

/** The Claude Code restorer, and what its plan step needs to know about `~/.claude.json`. */
export interface ClaudeCodeRestorer extends Restorer {
  restore(
    target: ScopeTarget,
    files: readonly CollectedFile[],
    onConflict: ConflictResolver,
    context?: ClaudeRestoreContext,
  ): Promise<RestoreReport>;
  /**
   * What restoring `files` would do to `~/.claude.json` here as it is now: nothing, create
   * it, or merge into it (only after the answer to its conflict question). A project's part
   * goes into the entry of `target`'s folder (T109).
   */
  claudeJsonChange(
    files: readonly CollectedFile[],
    target?: ScopeTarget,
  ): Promise<'none' | 'new' | 'merge'>;
  /**
   * Writes `files` (paths from `dir`) into the folder `dir` as `restore` writes a setup's
   * files: the same conflict answers, backups, line endings and permissions (T98: a local
   * marketplace). Never writes into a `.git` folder.
   */
  restoreFolder(
    dir: string,
    files: readonly CollectedFile[],
    onConflict: ConflictResolver,
  ): Promise<RestoreReport>;
}

export interface RestorerOptions {
  /** Claude Code's base folder on this PC (`~/.claude` or `CLAUDE_CONFIG_DIR`). */
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether `CLAUDE_CONFIG_DIR` is set: `.claude.json` then lives in the base folder. */
  readonly customConfigDir: boolean;
  /** Checked right before `~/.claude.json` is written: never while Claude Code runs. */
  readonly isClaudeRunning: ClaudeRunningCheck;
  /** Clock for backup names; injectable for tests. */
  readonly now?: () => Date;
}

/** Where auto memory goes, each looked up once and only when an entry needs it. */
interface MemoryFolders {
  /** The pulled project's own folder. */
  readonly project: () => Promise<string | null>;
  /** The folder `autoMemoryDirectory` in user settings names for every project (T110). */
  readonly shared: () => Promise<string | null>;
}

/** Commands that only run on one side: their program, or a script they run. */
const ONLY_ON = {
  windows: { programs: /^(powershell|pwsh|cmd)(\.exe)?$/i, scripts: /\.(ps1|psm1|bat|cmd)$/i },
  posix: { programs: /^(bash|sh|zsh|fish)$/i, scripts: /\.(sh|bash|zsh|fish)$/i },
};
/** `NAME=value` words a shell command may start with, before its program. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Hook and status line commands that will likely not run on `platform` (from another OS), as
 * written. Only the program and the scripts a command runs count (review 6 UX-02): a shell
 * name in an argument's text (`echo "use bash here"`) is not one.
 */
export function hooksForOtherOs(settingsJson: string, platform: NodeJS.Platform): string[] {
  const foreign = platform === 'win32' ? ONLY_ON.posix : ONLY_ON.windows;
  return settingsCommands(settingsJson)
    .filter(({ words }) => {
      const program = words.find((word) => !ASSIGNMENT.test(word)) ?? '';
      return (
        foreign.programs.test(program.split(/[\\/]/).pop() ?? '') ||
        pathWords(words).some((word) => foreign.scripts.test(word))
      );
    })
    .map(({ text }) => text);
}

/**
 * Writes a pulled Claude Code setup to this PC (T27). Only paths a collector could have
 * produced are written; existing files that differ are resolved with the user's choice
 * (T11 strategies); `~/.claude.json` is only ever merged, and never while Claude Code runs.
 * It never asks: every answer comes from pull's plan step (T61).
 */
export function createClaudeCodeRestorer(options: RestorerOptions): ClaudeCodeRestorer {
  const os = sourceOsOf(options.platform);
  const writer = createFileWriter({
    ...options,
    whole: WHOLE_SETTINGS,
    joined: JOINED_LISTS,
    mergesAsSaved: true,
  });
  const { resolver, readExisting, writeAtomically, writeEntry, writeEach, refuse } = writer;

  const claudeJson = createClaudeJsonMerge({
    claudeJsonFile: claudeJsonFileOf(options),
    platform: options.platform,
    isClaudeRunning: options.isClaudeRunning,
    readExisting,
    writeAtomically,
    freeSuffix,
    ...(options.now && { now: options.now }),
  });

  /**
   * A settings file with the name this PC uses for where plugins come from: with both names in one
   * file, Claude Code reads only the first (settings reference, "Marketplace key aliases").
   */
  async function inLocalWords(file: CollectedFile, nativePath: string): Promise<CollectedFile> {
    const isSettings = [...GLOBAL_SETTINGS_FILES, ...PROJECT_SETTINGS_FILES].includes(file.path);
    const existing = isSettings ? await readExisting(nativePath) : null;
    const here = existing instanceof Uint8Array ? settingsObject(existing) : null;
    const saved = here === null ? null : settingsObject(file.content);
    const mine = PLUGIN_SOURCE_SETTINGS.find((key) => here?.[key] !== undefined);
    const theirs = PLUGIN_SOURCE_SETTINGS.find((key) => saved?.[key] !== undefined);
    if (saved === null || mine === undefined || theirs === undefined || mine === theirs)
      return file;
    const entries = Object.entries(saved).filter(([key]) => key !== mine);
    const renamed = entries.map(([key, value]) => [key === theirs ? mine : key, value] as const);
    return { ...file, content: jsonFile(file.path, Object.fromEntries(renamed)).content };
  }

  /** The OS path of a destination, or `null` when it has no place on this PC. */
  async function nativePathOf(
    target: ScopeTarget,
    destination: RestoreDestination,
    memory: MemoryFolders,
  ): Promise<string | null> {
    switch (destination.kind) {
      case 'target':
        return resolver.toNativePath(
          target.kind === 'global' ? options.baseDir : target.projectDir,
          destination.path,
        );
      case 'home':
        return resolver.toNativePath(options.homedir, destination.path);
      case 'auto-memory': {
        const dir = await memory.project();
        return dir === null ? null : resolver.toNativePath(dir, destination.path);
      }
      case 'global-auto-memory': {
        if (destination.folder !== SHARED_AUTO_MEMORY) {
          const note = `projects/${destination.folder}/memory/${destination.path}`;
          return resolver.toNativePath(options.baseDir, note);
        }
        const dir = await memory.shared();
        return dir === null ? null : resolver.toNativePath(dir, destination.path);
      }
      default:
        return null;
    }
  }

  /**
   * The bundle paths of the files the bundle's own memory files import (T111), found in the
   * bundle as push placed them for this PC: pull writes those and no other file there.
   */
  async function importedIn(
    incoming: readonly CollectedFile[],
    folder: string,
    names: MemoryFileNames,
    place: (nativePath: string) => ImportPlace,
  ): Promise<string[]> {
    const byPath = new Map(incoming.map((entry) => [entry.path, entry]));
    const { files } = await importsOf(
      folder,
      names,
      incoming,
      {
        place,
        isFile: () => Promise.resolve(false),
        read(_nativePath, bundlePath) {
          const entry = byPath.get(bundlePath);
          return Promise.resolve(entry ? new TextDecoder().decode(entry.content) : null);
        },
      },
      options,
    );
    return files.map((file) => file.bundlePath);
  }

  /**
   * Where each entry of `incoming` belongs, given the scripts its own hooks run and the files
   * its memory files import.
   */
  async function destinations(target: ScopeTarget, incoming: readonly CollectedFile[]) {
    const scriptsIn = (settingsFiles: readonly string[], scriptsOf: (json: string) => string[]) =>
      new Set(
        incoming
          .flatMap((entry) =>
            settingsFiles.includes(entry.path)
              ? [new TextDecoder().decode(entry.content)]
              : (hooksJsonIn(entry) ?? []),
          )
          .flatMap(scriptsOf),
      );
    const readings = readingsOf(options, '.claude');
    const globalScripts = scriptsIn(GLOBAL_SETTINGS_FILES, (json) =>
      readings.flatMap((each) => hookScripts(json, each).map((script) => script.bundlePath)),
    );
    for (const each of target.kind === 'global' ? readings : []) {
      const imported = await importedIn(incoming, each.baseDir, GLOBAL_MEMORY_FILES, (file) =>
        globalImportPlace(file, each),
      );
      for (const bundlePath of imported) globalScripts.add(bundlePath);
    }
    const projectScripts =
      target.kind === 'project'
        ? scriptsIn(PROJECT_SETTINGS_FILES, (json) =>
            projectHookScripts(json, {
              projectDir: target.projectDir,
              platform: options.platform,
            }).map((script) => script.bundlePath),
          )
        : new Set<string>();
    if (target.kind === 'project') {
      const { projectDir } = target;
      const imported = await importedIn(incoming, projectDir, PROJECT_MEMORY_FILES, (file) =>
        projectImportPlace(file, { projectDir, platform: options.platform }),
      );
      for (const bundlePath of imported) projectScripts.add(bundlePath);
    }
    return (bundlePath: string): RestoreDestination => {
      const windowsProblem = options.platform === 'win32' ? windowsNameProblem(bundlePath) : null;
      if (windowsProblem !== null) return { kind: 'refused', reason: windowsProblem };
      return target.kind === 'global'
        ? globalDestination(bundlePath, globalScripts)
        : projectDestination(bundlePath, projectScripts);
    };
  }

  /** The project's auto memory folder, looked up once and only when an entry needs it. */
  function autoMemoryFolder(target: ScopeTarget, report: MutableReport) {
    let memory: Promise<string | null> | undefined;
    return () =>
      (memory ??= (async () => {
        if (target.kind !== 'project') return null;
        const location = await findAutoMemory({ ...options, projectDir: target.projectDir });
        if (location.kind === 'folder') return location.dir;
        report.warnings.push(
          location.kind === 'shared'
            ? 'Auto memory was not restored: autoMemoryDirectory in your user settings is shared by every project.'
            : location.kind === 'refused'
              ? `Auto memory was not restored to ${printableLine(location.dir)}, the folder autoMemoryDirectory names: ${location.reason}.`
              : 'Auto memory was not restored: this project path is too long to find its memory folder.',
        );
        return null;
      })());
  }

  /**
   * The shared auto memory folder for a global bundle's `_shared` notes (T110), looked up once
   * and only when an entry needs it: from user settings here, else from the pulled ones.
   */
  function sharedMemoryFolder(incoming: readonly CollectedFile[], report: MutableReport) {
    let memory: Promise<string | null> | undefined;
    return () =>
      (memory ??= (async () => {
        const settings = incoming.find((entry) => entry.path === 'settings.json');
        const location = await findSharedAutoMemory(
          options,
          settings === undefined ? null : new TextDecoder().decode(settings.content),
        );
        if (location.kind === 'folder') return location.dir;
        report.warnings.push(
          location.kind === 'none'
            ? 'Shared auto memory was not restored: autoMemoryDirectory is not set in your user settings.'
            : `Shared auto memory was not restored to ${printableLine(location.dir)}, the folder autoMemoryDirectory names: ${location.reason}.`,
        );
        return null;
      })());
  }

  /** Warnings for hooks and the status line that came from another OS. */
  function otherOsWarnings(
    target: ScopeTarget,
    incoming: readonly CollectedFile[],
    sourceOs: RestoreContext['sourceOs'],
  ): string[] {
    if (sourceOs === undefined || sourceOs === os) return [];
    const settingsPaths = target.kind === 'global' ? GLOBAL_SETTINGS_FILES : PROJECT_SETTINGS_FILES;
    return incoming
      .filter((entry) => settingsPaths.includes(entry.path))
      .flatMap((file) => hooksForOtherOs(new TextDecoder().decode(file.content), options.platform))
      .map(
        (command) =>
          `This hook or status line came from ${sourceOs} and will likely not run here: ${printableLine(command)}`,
      );
  }

  return {
    reviewRunnable,
    merged: writer.merged,
    isRedirectVariable,

    /**
     * Each file here that differs, in the order `restore` meets them. `~/.claude.json` is
     * listed whenever the setup has it: its other keys are not collected, so whether it
     * would change is only known while writing.
     */
    conflicts(incoming, current): ConflictToAsk[] {
      const found: ConflictToAsk[] = [];
      // One lookup table, not a search per file: a setup may hold thousands (PERF-01).
      const byPath = new Map(current.map((entry) => [entry.path, entry]));
      for (const file of [...incoming].sort((a, b) => (a.path < b.path ? -1 : 1))) {
        // Read by pull, never written as it is (`plugins.json`, a saved marketplace): nothing
        // to ask about, even when this PC would save another one.
        if (isPullMetadata(file.path)) continue;
        const here = byPath.get(file.path);
        const claudeJson = isClaudeJsonPath(file.path);
        if (here === undefined && !claudeJson) continue;
        if (
          here !== undefined &&
          sameForRestore(options.platform, file.path, here.content, file.content)
        )
          continue;
        found.push({
          path: file.path,
          question: claudeJson ? claudeJsonQuestion(file) : { overwriteAllowed: true },
        });
      }
      return found;
    },

    async claudeJsonChange(incoming, target) {
      const file = incoming.find((entry) => isClaudeJsonPath(entry.path));
      return file === undefined ? 'none' : claudeJson.change(file, target);
    },

    async restore(target, incoming, onConflict, context: ClaudeRestoreContext = {}) {
      const report: MutableReport = { written: [], skipped: [], backups: [], warnings: [] };
      const destinationOf = await destinations(target, incoming);
      const memory: MemoryFolders = {
        project: autoMemoryFolder(target, report),
        shared: sharedMemoryFolder(incoming, report),
      };

      /** Writes one entry; a problem with it is thrown and reported by `writeEach`. */
      async function restoreEntry(file: CollectedFile, ask: ConflictResolver): Promise<void> {
        const destination = destinationOf(file.path);
        if (destination.kind === 'refused') {
          refuse(file, destination.reason, report);
          return;
        }
        if (destination.kind === 'metadata') return;
        if (destination.kind === 'claude-json') {
          await claudeJson.merge(file, ask, report, context.leaveClaudeJson === true, target);
          return;
        }

        const nativePath = await nativePathOf(target, destination, memory);
        if (nativePath === null) {
          report.skipped.push(file.path);
          return;
        }
        const note =
          destination.kind === 'auto-memory' || destination.kind === 'global-auto-memory';
        await writeEntry(await inLocalWords(file, nativePath), nativePath, ask, report, note);
      }

      await writeEach(incoming, onConflict, report, restoreEntry);
      report.warnings.push(...otherOsWarnings(target, incoming, context.sourceOs));
      return report;
    },

    restoreFolder: (dir, files, onConflict) => writer.restoreFolder(dir, files, onConflict),
  };
}
