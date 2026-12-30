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
  ],
  globalAlso: ['text files your instructions setting names'],
  project: ['AGENTS.md', 'opencode.json and opencode.jsonc', '.opencode/ settings and folders'],
  projectAlso: [],
  globalNever: ['logins', 'the service password (service.json)', 'the session database', 'caches'],
  globalNeverAlso: ['files that {file:…} references name'],
  picked: {
    flag: '--only chats/<id>',
    help: 'past chats of a project, each one you pick ("Let me choose") or name; never with --yes',
  },
  projectNever: ['your code', '.env', '.git', 'node_modules'],
};
