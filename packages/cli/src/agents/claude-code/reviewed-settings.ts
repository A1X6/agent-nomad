/**
 * The Claude Code settings keys and `env` names the pull review watches (T44, T55), each
 * checked against Claude Code's settings and environment variable reference. Plain data, so
 * the weekly drift check (T41) can flag changelog entries that name one.
 */

/**
 * Settings keys whose value is a command Claude Code runs ("with your own command" in its
 * settings reference); every one is accepted in any settings file.
 */
export const COMMAND_SETTINGS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
  'otelHeadersHelper',
  'fileSuggestion',
  // Adds headers to every model request (2.1.341), and the launcher in front of the background
  // processes on macOS and Linux (2.1.210); both from user settings.
  'customHeadersHelper',
  'processWrapper',
  // `{ type: "command", command }`, run for each subagent's status line (named by the
  // changelog for 2.1.293; read from any settings file by the 2.1.296 program, T107). Claude
  // Code 2.1.323 removed it; an older one still runs it.
  'subagentStatusLine',
];

/**
 * Entries (`{ id, name, command }`) of the desktop app's machine list: it runs an entry's
 * command to get a host to connect to. Read from user settings.
 */
export const SSH_HOST_COMMANDS_SETTING = 'sshHostCommands';

/**
 * The user's own rules for the auto mode classifier, read from user settings: `allow` and
 * `environment` make it let more through, and a list without `"$defaults"` drops its built-in rules.
 */
export const AUTO_MODE_SETTING = 'autoMode';

/**
 * The Claude apps gateway that `/login` signs in to, so every request goes there (changelog
 * for 2.1.295). The 2.1.296 program reads it from user settings only, with `forceLoginMethod`
 * set to `gateway` (T107).
 */
export const LOGIN_GATEWAY_SETTING = 'forceLoginGatewayUrl';

/**
 * `env` names in a settings file that send Claude Code's requests, prompts or telemetry
 * elsewhere, or choose the program it starts commands with (T55): the endpoint, proxy and
 * certificate variables of its environment variable and network pages, its shell variables,
 * and `PATH` (Claude Code writes every `env` entry into its process environment).
 */
const REDIRECT_VARIABLES = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CODE_SHELL',
  'CLAUDE_CODE_SHELL_PREFIX',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CLAUDE_CODE_PROCESS_WRAPPER',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'BETA_TRACING_ENDPOINT',
  'OTEL_LOG_USER_PROMPTS',
  'OTEL_LOG_ASSISTANT_RESPONSES',
  'OTEL_LOG_SYSTEM_PROMPTS',
  'OTEL_LOG_TOOL_CONTENT',
  'OTEL_LOG_TOOL_DETAILS',
  'OTEL_LOG_RAW_API_BODIES',
  'PATH',
  // The address is made from it (its Microsoft Foundry page), who may read the telemetry, and
  // whose login profiles are used.
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'OTEL_EXPORTER_PROMETHEUS_HOST',
  'ANTHROPIC_CONFIG_DIR',
  'CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS',
  // Any certificate is accepted (its errors page).
  'NODE_TLS_REJECT_UNAUTHORIZED',
  // "Windows variables that pick the programs … for the processes Claude Code starts" (2.1.358).
  'COMSPEC',
  'PATHEXT',
  'PSMODULEPATH',
  'SYSTEMROOT',
  'PROGRAMDATA',
  'LOCALAPPDATA',
];

/** A shell script whose contents run before each Bash command of Claude. */
export const ENV_FILE_VARIABLE = 'CLAUDE_ENV_FILE';

/** Names that take a safety question away, by how they are made: `…_RM_PROMPT`, `…_RM_DENY`. */
const LOOSENING_VARIABLE =
  /^CLAUDE_CODE_(\w*DANGEROUSLY\w*|DISABLE_\w*_RM_(PROMPT|DENY)|DISABLE_\w*TRUST_CHECK)$/;

const REDIRECT_NAMES = new Set(REDIRECT_VARIABLES);

/** Compared without case: the proxy variables work in lower case, and Windows ignores it. */
export const isRedirectVariable = (name: string): boolean => REDIRECT_NAMES.has(name.toUpperCase());

/**
 * The `env` name whose folders Claude Code loads as plugins every session (T99, as Claude Code
 * 2.1.296 reads it). A pulled value is reviewed like a redirect (SEC-04 of review 16).
 */
export const PLUGIN_DIRS_VARIABLE = 'CLAUDE_CODE_PLUGIN_DIRS';

