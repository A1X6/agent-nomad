/**
 * The Codex data file: every list the Codex adapter uses to decide what to sync, skip or refuse,
 * in one place and as plain data. When Codex adds or moves a file, this is the only file to
 * change. Checked against its schema when loaded.
 *
 * From https://learn.chatgpt.com/docs (config, AGENTS.md, rules, hooks, skills, subagents, plugins,
 * memories), Codex's source and settings schema at 0.180.0, and that program in an empty folder.
 */
import * as z from 'zod';

const RAW = {
  /** Bumped when the meaning of an entry changes. */
  version: 1,

  /** The newest Codex these lists were checked against; the weekly drift check reads it. */
  reviewedVersion: '0.180.0',

  global: {
    /** Single files in Codex's folder, beside `config.toml` and its profiles (`*.config.toml`). */
    files: [
      'AGENTS.md',
      'AGENTS.override.md',
      'hooks.json',
      /** How deep the Codex Security plugin looks; its folder holds its scans beside it. */
      'codex-security/config.toml',
    ],
    /** `prompts/`: slash commands of older versions; `avatars/`: what pets were called before. */
    folders: ['skills', 'agents', 'rules', 'hooks', 'prompts', 'themes', 'pets', 'avatars'],
    /** What Codex learned from earlier chats; saved only after a yes. */
    memoryFolders: ['memories', 'memories_v2'],
    /** Logins, keys and chats' private index; also refused whatever a setting names. */
    neverSynced: [
      'auth.json',
      '.credentials.json',
      '.env',
      'secrets',
      'history.jsonl',
      'sessions',
      'archived_sessions',
      'session_index.jsonl',
      'app-server-token',
      'app-server-signing-secret',
      'cap_sid',
      /** The skills that come with Codex. */
      'skills/.system',
      'plugins/cache',
      'plugins/data',
      '.tmp',
      '.sandbox',
      '.sandbox-secrets',
    ],
    /** Known and left out: state of this PC, by name. */
    knownState: [
      'analytics-events.jsonl',
      'app-server-control',
      'app-server-daemon',
      'attachments',
      'bin',
      'cache',
      'cloud-config-bundle-cache.json',
      'code-review-plugin',
      'computer-use',
      'db-backups',
      'environments.toml',
      'external_agent_session_imports.json',
      'feedback',
      'generated_images',
      'hook_outputs',
      'installation_id',
      'ipc',
      'leases.jsonl',
      'log',
      'logs',
      'managed_config.toml',
      'mcp-leases',
      'mcp-oauth-locks',
      'memories_extensions',
      'mention_usage.json',
      'models_cache.json',
      'organization-message-dismissals.json',
      'packages',
      'plugins',
      'proxy',
      'rollout-images',
      'rollout-migrations',
      'shell_snapshots',
      'slash_command_usage.json',
      'sqlite',
      'state',
      'thread-writer-locks',
      'tmp',
      'tui-thread-reference-capabilities',
      'vendor_imports',
      'version.json',
      'visualization-viewers',
      'visualizations',
      'worktrees',
    ],
    /** The same, by pattern: databases, locks, and everything hidden but `.env`. */
    knownStatePatterns: [
      '^(managed-config|cloud-pins)-.+\\.json$',
      '\\.sqlite(-\\w+)?$',
      '\\.lock$',
      '\\.age$',
      '^\\.',
    ],
    /** Other programs' folders in the home folder: never part of this setup, whatever names them. */
    otherSetups: [
      { folder: '.claude', reason: 'it is saved with your Claude Code setup' },
      { folder: '.config/opencode', reason: 'it is saved with your OpenCode setup' },
      { folder: '.agentnomad', reason: "it is agentnomad's own folder" },
    ],
  },

  project: {
    /** Files in the project root; `.worktreeinclude`: ignored files a new worktree gets a copy of. */
    rootFiles: ['AGENTS.md', 'AGENTS.override.md', '.worktreeinclude'],
    /** Single files in `<project>/.codex/`. */
    files: ['config.toml', 'hooks.json'],
    /** `environments/`: the setup steps and actions of the ChatGPT desktop app. */
    folders: ['skills', 'agents', 'rules', 'hooks', 'environments'],
    neverSynced: ['.git', '.codex/auth.json', '.codex/.env'],
    knownState: ['tmp', 'worktrees'],
  },

  /** Skills shared by several agents and lists of own plugins: in the home folder and a project. */
  sharedSkills: '.agents/skills',
  sharedPlugins: '.agents/plugins',
  pluginLists: ['marketplace.json', 'api_marketplace.json'],

  /**
   * Settings that belong to one PC, by their keys (`*`: any): the folders trusted there, the hooks
   * approved there, what was shown already, its folders and its sound devices. Codex writes most
   * of them by itself. They stay out of a saved setup, and a pull never changes the ones here.
   */
  localSettings: [
    'projects',
    'hooks.state',
    'notice',
    'sqlite_home',
    'log_dir',
    'audio',
    'marketplaces.*.last_updated',
    'marketplaces.*.last_revision',
    'tui.agents_overview_grouping',
    'tui.default_cloud_environments',
    'tui.default_hosts',
    'tui.model_availability_nux',
    'tui.recap_2026_seen',
    'tui.screen_reader_detection_done',
  ],

  /** What the ChatGPT desktop app writes into the settings and installs by itself. */
  desktopApp: {
    marketplaces: ['openai-bundled', 'openai-bundled-alpha', 'openai-primary-runtime'],
    servers: ['node_repl', 'codex_app'],
    /** Its own variables, by how they start: a server above with one is the app's. */
    variables: ['NODE_REPL_', 'CODEX_APP_'],
    /** A program in one of its folders, which are different on every PC. */
    programs: [
      '[\\\\/]WindowsApps[\\\\/]OpenAI\\.',
      '[\\\\/](Codex|ChatGPT)\\.app[\\\\/]',
      '[\\\\/]cua_node[\\\\/]',
      // As Codex itself tells them (hooks/src/legacy_notify.rs at 0.180.0).
      'SkyComputerUseClient\\.app[\\\\/]Contents[\\\\/]MacOS[\\\\/]SkyComputerUseClient$',
      '(^|[\\\\/])codex-computer-use(-arm64)?(\\.exe)?[ .]*$',
    ],
  },

  /**
   * Settings a merge does not mix: Codex refuses a file with both an address and a program for one
   * server, two ways to sign in or two exporters, and a key here belongs to the address here.
   */
  wholeSettings: [
    {
      setting: 'mcp_servers.*',
      same: ['command', 'args', 'url'],
      either: [['bearer_token_env_var'], ['auth']],
    },
    {
      setting: 'model_providers.*',
      same: ['base_url', 'auth', 'aws', 'env_key', 'gateway_oauth'],
      ifGiven: true,
    },
    // `headers_helper` prints the sign-in for the addresses in it.
    {
      setting: 'otel',
      same: ['exporter', 'metrics_exporter', 'trace_exporter'],
      ifGiven: true,
      drops: ['headers_helper'],
    },
    { setting: 'marketplaces.*', same: ['source_type', 'source'] },
    { setting: 'otel.exporter' },
    { setting: 'otel.metrics_exporter' },
    { setting: 'otel.trace_exporter' },
    { setting: 'mcp_enterprise_managed_auth.idp', same: ['issuer', 'client_id'] },
    { setting: 'desktop.custom_file_handlers.*', same: ['command', 'args'] },
    { setting: 'shell_environment_policy', either: [['filters'], ['exclude', 'include_only']] },
    { setting: 'features.rollout_budget', either: [['limit_tokens'], ['limit_budget']] },
  ],

  /** Two ways to say what Codex may do, of which it follows one (its permissions page). */
  permissionWays: [
    ['default_permissions', 'permissions'],
    ['sandbox_mode', 'sandbox_workspace_write'],
  ],

  /** Keys whose file is a key or a certificate: never saved, so push says the setting needs it. */
  secretFileKeys: ['ca-certificate', 'client-certificate', 'client-private-key', 'credential_file'],

  /** Names of more instruction files in a project's root, and the only kinds taken. */
  moreInstructions: {
    setting: 'project_doc_fallback_filenames',
    extensions: ['.md', '.mdc', '.txt'],
  },

  /** Settings that name a file, with the only kinds of file taken from there. */
  fileSettings: [
    { setting: 'model_instructions_file', extensions: ['.md', '.txt'] },
    { setting: 'experimental_instructions_file', extensions: ['.md', '.txt'] },
    { setting: 'experimental_compact_prompt_file', extensions: ['.md', '.txt'] },
    { setting: 'model_catalog_json', extensions: ['.json'] },
    { setting: 'agents.*.config_file', extensions: ['.toml'] },
  ],

  /**
   * Settings that let Codex do more, shown by pull as a whole; what runs a program or is a web
   * address is found by its key, wherever it is (`command-review.ts`).
   */
  safetySettings: [
    'allow_login_shell',
    'allow_symlinked_codex_home',
    'approval_policy',
    'approvals_reviewer',
    'apps',
    'auto_review',
    'browser_use',
    'computer_use',
    'default_permissions',
    'features',
    'permissions',
    'sandbox_mode',
    'sandbox_workspace_write',
    'shell_environment_policy',
    'windows',
  ],

  /**
   * Every top-level setting of Codex's published schema that was read for the lists above: a name
   * that is not here is new, and the drift check reports it.
   */
  reviewedSettings: [
    'agents',
    'allow_login_shell',
    'allow_symlinked_codex_home',
    'analytics',
    'approval_policy',
    'approvals_reviewer',
    'apps',
    'apps_mcp_product_sku',
    'audio',
    'auto_review',
    'background_terminal_max_timeout',
    'browser_use',
    'chatgpt_base_url',
    'check_for_update_on_startup',
    'cli_auth_credentials_store',
    'cloud',
    'code_mode',
    'compact_prompt',
    'computer_use',
    'daybreak',
    'default_permissions',
    'desktop',
    'developer_instructions',
    'disable_paste_burst',
    'experimental_compact_prompt_file',
    'experimental_realtime_start_instructions',
    'experimental_realtime_webrtc_call_base_url',
    'experimental_realtime_ws_backend_prompt',
    'experimental_realtime_ws_base_url',
    'experimental_realtime_ws_model',
    'experimental_realtime_ws_startup_context',
    'experimental_thread_store',
    'experimental_use_unified_exec_tool',
    'features',
    'feedback',
    'file_opener',
    'forced_chatgpt_workspace_id',
    'forced_login_method',
    'ghost_snapshot',
    'goals',
    'hide_agent_reasoning',
    'history',
    'hooks',
    'include_apps_instructions',
    'include_collaboration_mode_instructions',
    'include_environment_context',
    'include_environment_context_time',
    'include_permissions_instructions',
    'instructions',
    'log_dir',
    'marketplaces',
    'mcp_enterprise_managed_auth',
    'mcp_oauth_callback_port',
    'mcp_oauth_callback_url',
    'mcp_oauth_credentials_store',
    'mcp_optional_startup_grace_ms',
    'mcp_servers',
    'memories',
    'model',
    'model_auto_compact_token_limit',
    'model_auto_compact_token_limit_scope',
    'model_catalog_json',
    'model_context_window',
    'model_instructions_file',
    'model_post_turn_compact_threshold_percent',
    'model_provider',
    'model_providers',
    'model_reasoning_effort',
    'model_reasoning_summary',
    'model_verbosity',
    'notice',
    'notify',
    'openai_base_url',
    'orchestrator',
    'oss_provider',
    'otel',
    'permissions',
    'personality',
    'plan_mode_reasoning_effort',
    'plugins',
    'profile',
    'profiles',
    'project_doc_fallback_filenames',
    'project_doc_max_bytes',
    'project_root_markers',
    'projects',
    'realtime',
    'responses',
    'responses_api_metadata',
    'review_model',
    'rollout_trace',
    'sandbox_mode',
    'sandbox_workspace_write',
    'service_tier',
    'shell_environment_policy',
    'show_raw_agent_reasoning',
    'skills',
    'sqlite_home',
    'suppress_unstable_features_warning',
    'thread_unload_delay_secs',
    'tool_output_token_limit',
    'tool_suggest',
    'tools',
    'tui',
    'web_search',
    'windows',
  ],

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
    memoryFolders: names,
    neverSynced: names,
    knownState: names,
    knownStatePatterns: z.array(z.string()),
    otherSetups: z.array(z.strictObject({ folder: z.string(), reason: z.string() })),
  }),
  project: z.strictObject({
    rootFiles: names,
    files: names,
    folders: names,
    neverSynced: names,
    knownState: names,
  }),
  sharedSkills: z.string(),
  sharedPlugins: z.string(),
  pluginLists: names,
  localSettings: names,
  desktopApp: z.strictObject({
    marketplaces: names,
    servers: names,
    variables: names,
    programs: z.array(z.string()),
  }),
  wholeSettings: z.array(
    z.strictObject({
      setting: z.string(),
      same: names.optional(),
      either: z.array(names).optional(),
      ifGiven: z.boolean().optional(),
      drops: names.optional(),
    }),
  ),
  permissionWays: z.array(names),
  secretFileKeys: names,
  moreInstructions: z.strictObject({ setting: z.string(), extensions: names }),
  fileSettings: z.array(
    z.strictObject({
      setting: z.string(),
      extensions: z.array(z.string().regex(/^\.[a-z]+$/)),
    }),
  ),
  safetySettings: names,
  reviewedSettings: names,
  skippedNames: names,
  ignoredCopyPatterns: z.array(z.string()),
});

export type CodexPathsData = z.infer<typeof PathsDataSchema>;

/** The checked data; a mistake in the lists fails loudly at startup and in tests. */
export const CODEX_PATHS = PathsDataSchema.parse(RAW);
