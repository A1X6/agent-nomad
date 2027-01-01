import type { AgentContents } from '../adapter.ts';

/**
 * What a Codex setup holds, as `push --help`, `pull --help` and the README's Codex table say it.
 * The collector and the restore rules decide what is synced; this only names it.
 */
export const CODEX_CONTENTS: AgentContents = {
  globalLabel: 'global setup (~/.codex)',
  global: [
    'config.toml (settings and MCP servers)',
    'profiles (*.config.toml)',
    'AGENTS.md and AGENTS.override.md',
    'hooks.json and hooks/',
    'skills/',
    'agents/',
    'rules/',
    'prompts/',
    'themes/',
    'pets/',
    'skills shared by several agents (~/.agents/skills/)',
  ],
  globalAlso: [
    'files a setting names, such as model_instructions_file',
    'scripts in ~/.codex that hooks or servers run',
    'your own plugins (~/.agents/plugins/marketplace.json and the folders it lists)',
    'which plugins you use, to install them again',
    'the settings of the Codex Security plugin',
  ],
  project: [
    'AGENTS.md and AGENTS.override.md',
    '.worktreeinclude',
    '.codex/ settings, hooks, skills, agents, rules and setup steps',
    '.agents/skills/',
    '.agents/plugins/',
    'instruction files project_doc_fallback_filenames names',
  ],
  projectAlso: [],
  globalNever: [
    'logins (auth.json)',
    '.env',
    'typed prompts',
    'databases, logs and caches',
    'the skills that come with Codex',
  ],
  globalNeverAlso: [
    'which folders and hooks you trust',
    'folders for logs and databases',
    'remote machines (environments.toml)',
    'plugin sources that are folders',
  ],
  picked: {
    flag: '--only chats/<id>',
    help: 'past chats, each one you pick ("Let me choose") or name; never with --yes',
  },
  projectNever: [
    'your code',
    '.env',
    '.git',
    'node_modules',
    'setup in its subfolders (it goes with your code)',
  ],
};