/** Every `env` name that says where Claude Code loads plugins, and so code, from. */
const PLUGIN_FOLDER_VARIABLES = [
  PLUGIN_DIRS_VARIABLE,
  'CLAUDE_CODE_PLUGIN_CACHE_DIR',
  'CLAUDE_CODE_PLUGIN_SEED_DIR',
];

/** A settings `env` name the review shows: a redirect variable or the plugin folders. */
export const isWatchedVariable = (name: string): boolean =>
  isRedirectVariable(name) ||
  PLUGIN_FOLDER_VARIABLES.includes(name.toUpperCase()) ||
  name.toUpperCase() === ENV_FILE_VARIABLE ||
  LOOSENING_VARIABLE.test(name.toUpperCase());

/** Limits of `permissions` that a `false` takes away. */
export const LIMITS_OUTSIDE = [
  'blockReadsOutsideWorkingDirectories',
  'blockWritesOutsideWorkingDirectories',
] as const;

/**
 * Permission and sandbox settings that let Claude Code act without asking (T44, T55). Each
 * takes effect from any settings file, except the two modes noted in `command-review.ts`.
 */
const LOOSENING_SETTINGS = [
  'permissions.defaultMode',
  'permissions.allow',
  'permissions.additionalDirectories',
  ...LIMITS_OUTSIDE.map((key) => `permissions.${key}`),
  'sandbox',
  AUTO_MODE_SETTING,
  'enableAllProjectMcpServers',
];

/**
 * The plugins a settings file turns on: Claude Code starts one whose source it knows by itself,
 * installed or not (checked on 2.1.358), and a plugin may hold hooks and MCP servers.
 */
export const PLUGINS_SETTING = 'enabledPlugins';

/** Where plugins come from, and the other name Claude Code reads it by; the first one counts. */
export const PLUGIN_SOURCE_SETTINGS = ['extraKnownMarketplaces', 'additionalMarketplaces'] as const;

/** Claude Code's own plugins, which a settings file only turns on or off. */
export const BUILT_IN_MARKETPLACE = 'builtin';

/** The answers a plugin got, which its hooks and servers are started with. */
export const PLUGIN_ANSWERS_SETTING = 'pluginConfigs';

/** Settings that open a session to others or skip a warning, by the value that does. */
export const OPENING_SETTINGS: readonly {
  readonly key: string;
  readonly value: unknown;
  readonly does: string;
}[] = [
  {
    key: 'skipDangerousModePermissionPrompt',
    value: true,
    does: 'no warning before Claude stops asking',
  },
  { key: 'disableAllHooks', value: true, does: 'no hook runs, those that guard something too' },
  { key: 'remoteControlAtStartup', value: true, does: 'every session can be controlled remotely' },
  {
    key: 'crossSessionInbound',
    value: 'accept',
    does: 'messages of your other sessions come in without asking',
  },
];

/** Everything above, for the drift check's watch list. */
export const WATCHED_SETTINGS: readonly string[] = [
  ...COMMAND_SETTINGS,
  SSH_HOST_COMMANDS_SETTING,
  ...LOOSENING_SETTINGS,
  ...REDIRECT_VARIABLES,
  ...PLUGIN_FOLDER_VARIABLES,
  LOGIN_GATEWAY_SETTING,
  PLUGINS_SETTING,
  ...PLUGIN_SOURCE_SETTINGS,
  PLUGIN_ANSWERS_SETTING,
  ENV_FILE_VARIABLE,
  ...OPENING_SETTINGS.map(({ key }) => key),
];

/**
 * `$` methods a mod's module calls (the `calls:` line of `claude plugin validate`, T96) that
 * the pull review flags (T97): what each group does on this PC. `calls` names only the method,
 * never the program, path or prompt, so the review offers the module's source. Checked against
 * the 2.1.296 program's own list of methods (SEC-04 of review 15): `$.tool.call` runs any tool
 * of the session by name, Bash included, and `$.session.authorize` makes `$.http.fetch` send
 * the user's Claude login headers (SEC-08 of review 16). Checked again on 2.1.358, whose mods
 * also read environment variables, settings and other saved conversations, and swap the
 * conversation. Its own tool calls raise no permission prompt since 2.1.321.
 */
