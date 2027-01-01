import type { AgentContents } from '../adapter.ts';

/**
 * What an OpenCode setup holds, as `push --help`, `pull --help` and the README's OpenCode table
 * say it. The collector and the restore rules decide what is synced; this only names it.
 */
export const OPENCODE_CONTENTS: AgentContents = {
  globalLabel: 'global setup (~/.config/opencode)',
  global: [
    'opencode.json and opencode.jsonc (settings and MCP servers)',
    'AGENTS.md',
    'cli.json',
    'agents/',
    'commands/',
    'skills/',
    'plugins/',
    'tools/',
    'themes/',
    'package.json (what your own plugins need)',
    'skills shared by several agents (~/.agents/skills/)',
  ],
  globalAlso: [
    'text files instructions names, also by a pattern such as docs/*.md',
    'prompts an agent or command loads with {file:…}',
    'skills folders',
    'local plugin folders',
  ],
  project: [
    'AGENTS.md',
    'opencode.json and opencode.jsonc',
    '.opencode/ settings and folders',
    '.agents/skills/',
  ],
  projectAlso: [],
  globalNever: ['logins', 'the service password (service.json)', 'the session database', 'caches'],
  globalNeverAlso: [
    'files with keys that {file:…} names',
    '.env files',
    'folders your references name',
  ],
  picked: {
    flag: '--only chats/<id>',
    help: 'past chats of a project, each one you pick ("Let me choose") or name; never with --yes',
  },
  projectNever: [
    'your code',
    '.env',
    '.git',
    'node_modules',
    'setup in its subfolders (it goes with your code)',
  ],
};
