/**
 * The state names Claude Code keeps in its own folder, as its program lists them (T108). Read
 * from the 2.1.296 program (claude.exe) on 2026-10-11, never from a real ~/.claude. A newer
 * Claude Code that adds a name is a new dated list here, so the drift is a failing test.
 * On 2026-12-28 the 2.1.358 program, compiled ahead of time, no longer shows its lists, but still
 * holds each name; `STATE_NAMES_2_1_358` are the ones found since.
 */
export const STATE_NAMES_VERSION = '2.1.358';

/** The folder names the program skips as state when it walks a .claude folder (49). */
export const STATE_FOLDER_NAMES = [
  'agent-memory',
  'agent-memory-local',
  'agent-memory-project',
  'api-dumps',
  'backups',
  'cache',
  'chrome',
  'cowork_plugins',
  'daemon',
  'debug',
  'downloads',
  'dump-prompts',
  'feedback',
  'feedback-bundles',
  'file-history',
  'file-transfers',
  'ide',
  'image-cache',
  'jobs',
  'local',
  'local-settings',
  'logs',
  'mcp-discovery-cache',
  'mcp-skill-archives',
  'paste-cache',
  'plans',
  'plugins',
  'project-settings',
  'projects',
  'remote',
  'remote-control',
  'scratch',
  'seed-admin',
  'session-env',
  'sessions',
  'shares',
  'shell-snapshots',
  'startup-perf',
  'state',
  'statsig',
  'storage-v2',
  'systemd',
  'tasks',
  'teams',
  'telemetry',
  'todos',
  'traces',
  'uploads',
  'usage-data',
] as const;

/**
 * The names a self-hosted runner leaves out when it copies this folder into a session (72), in
 * the program's order, with the names it builds from constants written out (e.g. `ZFe(name)` is
 * `<name>.signature.json`).
 */
const STATE_LEFT_OUT_OF_COPIES = [
  '.claude.json',
  '.claude.json.backup',
  '.credentials.json',
  'projects',
  'sessions',
  'todos',
  'shell-snapshots',
  'statsig',
  'file-history',
  'history.jsonl',
  'ide',
  'logs',
  'backups',
  '.session_ingress_token',
  'policy-limits.json',
  'remote-settings.json',
  'policy-limits.json.signature.json',
  'policy-limits.json.signature-iat.json',
  'remote-settings.json.signature.json',
  'remote-settings.json.signature-iat.json',
  'policy-limits.json.stamp.json',
  'remote-settings-helper-consent',
  'remote-settings-consent.json',
  'hfi-auth.json',
  'ccr-home-seed.json',
  'daemon',
  'jobs',
  'teams',
  'usage-data',
  'shares',
  'state',
  'uploads',
  'feedback',
  'feedback-bundles',
  'plans',
  'telemetry',
  'dump-prompts',
  'debug',
  'traces',
  'startup-perf',
  'cache',
  'mcp-discovery-cache',
  'mcp-needs-auth-cache.json',
  'gh-pr-status-cache.json',
  'tasks',
  'local',
  'antproto.json',
  'ccr',
  'session-env',
  'bridge-spawn',
  'active-time.json',
  'loop.md',
  'server-sessions.json',
  'image-cache',
  'paste-cache',
  'file-transfers',
  'mcp-skill-archives',
  'stats-cache.json',
  'computer-use.lock',
  'server.lock',
  'api-dumps',
  'chrome',
  'downloads',
  'local-settings',
  'project-settings',
  'remote',
  'remote-control',
  'scratch',
  'seed-admin',
  'storage-v2',
  'systemd',
  '.cc-writes',
] as const;

/**
 * State names newer than those lists, named by the 2.1.358 program and, for `child-logs`, its
 * .claude directory docs.
 */
const STATE_NAMES_2_1_358 = ['cc-plugin-buddy', 'child-logs', 'daemon.json', 'spares'] as const;

/** Every state name of the program: the lists above, each name once. */
export const STATE_NAMES: readonly string[] = [
  ...new Set([...STATE_FOLDER_NAMES, ...STATE_LEFT_OUT_OF_COPIES, ...STATE_NAMES_2_1_358]),
];
