/**
 * What the OpenCode restorer may write: only paths the collector could have produced. Anything
 * else in a bundle is refused, so a damaged or tampered one cannot write where it should not.
 */
import { BundlePathSchema } from '@agentnomad/contracts';

import { ENV_BUNDLE_PATH } from '../../env/env-section.ts';
import { RESERVED_DIR, type ScopeTarget } from '../adapter.ts';
import { extensionOf, homePathProblem, underFolder } from '../shared/bundle-paths.ts';
import { chatIdOf } from './chats.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';

/** What OpenCode reads elsewhere in the home folder, by path from home. */
export const HOME_PREFIX = `${RESERVED_DIR}/home/`;

export const SKIPPED_NAMES: ReadonlySet<string> = new Set(DATA.skippedNames);

/** Whether a file is prose an `instructions` entry may bring along. */
export const isDocument = (path: string): boolean =>
  DATA.documentExtensions.includes(extensionOf(path));

const anyCase = { ignoreCase: true } as const;

/** Never read nor written, whatever names it. */
export const isRefused = (target: ScopeTarget['kind'], path: string): boolean =>
  (target === 'global'
    ? [...DATA.global.neverSynced, ...DATA.global.knownState]
    : DATA.project.neverSynced
  ).some((entry) => underFolder(path, entry, anyCase)) ||
  path.split('/').some((part) => SKIPPED_NAMES.has(part));

const GLOBAL_PREFIXES = [
  ...DATA.global.folders.map((folder) => `${folder}/`),
  `${HOME_PREFIX}${DATA.sharedSkills}/`,
];
const PROJECT_FILES = [
  ...DATA.project.rootFiles,
  ...DATA.project.files.map((name) => `.opencode/${name}`),
];
const PROJECT_PREFIXES = [
  ...DATA.project.folders.map((folder) => `.opencode/${folder}/`),
  `${DATA.sharedSkills}/`,
];

/** Whether `path` is a file every setup of this kind may hold. */
export const isSetupPath = (target: ScopeTarget['kind'], path: string): boolean =>
  !isRefused(target, path) &&
  (target === 'global'
    ? DATA.global.files.includes(path) || GLOBAL_PREFIXES.some((prefix) => path.startsWith(prefix))
    : PROJECT_FILES.includes(path) || PROJECT_PREFIXES.some((prefix) => path.startsWith(prefix)));

export type Destination =
  | { readonly kind: 'target'; readonly path: string }
  | { readonly kind: 'home'; readonly path: string }
  /** Read by pull, never written as a file. */
  | { readonly kind: 'metadata' }
  | { readonly kind: 'refused'; readonly reason: string };

const refused = (reason: string): Destination => ({ kind: 'refused', reason });

/**
 * Where a bundle entry goes. `named`: whether the setup's own settings name the path; any other
 * file outside OpenCode's folders is refused.
 */
export function destinationOf(
  target: ScopeTarget['kind'],
  path: string,
  named: (path: string) => boolean,
): Destination {
  if (!BundlePathSchema.safeParse(path).success) return refused('not a safe path');
  if (path === ENV_BUNDLE_PATH) return { kind: 'metadata' };
  // Chats go back through OpenCode's own command (chats.ts).
  if (target === 'project' && chatIdOf(path) !== null) return { kind: 'metadata' };
  if (isRefused(target, path)) return refused('never synced');
  const part = isSetupPath(target, path) || named(path);
  if (target === 'global' && path.startsWith(HOME_PREFIX)) {
    const relative = path.slice(HOME_PREFIX.length);
    const problem = homePathProblem(relative);
    if (problem !== null) return refused(problem);
    return part ? { kind: 'home', path: relative } : refused('no setting of this setup names it');
  }
  if (underFolder(path, RESERVED_DIR, anyCase)) return refused('unknown agentnomad entry');
  return part ? { kind: 'target', path } : refused('not part of an OpenCode setup');
}
