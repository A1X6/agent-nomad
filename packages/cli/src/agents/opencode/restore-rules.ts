/**
 * What the OpenCode restorer may write: only paths the collector could have produced. Anything
 * else in a bundle is refused, so a damaged or tampered one cannot write where it should not.
 */
import { BundlePathSchema } from '@agentnomad/contracts';

import { ENV_BUNDLE_PATH } from '../../env/env-section.ts';
import { RESERVED_DIR, type ScopeTarget } from '../adapter.ts';
import { extensionOf, isSensitiveHomePath, underFolder } from '../shared/bundle-paths.ts';
import { chatIdOf } from './chats.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';

/** Documents the settings' `instructions` name elsewhere in the home folder, by path from home. */
export const HOME_DOCUMENTS_PREFIX = `${RESERVED_DIR}/home/`;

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

const GLOBAL_PREFIXES = DATA.global.folders.map((folder) => `${folder}/`);
const PROJECT_FILES = [
  ...DATA.project.rootFiles,
  ...DATA.project.files.map((name) => `.opencode/${name}`),
];
const PROJECT_PREFIXES = DATA.project.folders.map((folder) => `.opencode/${folder}/`);

/** Whether `path` is a file every setup of this kind may hold. */
const isSetupPath = (target: ScopeTarget['kind'], path: string): boolean =>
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
 * Where a bundle entry goes. `documents`: bundle paths of the documents the setup's own
 * `instructions` name; any other file outside the synced folders is refused.
 */
export function destinationOf(
  target: ScopeTarget['kind'],
  path: string,
  documents: ReadonlySet<string>,
): Destination {
  if (!BundlePathSchema.safeParse(path).success) return refused('not a safe path');
  if (path === ENV_BUNDLE_PATH) return { kind: 'metadata' };
  // Chats go back through OpenCode's own command (chats.ts).
  if (target === 'project' && chatIdOf(path) !== null) return { kind: 'metadata' };
  if (target === 'global' && path.startsWith(HOME_DOCUMENTS_PREFIX)) {
    const relative = path.slice(HOME_DOCUMENTS_PREFIX.length);
    if (isSensitiveHomePath(relative)) return refused('a folder for keys and logins');
    return documents.has(path) && isDocument(path)
      ? { kind: 'home', path: relative }
      : refused('no instructions entry of this setup names it');
  }
  if (underFolder(path, RESERVED_DIR, anyCase)) return refused('unknown agentnomad entry');
  if (isRefused(target, path)) return refused('never synced');
  if (isSetupPath(target, path)) return { kind: 'target', path };
  return documents.has(path) && isDocument(path)
    ? { kind: 'target', path }
    : refused('not part of an OpenCode setup');
}
