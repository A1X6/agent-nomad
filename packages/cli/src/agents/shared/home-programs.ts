import { stat } from 'node:fs/promises';

import type { ScopeTarget } from '../adapter.ts';
import { HOME_PREFIX } from './bundle-paths.ts';
import { pathsOf } from './detector-system.ts';
import { bundlePathInside } from './file-gathering.ts';

/*
 * Programs of the user's own that a setting starts (an MCP server's script in the home folder). A
 * setup does not hold them, as they may need the rest of their folder, so push names them.
 */

/** The home folder as a command may write it. */
const HOME = /^(~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)(?=[\\/])/i;

/** The files in the home folder among the words of a command, as `~/…`; folders are no program. */
export async function homeFilesIn(
  words: readonly string[],
  context: { readonly homedir: string; readonly platform: NodeJS.Platform },
): Promise<{ readonly native: string; readonly shown: string }[]> {
  const path = pathsOf(context.platform);
  const found = new Map<string, string>();
  for (const word of words) {
    const native = word.replace(HOME, () => context.homedir);
    if (!path.isAbsolute(native)) continue;
    const inHome = bundlePathInside(path, context.homedir, path.normalize(native));
    if (inHome === null) continue;
    const info = await stat(native).catch(() => null);
    if (info?.isFile()) found.set(path.normalize(native), `~/${inHome}`);
  }
  return [...found].map(([native, shown]) => ({ native, shown }));
}

/** What push says of such a program. */
export const homeProgramReason = (shown: string): string =>
  `it runs ${shown}, which agentnomad does not save; have it on the other PC too`;

/**
 * Names each program of the user's own that the settings start and this setup does not hold.
 * `saved`: the setup's bundle paths; `folder`: where a setup of this kind is.
 */
export async function nameHomePrograms(
  programs: readonly {
    readonly what: string;
    readonly words: readonly string[];
    /** The folder it starts in, where the setting says one. */
    readonly cwd?: string | undefined;
  }[],
  setup: {
    readonly homedir: string;
    readonly platform: NodeJS.Platform;
    readonly target: ScopeTarget['kind'];
    readonly folder: string;
    readonly saved: ReadonlySet<string>;
  },
  onSkipped: (what: string, reason: string) => void,
): Promise<void> {
  const path = pathsOf(setup.platform);
  for (const { what, words, cwd } of programs) {
    const all = [...words, ...(cwd === undefined ? [] : words.map((word) => `${cwd}/${word}`))];
    for (const { native, shown } of await homeFilesIn(all, setup)) {
      const inside = bundlePathInside(path, setup.folder, native);
      const inHome = bundlePathInside(path, setup.homedir, native);
      // One in the project is there on the other PC too.
      if (inside !== null && (setup.target === 'project' || setup.saved.has(inside))) continue;
      if (inHome === null || !setup.saved.has(HOME_PREFIX + inHome)) {
        onSkipped(what, homeProgramReason(shown));
      }
    }
  }
}
