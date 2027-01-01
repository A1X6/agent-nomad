import type { CollectedFile } from '../adapter.ts';
import { pathsOf } from './detector-system.ts';

/*
 * A PC that keeps an agent's folder elsewhere (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
 * `XDG_CONFIG_HOME`). The files go to the right folder, but a path that settings spell out is
 * text, and names the folder of the PC it was written on: it is said, never changed.
 */

export interface AgentFolder {
  readonly displayName: string;
  /** Where the agent's folder usually is, from the home folder: `.claude`. */
  readonly usual: string;
  /** Where it is on this PC. */
  readonly baseDir: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

type Places = Pick<AgentFolder, 'baseDir' | 'homedir' | 'platform'>;

/**
 * The agent's folder as the settings of a setup may mean it: where it is here and, when that is
 * elsewhere, where it usually is. A file named by `~/.claude/x` is part of the setup on any PC.
 */
export function readingsOf<T extends Places>(context: T, usual: string): readonly T[] {
  const path = pathsOf(context.platform);
  const usualDir = path.join(context.homedir, ...usual.split('/'));
  return usualDir === path.normalize(context.baseDir)
    ? [context]
    : [context, { ...context, baseDir: usualDir }];
}

const SETTINGS_FILE = /\.(jsonc?|toml)$/i;

/** What push or pull says about such paths; `null`: the folder is the usual one, or none is named. */
export function movedFolderNote(
  { displayName, usual, baseDir, homedir, platform }: AgentFolder,
  files: readonly CollectedFile[],
  command: 'push' | 'pull',
): string | null {
  const path = pathsOf(platform);
  const plain = (text: string) => {
    const forward = text.replace(/\\+/g, '/');
    return platform === 'win32' ? forward.toLowerCase() : forward;
  };
  const usualDir = path.join(homedir, ...usual.split('/'));
  if (plain(usualDir) === plain(path.normalize(baseDir))) return null;
  const named =
    command === 'push'
      ? [baseDir]
      : [usualDir, ...['~', '$HOME', '${HOME}', '%USERPROFILE%'].map((home) => `${home}/${usual}`)];
  const found = files
    .filter(({ path: file, content }) => {
      if (!SETTINGS_FILE.test(file)) return false;
      const text = plain(new TextDecoder().decode(content));
      return named.some((folder) => text.includes(`${plain(folder)}/`));
    })
    .map((file) => file.path);
  if (found.length === 0) return null;
  const these = found.join(', ');
  return command === 'push'
    ? `${displayName}'s folder is ${baseDir} on this PC, and ${these} names it. On a PC with it elsewhere, change those paths, or what they start will not be found.`
    : `This PC keeps ${displayName}'s folder in ${baseDir}, but ${these} names ~/${usual}. Change those paths here, or what they start will not be found.`;
}
