import { readdir, readFile, stat } from 'node:fs/promises';

import { BundlePathSchema, sameBytes } from '@agentnomad/contracts';
import {
  BACKUP_MARKER,
  createMergeStrategies,
  createPathResolver,
  INCOMING_MARKER,
  selectMergeStrategy,
  sourceOsOf,
  windowsNameProblem,
  type MergeChoices,
  type PlannedWrite,
  type WholeSetting,
} from '@agentnomad/core';

import { freeSuffix, writeFileAtomically } from '../../system/files.ts';
import { lineEndingsFor } from '../../system/line-endings.ts';
import { printableLine } from '../../ui/printable.ts';
import {
  RESERVED_DIR,
  type CollectedFile,
  type ConflictResolver,
  type RestoreReport,
} from '../adapter.ts';
import { HOME_PREFIX, foldedName, foldsNames, startsWithShebang } from './bundle-paths.ts';
import { pathsOf } from './detector-system.ts';

/*
 * Writing pulled files for any agent: the user's merge, overwrite or skip, backups, line endings,
 * permissions, and one file at a time so a bad one never stops the rest. Where a file goes, and
 * whether it may be written at all, is each agent's own rule.
 */

/** What a restore has done so far; the merge adds to it. */
export interface MutableReport {
  written: string[];
  skipped: string[];
  backups: string[];
  beside?: { path: string; isNew: boolean }[];
  warnings: string[];
}

/**
 * Whether the file on disk already is the pulled one: equal as saved, or after the line-ending
 * fix above. A script kept with the other line endings (a CRLF `.py` from Git's autocrlf, an
 * LF `.cmd`) is then left alone instead of conflicting on every pull (T53).
 */
export function sameForRestore(
  platform: NodeJS.Platform,
  path: string,
  existing: Uint8Array,
  incoming: Uint8Array,
): boolean {
  return (
    sameBytes(existing, incoming) || sameBytes(existing, lineEndingsFor(platform, path, incoming))
  );
}

export interface FileWriterOptions {
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
  /** Clock for backup names; injectable for tests. */
  readonly now?: () => Date;
  /** Settings a merge does not mix (`mcp_servers.*`), as each agent's own data says. */
  readonly whole?: readonly WholeSetting[];
  /** Lists a merge puts together (`permissions.deny`). */
  readonly joined?: readonly string[];
  /**
   * A merge reads the file here as a saved copy says it (`Read(~/x)` for `Read(//c/Users/me/x)`), so a
   * rule written in two ways is one. Not for a file whose keys are paths of this PC.
   */
  readonly mergesAsSaved?: boolean;
}

