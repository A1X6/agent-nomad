import type { AgentContents } from '../adapter.ts';

/**
 * What a Claude Code setup holds, as `push --help`, `pull --help` and the README "What is
 * synced" table say it (T115). Each list is one cell of that table, item for item (first letter
 * aside): claude-code-contents-data.test.ts fails when they differ. The collectors and the
 * restorer decide what is synced; this only names it.
 */
export const CLAUDE_CODE_CONTENTS: AgentContents = {
  globalLabel: 'global setup (~/.claude)',
  global: [
    'settings.json',
    'CLAUDE.md',
    'keybindings.json',
    'loop.md (your /loop prompt)',
    'rules/',
    'skills/',
    'commands/',
    'agents/',
    'workflows/',
    'output-styles/',
    'themes/',
    'hooks/',
    'scheduled-tasks/ (the prompts of the desktop app)',
    "the security-guidance plugin's rules",
    'scripts your settings run (hooks and the like)',
  ],
  globalAlso: [
    'your MCP servers and documented preferences in ~/.claude.json',
    'which plugins and marketplaces you use',
  ],
  project: [
    'CLAUDE.md',
    'CLAUDE.local.md',
    'AGENTS.md',
    'REVIEW.md',
    '.mcp.json',
    '.worktreeinclude',
    '.claude/ settings',
    'loop.md',
    'launch.json',
    'the rules of Claude Approvals and the security-guidance plugin',
    '.claude/ folders',
    "scripts the project's settings run",
  ],
  projectAlso: ['its local MCP servers', '.mcp.json approvals'],
  globalNever: [
    'credentials',
    'sessions',
    'caches',
    'backups',
    'settings.local.json',
    'skills/synced/ (claude.ai syncs those itself)',
  ],
  globalNeverAlso: [
    'your login, project trust, history and allowed tools, usage and onboarding state',
    'plugin caches',
  ],
  picked: {
    flag: '--only chats/<id>',
    help: 'past chats and the prompts you typed, each one you pick ("Let me choose") or name; never with --yes',
  },
  projectNever: [
    'your code',
    '.env',
    '.git',
    '.claude/agent-memory-local/',
    '.claude/worktrees/',
    'setup in its subfolders (it goes with your code)',
  ],
};
