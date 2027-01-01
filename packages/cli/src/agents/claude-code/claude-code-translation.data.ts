import type { Action } from '../portable.ts';

/**
 * How Claude Code's names map to the shared form of a setup (`agents/portable.ts`), as plain
 * data: change this file when Claude Code renames or adds one. From its tools, permissions,
 * subagents and skills docs (2.1.358).
 */

/** Tool names in permissions and subagents; the first of an action is the one written. */
export const TOOLS: Readonly<Record<string, Exclude<Action, object>>> = {
  Bash: 'shell',
  PowerShell: 'shell',
  Monitor: 'shell',
  Read: 'read',
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Glob: 'glob',
  Grep: 'grep',
  WebFetch: 'web-fetch',
  WebSearch: 'web-search',
  Agent: 'agent',
  Task: 'agent',
  Skill: 'skill',
};

/** The tools an action is, for a subagent's list: `edit` is both of Claude Code's. */
export const TOOLS_OF: Readonly<Record<Exclude<Action, object>, readonly string[]>> = {
  shell: ['Bash'],
  read: ['Read'],
  edit: ['Edit', 'Write'],
  glob: ['Glob'],
  grep: ['Grep'],
  'web-fetch': ['WebFetch'],
  'web-search': ['WebSearch'],
  agent: ['Agent'],
  skill: ['Skill'],
};

/** More tools that do what an action is: to take the action away, all of them go. */
export const MORE_TOOLS_OF: Readonly<Partial<Record<Exclude<Action, object>, readonly string[]>>> =
  {
    shell: ['PowerShell', 'Monitor'],
    edit: ['NotebookEdit'],
  };

/** Subagents Claude Code brings, which no other agent has by these names. */
export const BUILT_IN_AGENTS: ReadonlySet<string> = new Set([
  'claude-code-guide',
  'Explore',
  'general-purpose',
  'Plan',
  'statusline-setup',
]);

/** Subagent colors, as the hex values other agents take. */
export const COLORS: Readonly<Record<string, string>> = {
  red: '#ef4444',
  orange: '#f97316',
  yellow: '#eab308',
  green: '#22c55e',
  cyan: '#06b6d4',
  blue: '#3b82f6',
  purple: '#a855f7',
  pink: '#ec4899',
};

/** Frontmatter another agent understands too, or that says nothing to an agent. */
export const SHARED_SKILL_SETTINGS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'version',
  'disable-model-invocation',
]);

const OWN_FORMAT = 'every agent has its own format for these';

/** Why a thing stays with Claude Code, by its id, then by the start of its id, then its group. */
export const STAYS: {
  readonly ids: Readonly<Record<string, string>>;
  readonly prefixes: readonly (readonly [string, string])[];
  readonly groups: Readonly<Record<string, string>>;
} = {
  ids: {
    hooks: 'its scripts belong to Claude Code',
    'settings/model': 'agents name models differently; choose one in the other agent',
    'settings/env': 'other agents take environment variables from your system',
    'instructions/CLAUDE.local.md': 'it is personal, and would go into a file the project shares',
    'keybindings.json': OWN_FORMAT,
    'REVIEW.md': "only Claude Code's review reads it",
    'loop.md': 'only Claude Code has /loop',
  },
  prefixes: [
    ['mcp-local/', 'it is only yours, and would go into a file the project shares'],
    ['settings.local/', 'personal settings would go into a file the project shares'],
    ['workflows/', 'workflows are scripts written for Claude Code'],
    ['scheduled-tasks/', "they belong to Claude's desktop app"],
    ['memory/', 'memory is what Claude learned, in its own form'],
  ],
  groups: {
    plugins: 'plugins and mods are written for one agent',
    look: OWN_FORMAT,
    chats: 'chats cannot be moved between agents',
    private: 'it belongs to a Claude Code plugin or to its memory',
  },
};

/** For everything else. */
export const STAYS_OTHERWISE = 'only Claude Code has this setting';