/** Writes pulled files to this PC; every answer comes from pull's plan step (T61). */
export function createFileWriter(options: FileWriterOptions) {
  const path = pathsOf(options.platform);
  const resolver = createPathResolver({
    os: sourceOsOf(options.platform),
    homeDir: options.homedir,
  });
  const strategies = createMergeStrategies({
    ...(options.now && { now: options.now }),
    ...(options.whole && { whole: options.whole }),
    ...(options.joined && { joined: options.joined }),
  });
  /** Settings files are merged by key; which kinds there are is core's (SOLID-07). */
  const mergeChoices: MergeChoices = {
    merges: [strategies.jsonMerge, strategies.tomlMerge],
    fallback: strategies.textSideBySide,
    overwrite: strategies.overwrite,
  };
  // Windows and macOS ignore case and Unicode form: two names may be one file there (T43).
  const foldsHere = foldsNames(options.platform);
  const sameFileKey = (name: string) => (foldsHere ? foldedName(name) : name);
  /**
   * Auto memory files written in this run, by OS path (T110). A global and a project setup
   * pulled together can hold the same note; pull writes the global setup first, and the
   * project's copy then replaces what it wrote without another question: the project wins.
   */
  const memoryWritten = new Map<string, Uint8Array>();

  /** The file at `nativePath` with its permissions, `'folder'` for anything else, or `null`. */
  async function readExistingFile(
    nativePath: string,
  ): Promise<{ readonly content: Uint8Array; readonly mode: number } | 'folder' | null> {
    // One stat decides and gives the permissions (T95).
    const info = await stat(nativePath).catch(() => null);
    if (info === null) return null;
    if (!info.isFile()) return 'folder';
    return { content: new Uint8Array(await readFile(nativePath)), mode: info.mode & 0o777 };
  }

  async function readExisting(nativePath: string): Promise<Uint8Array | 'folder' | null> {
    const existing = await readExistingFile(nativePath);
    return existing === null || existing === 'folder' ? existing : existing.content;
  }

  /**
   * Writes to a temporary file and swaps it in, so a crash never leaves half a file. A linked
   * file is written where it really is, so the link stays (T53).
   */
  async function writeAtomically(nativePath: string, content: Uint8Array, mode: number | null) {
    await writeFileAtomically(nativePath, content, {
      followLink: true,
      platform: options.platform,
      ...(mode !== null && { mode }),
    });
  }

  /** Permissions: a replaced file keeps its own; new scripts may run on macOS and Linux. */
  function modeFor(file: CollectedFile, content: Uint8Array, existingMode: number | null) {
    if (options.platform === 'win32') return null;
    const runnable = file.executable || startsWithShebang(content);
    if (existingMode !== null) return runnable ? existingMode | 0o111 : existingMode;
    return runnable ? 0o755 : null;
  }

  /**
   * What to write for `file`, given what is there: the file itself when nothing is, nothing
   * when the same file is, else the user's answer to its conflict (`null`: skipped).
   */
  async function writesFor(
    file: CollectedFile,
    content: Uint8Array,
    existing: Uint8Array | null,
    ask: ConflictResolver,
  ): Promise<readonly PlannedWrite[] | null> {
    if (existing === null) return [{ path: file.path, content }];
    if (sameForRestore(options.platform, file.path, existing, file.content)) return [];
    const choice = await ask(file.path, { overwriteAllowed: true });
    if (choice === 'skip') return null;
    const strategy = selectMergeStrategy(mergeChoices, choice, file.path);
    if (options.mergesAsSaved !== true || !mergeChoices.merges.includes(strategy)) {
      return strategy.resolve({ path: file.path, existing, incoming: content });
    }
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(existing);
    const asSaved = new TextEncoder().encode(
      resolver.fromPortableText(resolver.toPortableText(text)),
    );
    const writes = strategy.resolve({ path: file.path, existing: asSaved, incoming: content });
    // What is here already in just these words is not written again.
    if (writes.some((write) => write.path === file.path && sameBytes(write.content, existing))) {
      return [];
    }
    return writes.map((write) =>
      write.path.includes(BACKUP_MARKER) ? { ...write, content: existing } : write,
    );
  }

  /** `files` as they are once those with settings are merged with the same ones in `current`. */
  function merged(
    files: readonly CollectedFile[],
    current: readonly CollectedFile[],
  ): CollectedFile[] {
    const here = new Map(current.map((file) => [file.path, file]));
    return files.map((file) => {
      const existing = here.get(file.path)?.content;
      const strategy = selectMergeStrategy(mergeChoices, 'merge', file.path);
      const isOwnFormat =
        file.path.startsWith(`${RESERVED_DIR}/`) && !file.path.startsWith(HOME_PREFIX);
      if (existing === undefined || isOwnFormat || !mergeChoices.merges.includes(strategy)) {
        return file;
      }
      const writes = strategy.resolve({ path: file.path, existing, incoming: file.content });
      if (writes.length === 0) return { ...file, content: existing };
      // One that cannot be merged is put beside the one here.
      const result = writes.find((write) => write.path === file.path);
      return result === undefined ? file : { ...file, content: result.content };
    });
  }

  /** Whether a file whose path starts with `start` has this content. */
  async function hasCopy(start: string, content: Uint8Array): Promise<boolean> {
    const names = await readdir(path.dirname(start)).catch(() => []);
    for (const name of names.filter((each) => each.startsWith(path.basename(start)))) {
      const existing = await readExisting(path.join(path.dirname(start), name));
      if (existing instanceof Uint8Array && sameBytes(existing, content)) return true;
    }
    return false;
  }

  /** Writes the planned files next to `nativePath` and records each in the report. */
  async function writeAll(
    file: CollectedFile,
    nativePath: string,
    writes: readonly PlannedWrite[],
    existingMode: number | null,
    report: MutableReport,
  ): Promise<void> {
    for (const write of writes) {
      if (write.path.startsWith(file.path + INCOMING_MARKER)) {
        // An earlier pull may have put the same copy there.
        const isNew = !(await hasCopy(nativePath + INCOMING_MARKER, write.content));
        (report.beside ??= []).push({ path: file.path, isNew });
        if (!isNew) continue;
      }
      // Backups and side-by-side copies sit next to the file, with a marker suffix; a
      // name already taken (two pulls in one second) gets a number, never replaced (T45).
      const replacing = write.path === file.path;
      const suffix = replacing
        ? ''
        : await freeSuffix(nativePath + write.path.slice(file.path.length));
      const writePath = nativePath + write.path.slice(file.path.length) + suffix;
      await writeAtomically(
        writePath,
        write.content,
        replacing ? modeFor(file, write.content, existingMode) : existingMode,
      );
      if (write.path.includes(BACKUP_MARKER)) report.backups.push(write.path + suffix);
      else report.written.push(write.path + suffix);
    }
  }

  /** Says that `file` is refused, and why. */
  function refuse(file: CollectedFile, reason: string, report: MutableReport): void {
    report.skipped.push(file.path);
    report.warnings.push(`Refused "${printableLine(file.path)}": ${printableLine(reason)}.`);
  }

  /** Why a file of a folder (paths from it) must not be written there, or `null`. */
  function folderEntryProblem(path: string): string | null {
    if (!BundlePathSchema.safeParse(path).success) return 'not a safe path';
    if (path.split('/').some((part) => part.toLowerCase() === '.git')) {
      return 'git keeps its own files';
    }
    return options.platform === 'win32' ? windowsNameProblem(path) : null;
  }

  /**
   * Writes `file` to `nativePath` with the user's answer if one is there and differs. An auto
   * memory note (`memory`) replaces one this run wrote there before without asking (T110).
   */
  async function writeEntry(
    file: CollectedFile,
    nativePath: string,
    ask: ConflictResolver,
    report: MutableReport,
    memory = false,
  ): Promise<void> {
    const existing = await readExistingFile(nativePath);
    if (existing === 'folder') {
      report.skipped.push(file.path);
      report.warnings.push(
        `Skipped "${printableLine(file.path)}": a folder with that name exists.`,
      );
      return;
    }
    const content = lineEndingsFor(options.platform, file.path, file.content);
    const key = memory ? sameFileKey(path.resolve(nativePath)) : null;
    const earlier = key === null ? undefined : memoryWritten.get(key);
    const ours = earlier !== undefined && existing !== null && sameBytes(existing.content, earlier);
    const writes = ours
      ? [{ path: file.path, content }]
      : await writesFor(file, content, existing?.content ?? null, ask);
    if (writes === null) {
      report.skipped.push(file.path);
      return;
    }
    await writeAll(file, nativePath, writes, existing?.mode ?? null, report);
    if (key !== null && writes.some((write) => write.path === file.path)) {
      memoryWritten.set(key, content);
    }
  }

  /**
   * Writes each of `incoming` with `writeOne`, in path order. A question the user cancelled
   * (Ctrl+C) or that cannot be asked without a terminal stops the whole restore; only a
   * problem with the entry itself is skipped (T53).
   */
  async function writeEach(
    incoming: readonly CollectedFile[],
    onConflict: ConflictResolver,
    report: MutableReport,
    writeOne: (file: CollectedFile, ask: ConflictResolver) => Promise<void>,
  ): Promise<void> {
    let stopped: { readonly error: unknown } | undefined;
    const ask: ConflictResolver = async (...args) => {
      try {
        return await onConflict(...args);
      } catch (error) {
        stopped = { error };
        throw error;
      }
    };
    // Two entries a Linux PC keeps apart (`Notes.md`, `notes.md`) would land on one file
    // where names fold: only the first is written (T43).
    const seen = new Map<string, string>();
    for (const file of [...incoming].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      if (foldsHere) {
        const folded = sameFileKey(file.path);
        const first = seen.get(folded);
        if (first !== undefined) {
          report.skipped.push(file.path);
          report.warnings.push(
            `Skipped "${printableLine(file.path)}": on this PC it is the same file as "${printableLine(first)}".`,
          );
          continue;
        }
        seen.set(folded, file.path);
      }
      // One bad entry is skipped with a warning; it never stops the rest of the restore.
      try {
        await writeOne(file, ask);
      } catch (error) {
        if (stopped !== undefined) throw stopped.error;
        report.skipped.push(file.path);
        report.warnings.push(
          // A file error quotes the path as it is: its message is kept on one line too.
          `Skipped "${printableLine(file.path)}": ${printableLine(error instanceof Error ? error.message : String(error))}.`,
        );
      }
    }
  }

  return {
    merged,
    /** Bundle paths as this PC's paths. */
    resolver,
    /** Now, for backup names. */
    now: options.now,
    readExisting,
    writeAtomically,
    writeEntry,
    writeEach,
    refuse,
    /**
     * Writes `files` (paths from `dir`) into the folder `dir` as a setup's files are written: the
     * same conflict answers, backups, line endings and permissions (T98: a local marketplace).
     * Never writes into a `.git` folder.
     */
    async restoreFolder(
      dir: string,
      files: readonly CollectedFile[],
      onConflict: ConflictResolver,
    ): Promise<RestoreReport> {
      const report: MutableReport = { written: [], skipped: [], backups: [], warnings: [] };
      await writeEach(files, onConflict, report, async (file, ask) => {
        const problem = folderEntryProblem(file.path);
        if (problem !== null) refuse(file, problem, report);
        else await writeEntry(file, resolver.toNativePath(dir, file.path), ask, report);
      });
      return report;
    },
  };
}
