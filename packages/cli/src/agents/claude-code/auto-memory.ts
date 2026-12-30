import { readFile, readdir, stat } from 'node:fs/promises';

import type { CollectedFile } from '../adapter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { homePathProblem } from '../shared/bundle-paths.ts';
import {
  AUTO_MEMORY_BUNDLE_PREFIX,
  MAX_PROJECT_DIR_NAME,
  SHARED_AUTO_MEMORY,
} from './project-paths.ts';
import { parseSettings } from './settings-commands.ts';

export interface AutoMemoryInput {
  /** The project folder being pushed or pulled. */
  readonly projectDir: string;
  /** Claude Code's base folder (`~/.claude` or `CLAUDE_CONFIG_DIR`). */
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Where this project's auto memory lives, or why it has none of its own. */
export type AutoMemoryLocation =
  | { readonly kind: 'folder'; readonly dir: string }
  /** `autoMemoryDirectory` in user settings: one folder for every project, not this one's. */
  | { readonly kind: 'shared'; readonly dir: string }
  /** A name over 200 characters whose hashed folder does not exist here. */
  | { readonly kind: 'unknown' }
  /** A folder the project's settings chose that agentnomad will not read or write (T43). */
  | { readonly kind: 'refused'; readonly dir: string; readonly reason: string };

/**
 * `E:\Projects\agent-nomad` → `E--Projects-agent-nomad`: every character that is not a
 * letter or digit becomes `-` (Claude Code's rule, checked against real folders).
 */
export const projectDirName = (root: string) => root.replace(/[^A-Za-z0-9]/g, '-');

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The folder whose name auto memory is keyed by: the main repository root for a git
 * project (worktrees and subfolders share it), else the project folder itself.
 */
export async function repositoryRoot(
  projectDir: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const path = pathsOf(platform);
  for (let dir = path.resolve(projectDir); ;) {
    const dotGit = path.join(dir, '.git');
    const info = await stat(dotGit).catch(() => null);
    if (info?.isDirectory()) return dir;
    if (info?.isFile()) {
      // A worktree: `.git` is a file pointing at .git/worktrees/<name>; `commondir` leads
      // back to the main repository's .git folder.
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec((await readText(dotGit)) ?? '')?.[1];
      if (pointer === undefined) return dir;
      const gitDir = path.resolve(dir, pointer);
      const common = (await readText(path.join(gitDir, 'commondir')))?.trim();
      return common ? path.dirname(path.resolve(gitDir, common)) : dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(projectDir);
    dir = parent;
  }
}

/** The folder a project's entry in `projects/` is looked up for. */
export interface ProjectFolderInput extends Omit<AutoMemoryInput, 'projectDir' | 'homedir'> {
  /** The path the folder is named from. */
  readonly root: string;
}

/**
 * The folder in `<base>/projects/` that Claude Code keeps for the path `root`, whether it is
 * there yet or not; `null` for a name over 200 characters whose hashed folder is not here.
 */
export async function findProjectFolder(input: ProjectFolderInput): Promise<string | null> {
  const path = pathsOf(input.platform);
  const projects = path.join(input.baseDir, 'projects');
  const fixedName = input.env['CLAUDE_CODE_PROJECT_DIR_NAME']?.trim();
  if (fixedName && input.env['CLAUDE_CONFIG_DIR']?.trim()) return path.join(projects, fixedName);

  const name = projectDirName(input.root);
  const entries = await readdir(projects).catch(() => [] as string[]);
  const windows = input.platform === 'win32';
  const matches = (entry: string, expected: string) =>
    windows ? entry.toLowerCase() === expected.toLowerCase() : entry === expected;

  if (name.length <= MAX_PROJECT_DIR_NAME) {
    // Windows paths ignore case, so the folder may have been named from other casing.
    return path.join(projects, entries.find((entry) => matches(entry, name)) ?? name);
  }
  // Longer names are cut to 200 characters plus a hash; use the one folder that fits.
  const prefix = `${name.slice(0, MAX_PROJECT_DIR_NAME)}-`;
  const candidates = entries.filter((entry) =>
    windows ? entry.toLowerCase().startsWith(prefix.toLowerCase()) : entry.startsWith(prefix),
  );
  const [only] = candidates;
  return candidates.length === 1 && only !== undefined ? path.join(projects, only) : null;
}

/** What finding a memory folder needs to know about this PC, whatever the project. */
type MachineInput = Pick<AutoMemoryInput, 'baseDir' | 'homedir' | 'platform'>;

/** `autoMemoryDirectory` from settings text, with `~/` expanded; absolute paths only. */
function directoryIn(text: string, input: MachineInput): string | null {
  const path = pathsOf(input.platform);
  const value = parseSettings(text)?.['autoMemoryDirectory'];
  if (typeof value !== 'string' || value.trim() === '') return null;
  const expanded = value.replace(/^~(?=[\\/])/, () => input.homedir);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : null;
}

/** `autoMemoryDirectory` from a settings file, as `directoryIn` reads it. */
async function configuredDirectory(
  settingsFile: string,
  input: MachineInput,
): Promise<string | null> {
  const text = await readText(settingsFile);
  return text === null ? null : directoryIn(text, input);
}

/**
 * Why a memory folder chosen by a project's settings is not used, or `null` (T43). Claude
 * Code honours such a folder only once the folder is trusted; a pulled bundle brings its own
 * settings, so the folder must be in the home folder, not a folder for keys or one whose files
 * run by themselves, and not elsewhere in Claude Code's own folder.
 */
function chosenFolderProblem(dir: string, input: MachineInput): string | null {
  const path = pathsOf(input.platform);
  const inside = (folder: string) => {
    const relative = path.relative(folder, dir);
    return relative.startsWith('..') || path.isAbsolute(relative) ? null : relative;
  };
  const fromHome = inside(input.homedir);
  if (fromHome === null) return 'it is outside your home folder';
  if (fromHome === '') return 'it is your home folder itself';
  const problem = homePathProblem(fromHome.split(path.sep).join('/'));
  if (problem !== null) return `it is ${problem}`;
  const fromBase = inside(input.baseDir);
  const fromProjects = inside(path.join(input.baseDir, 'projects'));
  if (fromBase !== null && (fromProjects === null || fromProjects === '')) {
    return "it is inside Claude Code's own folder";
  }
  return null;
}

/**
 * Finds this project's auto memory folder the way Claude Code does (T26):
 * `autoMemoryDirectory` from the project's local or shared settings, then from user
 * settings (shared by every project), then `CLAUDE_CODE_PROJECT_DIR_NAME`, then
 * `<base>/projects/<repository root as a name>/memory`.
 */
export async function findAutoMemory(input: AutoMemoryInput): Promise<AutoMemoryLocation> {
  const path = pathsOf(input.platform);
  const claudeDir = path.join(input.projectDir, '.claude');
  // Named here on purpose, not taken from the settings lists (DUP-01): the order is Claude
  // Code's documented precedence (local, then shared, then the user file).
  for (const file of ['settings.local.json', 'settings.json']) {
    const dir = await configuredDirectory(path.join(claudeDir, file), input);
    if (dir === null) continue;
    const reason = chosenFolderProblem(dir, input);
    return reason === null ? { kind: 'folder', dir } : { kind: 'refused', dir, reason };
  }
  const shared = await configuredDirectory(path.join(input.baseDir, 'settings.json'), input);
  if (shared !== null) return { kind: 'shared', dir: shared };

  const root = await repositoryRoot(input.projectDir, input.platform);
  const folder = await findProjectFolder({ ...input, root });
  return folder === null
    ? { kind: 'unknown' }
    : { kind: 'folder', dir: path.join(folder, 'memory') };
}

/** The one folder `autoMemoryDirectory` in user settings names for every project (T110). */
export type SharedAutoMemory =
  | { readonly kind: 'none' }
  | { readonly kind: 'folder'; readonly dir: string }
  /** A folder agentnomad will not read or write, as for one project settings choose (T43). */
  | { readonly kind: 'refused'; readonly dir: string; readonly reason: string };

/**
 * The shared auto memory folder: `autoMemoryDirectory` in user settings here, else in
 * `incomingSettings` (the user settings a pull brings, written after the memory). Checked as
 * a folder project settings choose (T43): a pulled bundle must not pick where notes go.
 */
export async function findSharedAutoMemory(
  input: MachineInput,
  incomingSettings: string | null = null,
): Promise<SharedAutoMemory> {
  const path = pathsOf(input.platform);
  const dir =
    (await configuredDirectory(path.join(input.baseDir, 'settings.json'), input)) ??
    (incomingSettings === null ? null : directoryIn(incomingSettings, input));
  if (dir === null) return { kind: 'none' };
  const reason = chosenFolderProblem(dir, input);
  return reason === null ? { kind: 'folder', dir } : { kind: 'refused', dir, reason };
}

/** A memory folder a global push takes, and the bundle folder its notes go under. */
export interface MemoryFolder {
  readonly dir: string;
  readonly bundlePrefix: string;
}

/**
 * The auto memory folders of every project, for a global push (T110): the shared folder once,
 * as `<prefix>/_shared/`, when user settings name one; else each `<base>/projects/<name>/memory/`
 * as `<prefix>/<name>/`. `skipped`: what is left out, with why.
 */
export async function allAutoMemoryFolders(input: MachineInput): Promise<{
  readonly folders: readonly MemoryFolder[];
  readonly skipped: readonly { readonly bundlePrefix: string; readonly reason: string }[];
}> {
  const path = pathsOf(input.platform);
  const sharedPrefix = `${AUTO_MEMORY_BUNDLE_PREFIX}/${SHARED_AUTO_MEMORY}`;
  const shared = await findSharedAutoMemory(input);
  if (shared.kind === 'folder') {
    return { folders: [{ dir: shared.dir, bundlePrefix: sharedPrefix }], skipped: [] };
  }
  if (shared.kind === 'refused') {
    const reason = `autoMemoryDirectory in your user settings names ${shared.dir}: ${shared.reason}`;
    return { folders: [], skipped: [{ bundlePrefix: sharedPrefix, reason }] };
  }

  const projects = path.join(input.baseDir, 'projects');
  const entries = await readdir(projects, { withFileTypes: true }).catch(() => []);
  const folders: MemoryFolder[] = [];
  const skipped: { bundlePrefix: string; reason: string }[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory()) continue;
    const bundlePrefix = `${AUTO_MEMORY_BUNDLE_PREFIX}/${entry.name}`;
    // Only a name Claude Code was told to use can be this one; pull would read it as shared.
    if (entry.name === SHARED_AUTO_MEMORY) {
      skipped.push({
        bundlePrefix,
        reason: 'agentnomad keeps that name for a shared memory folder',
      });
    } else {
      folders.push({ dir: path.join(projects, entry.name, 'memory'), bundlePrefix });
    }
  }
  return { folders, skipped };
}

/** What push says when it saved the shared auto memory folder (T110), or `null`. */
export function sharedMemoryNote(files: readonly CollectedFile[]): string | null {
  const prefix = `${AUTO_MEMORY_BUNDLE_PREFIX}/${SHARED_AUTO_MEMORY}/`;
  return files.some((file) => file.path.startsWith(prefix))
    ? 'Auto memory: autoMemoryDirectory in your user settings is one folder for every project, so it is saved once'
    : null;
}
