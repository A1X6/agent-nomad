import { BundlePathSchema } from '@agentnomad/contracts';

import type { CollectedFile } from '../adapter.ts';
import { findExecutable, pathsOf, type ExecutableLookupSystem } from './detector-system.ts';
import { createFileGatherer } from './file-gathering.ts';
import { createProgramCli, type ProgramCli } from './program-cli.ts';

/*
 * The files of a folder the user's settings name, for any adapter (T98): in a git repository only
 * what git lists, so build output and ignored files (`.env`) never come along.
 */

/** Protocols a re-clone may use; `file` for a remote that is a folder, e.g. a bare repository. */
const GIT_PROTOCOLS = 'file:git:http:https:ssh';

/**
 * `git` found on this PC, run so it never waits for an answer: no password prompt, ssh in
 * batch mode (unless the user set their own ssh command). `null` when git is not installed.
 */
export async function findGit(system: ExecutableLookupSystem): Promise<ProgramCli | null> {
  const git = await findExecutable(system, 'git');
  if (git === null) return null;
  const env = {
    ...system.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ALLOW_PROTOCOL: GIT_PROTOCOLS,
    ...(system.env['GIT_SSH_COMMAND'] === undefined && {
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
    }),
  };
  return createProgramCli(git, { platform: system.platform, env }, { timeoutMs: 120_000 });
}

/** The files git lists in `folder`: tracked ones as they are now, and new ones not ignored. */
async function gitFiles(git: ProgramCli, folder: string): Promise<string[] | null> {
  const listed = await git.run(
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    folder,
  );
  if (listed.exitCode !== 0) return null;
  return [...new Set(listed.stdout.split('\0'))].filter((path) => path !== '').sort();
}

export interface FolderFilesOptions {
  readonly platform: NodeJS.Platform;
  readonly homedir: string;
  /** `git` from `findGit`; `null`: the folder is walked. */
  readonly git: ProgramCli | null;
  /** The adapter's clutter names, and whether a path (from the folder) holds one. */
  readonly skippedNames: ReadonlySet<string>;
  readonly isSkipped: (path: string) => boolean;
  /** Links may lead anywhere in here; without it, in the folder itself. */
  readonly within?: string;
  /** Told about each file left out, by its path from the folder. */
  readonly onSkipped?: (file: string, reason: string) => void;
}

/**
 * A folder's files, by path from it: what git lists there (tracked files with their current edits,
 * and new files that are not ignored), elsewhere everything. Links stay inside the folder.
 */
export async function folderFiles(
  folder: string,
  options: FolderFilesOptions,
): Promise<{
  readonly files: CollectedFile[];
  /** The folder is the top of a git repository. */
  readonly repositoryTop: boolean;
}> {
  const path = pathsOf(options.platform);
  const { git, isSkipped } = options;
  const gatherer = createFileGatherer(options.platform, {
    skippedNames: options.skippedNames,
    homedir: options.homedir,
    within: options.within ?? folder,
    onSkipped: (file, reason) => options.onSkipped?.(file.replace(/^folder\//, ''), reason),
  });
  // `--show-prefix` is empty at the top of a repository, and fails outside one.
  const repo = git === null ? null : await git.run(['rev-parse', '--show-prefix'], folder);
  const listed = git !== null && repo?.exitCode === 0 ? await gitFiles(git, folder) : null;
  const files: CollectedFile[] = [];
  if (listed === null) {
    const prefix = 'folder';
    for (const file of await gatherer.walk(folder, prefix, isSkipped)) {
      files.push({ ...file, path: file.path.slice(prefix.length + 1) });
    }
  } else {
    for (const relative of listed.filter((file) => !isSkipped(file))) {
      if (!BundlePathSchema.safeParse(relative).success) continue;
      const file = await gatherer.readIfFile(path.join(folder, ...relative.split('/')), relative);
      if (file) files.push(file);
    }
  }
  return { files, repositoryTop: listed !== null && repo?.stdout.trim() === '' };
}
