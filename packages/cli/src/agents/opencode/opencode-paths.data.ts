/**
 * The OpenCode data file: every list the OpenCode adapter uses to decide what to sync, skip or
 * refuse, in one place and as plain data. When OpenCode adds or moves a file, this is the only
 * file to change. Checked against its schema when loaded.
 *
 * From https://opencode.ai/docs (config, instructions, agents, commands, skills, plugins, cli/theme,
 * migrate-v1) and the 2.7.0 program in an empty home folder.
 */
import * as z from 'zod';

/** The settings files, in the config folder, a project's root and its `.opencode/` alike. */
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];

/**
 * Folders of the config folder and of a project's `.opencode/`. OpenCode 2 still finds the names
 * version 1 used (`agent/`, `mode/`, `command/`; checked on 2.7.0), so they are taken too.
 */
const FOLDERS = [
  'agents',
  'agent',
  'modes',
  'mode',
  'commands',
  'command',
  'skills',
  'skill',
  'plugins',
  'plugin',
  'tools',
  'tool',
  'themes',
];

/**
 * What npm writes next to local plugins. Their `package.json` is the user's own: OpenCode 2.7.0
 * neither writes nor installs it.
 */
const PACKAGE_STATE = ['.gitignore', 'package-lock.json', 'bun.lock', 'bun.lockb'];

const RAW = {
  /** Bumped when the meaning of an entry changes. */
  version: 1,

  /** The newest OpenCode these lists were checked against; the weekly drift check reads it. */
  reviewedVersion: '2.7.0',

  global: {
    /** Single files in the config folder; `cli.json` holds the terminal's settings. */
    files: [...CONFIG_FILES, 'AGENTS.md', 'cli.json', 'package.json'],
    folders: FOLDERS,
    /** `service.json` holds the password of the background service on this PC. */
    neverSynced: ['service.json', 'node_modules'],
    /** Other programs' folders in the home folder: never part of this setup, whatever names them. */
    otherSetups: [
      { folder: '.claude', reason: 'it is saved with your Claude Code setup' },
      { folder: '.agentnomad', reason: "it is agentnomad's own folder" },
    ],
    /** Known and left out: package state, and version 1's `tui.json`, which 2 only migrates. */
    knownState: [...PACKAGE_STATE, 'tui.json', 'tui.jsonc'],
  },

  project: {
    /** Files in the project root. */
    rootFiles: [...CONFIG_FILES, 'AGENTS.md'],
    /** Single files in `<project>/.opencode/`. */
    files: [...CONFIG_FILES, 'package.json'],
    folders: FOLDERS,
    neverSynced: ['.git', '.opencode/node_modules'],
    /** `plan/` and `plans/`: the plans OpenCode's plan agent writes. */
    knownState: [...PACKAGE_STATE, 'plan', 'plans', 'tui.json', 'tui.jsonc'],
  },

  /**
   * Every setting of its two published schemas that was read for the pull review
   * (`command-review.ts`): a name that is not here is new, and the drift check reports it.
   */
  reviewedSettings: {
    /** https://opencode.ai/config.json */
    config: [
      'agent',
      'agents',
      'attachment',
      'automations',
      'autoshare',
      'autoupdate',
      'command',
      'commands',
      'compaction',
      'default_agent',
      'disabled_providers',
      'enabled_providers',
      'enterprise',
      'experimental',
      'formatter',
      'identities',
      'instructions',
      'layout',
      'logLevel',
      'lsp',
      'mcp',
      'media',
      'mode',
      'model',
      'permission',
      'permissions',
      'plugin',
      'plugins',
      'policies',
      'provider',
      'providers',
      'reference',
      'references',
      'server',
      'share',
      'shell',
      'skills',
      'small_model',
      'snapshot',
      'snapshots',
      'subagent_depth',
      'timezone',
      'tool_output',
      'tools',
      'update',
      'username',
      'warming',
      'watcher',
      'websearch',
      'worktree',
    ],
    /** https://opencode.ai/v2/cli.json */
    cli: [
      'animations',
      'attention',
      'cursor',
      'debug',
      'diffs',
      'experimental',
      'highlights',
      'keybinds',
      'leader',
      'mini',
      'mouse',
      'plugins',
      'prompt',
      'scroll',
      'session',
      'tabs',
      'terminal',
      'theme',
    ],
  },

  /**
   * Settings a merge does not mix: a server is one program or address, a provider's key belongs to
   * its address, and the last permission that matches wins, so the order of a set of them counts.
   */
  wholeSettings: [
    // Version 1 has the servers right in `mcp`.
    { setting: 'mcp.servers.*', same: ['command', 'url'] },
    { setting: 'mcp.*', same: ['command', 'url'] },
    { setting: 'identities.*', same: ['type', 'issuer', 'command', 'client_id'] },
    ...['providers', 'provider'].map((key) => ({
      setting: `${key}.*`,
      same: [
        'package',
        'npm',
        'api',
        ...['settings', 'options'].flatMap((part) => [`${part}.baseURL`, `${part}.resourceName`]),
      ],
      // One saved with only its models is the same one as here.
      ifGiven: true,
      signIn: [
        'env',
        'headers',
        'identity',
        ...['settings', 'options'].flatMap((part) => [`${part}.apiKey`, `${part}.headers`]),
      ],
    })),
    ...['', 'agent.*.', 'agents.*.', 'mode.*.'].flatMap((start) =>
      ['permission', 'tools'].map((key) => ({ setting: start + key })),
    ),
  ],

  /**
   * Skills shared by several agents, which OpenCode reads too: in the home folder and in a project.
   */
  sharedSkills: '.agents/skills',

  /** Folders whose files are code OpenCode loads by itself. */
  codeFolders: ['plugins', 'plugin', 'tools', 'tool'],

  /** Names skipped anywhere inside a synced folder: tool state and OS clutter. */
  skippedNames: [
    '.git',
    'node_modules',
    '__pycache__',
    '.venv',
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
  ],

  /** The user's own copies, never worth reporting. */
  ignoredCopyPatterns: ['\\.bak([-.][\\w.-]+)?$', '\\.orig$', '\\.old$', '~$', '\\.swp$'],

  /** The only documents an `instructions` entry brings along: prose, never keys or code. */
  documentExtensions: ['.md', '.mdc', '.txt', '.rst', '.adoc'],
};

const names = z.array(
  z
    .string()
    .min(1)
    .regex(/^[^\\]+$/, 'Use forward slashes'),
);

const PathsDataSchema = z.strictObject({
  version: z.literal(1),
  reviewedVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  global: z.strictObject({
    files: names,
    folders: names,
    neverSynced: names,
    otherSetups: z.array(z.strictObject({ folder: z.string(), reason: z.string() })),
    knownState: names,
  }),
  project: z.strictObject({
    rootFiles: names,
    files: names,
    folders: names,
    neverSynced: names,
    knownState: names,
  }),
  reviewedSettings: z.strictObject({ config: names, cli: names }),
  wholeSettings: z.array(
    z.strictObject({
      setting: z.string(),
      same: names.optional(),
      either: z.array(names).optional(),
      ifGiven: z.boolean().optional(),
      signIn: names.optional(),
    }),
  ),
  sharedSkills: z.string(),
  codeFolders: names,
  skippedNames: names,
  ignoredCopyPatterns: z.array(z.string()),
  documentExtensions: z.array(z.string().regex(/^\.[a-z]+$/)),
});

export type OpencodePathsData = z.infer<typeof PathsDataSchema>;

/** The checked data; a mistake in the lists fails loudly at startup and in tests. */
export const OPENCODE_PATHS = PathsDataSchema.parse(RAW);
