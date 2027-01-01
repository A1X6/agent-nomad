import type { Action } from '../portable.ts';

/**
 * How OpenCode's names map to the shared form of a setup (`agents/portable.ts`), as plain data:
 * change this file when OpenCode renames or adds one. From its permissions, agents and
 * migrate-v1 docs (2.7.0).
 */

/** Permission actions; version 1's names are read too, never written. */
export const ACTIONS: Readonly<Record<Exclude<Action, object>, string>> = {
  shell: 'shell',
  read: 'read',
  edit: 'edit',
  glob: 'glob',
  grep: 'grep',
  'web-fetch': 'webfetch',
  'web-search': 'websearch',
  agent: 'subagent',
  skill: 'skill',
};
export const OLD_ACTIONS: Readonly<Record<string, Exclude<Action, object>>> = {
  bash: 'shell',
  task: 'agent',
  write: 'edit',
  patch: 'edit',
  apply_patch: 'edit',
};

/** Actions no other agent has as a permission. */
export const OWN_ACTIONS: ReadonlySet<string> = new Set([
  'external_directory',
  'question',
  'execute',
  'generate_image',
  'opencode_api',
  'opencode_list_mcp_resources',
  'opencode_read_mcp_resource',
  'doom_loop',
  'lsp',
]);

/** Agents OpenCode brings; a setting for one of them changes it and is no agent of the user's. */
export const BUILT_IN_AGENTS: ReadonlySet<string> = new Set([
  'build',
  'plan',
  'general',
  'explore',
  'compaction',
  'title',
  'summary',
]);

const OWN_FORMAT = 'every agent has its own format for these';

/** Why a thing stays with OpenCode, by its id, then by the start of its id, then its group. */
export const STAYS: {
  readonly ids: Readonly<Record<string, string>>;
  readonly prefixes: readonly (readonly [string, string])[];
  readonly groups: Readonly<Record<string, string>>;
} = {
  ids: {
    'settings/model': 'agents name models differently; choose one in the other agent',
    'settings/small_model': 'agents name models differently; choose one in the other agent',
    'settings/default_agent': 'the other agent has its own main agent',
    'settings/references': 'only OpenCode has references',
    'settings/providers': 'providers and their keys are set up in each agent',
    'settings/provider': 'providers and their keys are set up in each agent',
  },
  prefixes: [
    ['terminal/', OWN_FORMAT],
    ['local-tools/', 'tools are programs written for OpenCode'],
  ],
  groups: {
    plugins: 'plugins are programs written for OpenCode',
    look: OWN_FORMAT,
    chats: 'chats cannot be moved between agents',
  },
};

/** For everything else. */
export const STAYS_OTHERWISE = 'only OpenCode has this setting';
