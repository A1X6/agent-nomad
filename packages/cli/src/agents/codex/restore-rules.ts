/**
 * What the Codex restorer may write: only paths the collector could have produced. Anything else
 * in a bundle is refused, so a damaged or tampered one cannot write where it should not.
 */
import { BundlePathSchema } from '@agentnomad/contracts';

import { ENV_BUNDLE_PATH } from '../../env/env-section.ts';
import { RESERVED_DIR, type ScopeTarget } from '../adapter.ts';
import { HOME_PREFIX, homePathProblem, underFolder } from '../shared/bundle-paths.ts';
import { chatIdOf } from './chats.ts';
import { isGlobalConfig } from './codex-config.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';

export const SKIPPED_NAMES: ReadonlySet<string> = new Set(DATA.skippedNames);

const anyCase = { ignoreCase: true } as const;

/** Never read nor written, whatever names it. */
export const isRefused = (target: ScopeTarget['kind'], path: string): boolean =>
  (target === 'global'
    ? [
        ...DATA.global.neverSynced,
        // An own plugin may be in `plugins/<name>/` (its plugins page), beside Codex's cache.
        ...DATA.global.knownState.filter((entry) => entry !== 'plugins'),
      ]
    : DATA.project.neverSynced
  ).some((entry) => underFolder(path, entry, anyCase)) ||
  path.split('/').some((part) => SKIPPED_NAMES.has(part));

const GLOBAL_PREFIXES = [
  ...[...DATA.global.folders, ...DATA.global.memoryFolders].map((folder) => `${folder}/`),
  `${HOME_PREFIX}${DATA.sharedSkills}/`,
];
const GLOBAL_FILES = [
  ...DATA.global.files,
  ...DATA.pluginLists.map((name) => `${HOME_PREFIX}${DATA.sharedPlugins}/${name}`),
];
const PROJECT_FILES = [
  ...DATA.project.rootFiles,
  ...DATA.project.files.map((name) => `.codex/${name}`),
];
const PROJECT_PREFIXES = [
  ...DATA.project.folders.map((folder) => `.codex/${folder}/`),
  `${DATA.sharedSkills}/`,
  `${DATA.sharedPlugins}/`,
];

/** Whether `path` is a file every setup of this kind may hold. */
export const isSetupPath = (target: ScopeTarget['kind'], path: string): boolean =>
  !isRefused(target, path) &&
  (target === 'global'
    ? isGlobalConfig(path) ||
      GLOBAL_FILES.includes(path) ||
      GLOBAL_PREFIXES.some((prefix) => path.startsWith(prefix))
    : PROJECT_FILES.includes(path) || PROJECT_PREFIXES.some((prefix) => path.startsWith(prefix)));

export type Destination =
  | { readonly kind: 'target'; readonly path: string }
  | { readonly kind: 'home'; readonly path: string }
  /** Read by pull, never written as a file. */
  | { readonly kind: 'metadata' }
  | { readonly kind: 'refused'; readonly reason: string };

const refused = (reason: string): Destination => ({ kind: 'refused', reason });
/** Also when the user said no to the settings that name it. */
const NOT_NAMED = 'no setting that was restored uses it';

/**
 * Where a bundle entry goes. `named`: whether the setup's own settings name the path; any other
 * file outside Codex's folders is refused.
 */
export function destinationOf(
  target: ScopeTarget['kind'],
  path: string,
  named: (path: string) => boolean,
): Destination {
  if (!BundlePathSchema.safeParse(path).success) return refused('not a safe path');
  // Chats go back through chats.ts, which knows their folders.
  if (path === ENV_BUNDLE_PATH || chatIdOf(path) !== null) return { kind: 'metadata' };
  if (isRefused(target, path)) return refused('never synced');
  const part = isSetupPath(target, path) || named(path);
  if (target === 'global' && path.startsWith(HOME_PREFIX)) {
    const relative = path.slice(HOME_PREFIX.length);
    const problem = homePathProblem(relative);
    if (problem !== null) return refused(problem);
    return part ? { kind: 'home', path: relative } : refused(NOT_NAMED);
  }
  if (underFolder(path, RESERVED_DIR, anyCase)) return refused('unknown agentnomad entry');
  return part ? { kind: 'target', path } : refused(NOT_NAMED);
}