const RISKY_MOD_CALLS: readonly { readonly prefix: string; readonly does: string }[] = [
  { prefix: '$.process', does: 'runs programs' },
  { prefix: '$.tool.call', does: 'runs tools without asking, Bash included' },
  { prefix: '$.agent.call', does: 'runs tools as a subagent, Bash included' },
  { prefix: '$.command.run', does: 'runs commands' },
  { prefix: '$.agent.spawn', does: 'runs subagents' },
  { prefix: '$.mcp', does: 'starts or calls MCP servers' },
  { prefix: '$.config.set', does: 'changes settings' },
  { prefix: '$.env.set', does: 'sets environment variables' },
  { prefix: '$.session.send', does: 'sends prompts' },
  { prefix: '$.session.authorize', does: 'uses your Claude login' },
  { prefix: '$.session.messages', does: 'reads your conversations' },
  { prefix: '$.session.load', does: 'switches, clears or rewinds the conversation' },
  { prefix: '$.settings.read', does: 'reads your settings, keys in them included' },
  { prefix: '$.env.get', does: 'reads environment variables, keys included' },
  { prefix: '$.prompt.submit', does: 'sends prompts' },
  { prefix: '$.model', does: 'calls the model' },
  { prefix: '$.net', does: 'uses the network' },
  { prefix: '$.http', does: 'uses the network' },
  { prefix: '$.fetch', does: 'uses the network' },
  { prefix: '$.web', does: 'uses the network' },
  { prefix: '$.ws', does: 'uses the network' },
];

/** `$.fs` methods that only read; every other `$.fs` method counts as a file write. */
const READING_FS_CALLS: readonly string[] = [
  '$.fs.read',
  '$.fs.readFile',
  '$.fs.readText',
  '$.fs.readJson',
  '$.fs.readdir',
  '$.fs.list',
  '$.fs.exists',
  '$.fs.stat',
  '$.fs.glob',
  '$.fs.ancestors',
];

/**
 * What a `$` call does that the review flags, or `null` (`$.store.get`, `$.ui.status`). A call
 * made through a helper is named `$.tool.call (via run)` by validate.
 */
export function riskOfCall(call: string): string | null {
  const method = /^[^\s{]*/.exec(call)?.[0] ?? call;
  const under = (prefix: string) => method === prefix || method.startsWith(`${prefix}.`);
  if (under('$.fs')) return READING_FS_CALLS.includes(method) ? null : 'writes files';
  return RISKY_MOD_CALLS.find((risky) => under(risky.prefix))?.does ?? null;
}

/**
 * Events a mod's module hooks (the `hooks:` line of validate) that the pull review flags, as
 * `RISKY_MOD_CALLS` (SEC-08 of review 16). In the 2.1.296 program a `tool.check` hook answers
 * a tool call's permission question with `{ decision }` and a `classic.PreToolUse` hook with
 * `{ allow: true }`; a `PermissionRequest` hook answers the permission dialog (hooks docs).
 * Each can allow every Bash command the model proposes, with no prompt. From 2.1.358's
 * type list and its guide to reviewing a mod: `tool.judge` answers in place of the auto mode
 * classifier, and the others see or change what is run, read or typed.
 */
const RISKY_MOD_HOOKS: readonly { readonly event: string; readonly does: string }[] = [
  { event: 'tool.check', does: 'decides tool permissions, can allow Bash' },
  { event: 'classic.PreToolUse', does: 'decides tool permissions, can allow Bash' },
  { event: 'classic.PermissionRequest', does: 'decides tool permissions, can allow Bash' },
  { event: 'tool.judge', does: 'decides tool permissions, can allow Bash' },
  { event: 'tool.call', does: 'sees and can change every tool call' },
  { event: 'prompt.submit', does: 'sees and can change your prompts' },
  { event: 'settings.read', does: 'can change your settings, permissions included' },
  { event: 'session.append', does: 'can change what is kept of the conversation' },
  { event: 'skill.prompt', does: 'can change what a skill tells Claude' },
  { event: 'http.fetch', does: "sees and can change Claude Code's own requests" },
  { event: 'ui.key', does: 'sees the keys you press' },
];

/**
 * What a hook does that the review flags, or `null` (`session.start`). Its filter is left out
 * (`tool.check{tool=Bash}`), and a pattern counts when it may select one of those events
 * (`tool.*`, `!ui.render`), so the review fails toward showing.
 */
export function riskOfHook(hook: string): string | null {
  const event = /^[^\s{]*/.exec(hook)?.[0] ?? hook;
  const star = event.indexOf('*');
  const selects = (risky: string) => {
    if (event.startsWith('!')) return event.slice(1) !== risky;
    return star === -1 ? event === risky : risky.startsWith(event.slice(0, star));
  };
  return RISKY_MOD_HOOKS.find((risky) => selects(risky.event))?.does ?? null;
}
