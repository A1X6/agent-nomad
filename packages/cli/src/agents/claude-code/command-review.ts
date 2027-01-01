import { sameBytes } from '@agentnomad/contracts';
import * as z from 'zod';

import { isLoaderVariable } from '../../env/loader-variables.ts';
import {
  JsonObjectSchema,
  parseJsonWith,
  strings,
  valueOrNull,
  isJsonObject,
  settingsObject,
} from '../../system/json.ts';
import type { CollectedFile, ReviewedEntry, ReviewOptions, RunnableEntry } from '../adapter.ts';
import { MCP_FILES, SETTINGS_FILES } from './env-files.ts';
import {
  canRun,
  GLOBAL_SETTINGS_FILES,
  HOME_SCRIPTS_PREFIX,
  isScript,
  TOOL_SETTINGS_BUNDLE_PATHS,
} from './global-paths.ts';
import { CLAUDE_JSON_PROJECT_BUNDLE_PATH } from './project-paths.ts';
import {
  AUTO_MODE_SETTING,
  BUILT_IN_MARKETPLACE,
  isWatchedVariable,
  LIMITS_OUTSIDE,
  LOGIN_GATEWAY_SETTING,
  OPENING_SETTINGS,
  PLUGIN_ANSWERS_SETTING,
  PLUGIN_SOURCE_SETTINGS,
  PLUGINS_SETTING,
  SSH_HOST_COMMANDS_SETTING,
} from './reviewed-settings.ts';
import { commandWords, isNamedBy, pathWords } from '../shared/command-words.ts';
import { entry, lostLimits, newOrChanged, slashes, stable, unreadable } from '../shared/review.ts';
import {
  folderOf,
  hooksJsonIn,
  isSkillText,
  markdownIdentity,
  runnableInMarkdown,
  SKILL_FOLDER,
} from './runnable-markdown.ts';
import {
  commandsInSettings,
  commandText,
  describeServer,
  helperCommands,
  hookItems,
  hookText,
} from './settings-commands.ts';

/*
 * Things in a Claude Code setup that run programs on this PC (T34, T44), as Claude Code's
 * docs describe them: hooks, the status line, settings that run a command, loader
 * environment variables, MCP servers, and skill, command and subagent files with commands
 * that run by themselves. Pull shows the new or changed ones and asks before writing them;
 * it reaches this review through the restorer (T61).
 */

/**
 * `permissions.defaultMode` values that let Claude act without asking (T56, Claude Code's
 * settings reference). `auto` and `bypassPermissions` take effect only from user settings;
 * `acceptEdits` from any settings file. `default`, `manual`, `plan` and `dontAsk` ask or deny.
 */
const LOOSENING_MODES: Readonly<
  Record<string, { readonly note: string; readonly userOnly: boolean } | undefined>
> = {
  bypassPermissions: { note: 'Claude asks nothing', userOnly: true },
  auto: { note: 'Claude acts without asking; a classifier checks its actions', userOnly: true },
  acceptEdits: {
    note: 'Claude edits files and runs mkdir, mv and the like without asking',
    userOnly: false,
  },
};

/**
 * Labels that many entries share (each hook, allow rule or directory is one entry): a new
 * one beside others is new, never a change of the others.
 */
const LIST_LABELS =
  /^(hook |setting (permissions\.(allow|additionalDirectories)|sshHostCommands)$|approved \.mcp\.json server$|built-in MCP server turned on$)/;

/** The dev servers the desktop app starts for a project; the file may hold comments. */
const DEV_SERVERS = '.claude/launch.json';

const Command = z.looseObject({ command: z.string().optional() });

const parse = (file: CollectedFile) => valueOrNull(parseJsonWith(JsonObjectSchema, file.content));

/** The settings files among `files` that Claude Code cannot read, so nothing in them counts. */
export const unreadableSettings = (files: readonly CollectedFile[]): string[] =>
  files
    .filter(
      (file) =>
        SETTINGS_FILES.has(file.path) &&
        new TextDecoder().decode(file.content).trim() !== '' &&
        parse(file) === null,
    )
    .map((file) => file.path);

/** Where plugins come from, as shown: its address or folder, and the command it runs to sign in. */
function describePluginSource(value: unknown): string {
  const source = isJsonObject(value) ? value['source'] : undefined;
  if (!isJsonObject(source)) return stable(value);
  const place = ['repo', 'url', 'path', 'package', 'hostPattern'].flatMap((key) =>
    typeof source[key] === 'string' ? [source[key]] : [],
  )[0];
  const helper = source['headersHelper'];
  return [
    place ?? stable(source),
    ...(typeof helper === 'string' ? [`(runs ${helper} for its headers)`] : []),
  ].join('  ');
}

/** The plugins a settings file turns on, and where it says plugins come from. */
function pluginEntries(file: CollectedFile, json: Record<string, unknown>): RunnableEntry[] {
  const plugins = json[PLUGINS_SETTING];
  const sourcesKey = PLUGIN_SOURCE_SETTINGS.find((key) => json[key] !== undefined);
  const sources = sourcesKey === undefined ? undefined : json[sourcesKey];
  /** One entry each; a block that is not one is shown as unreadable, never left out. */
  const each = (
    label: string,
    block: unknown,
    describe: (name: string, value: unknown) => RunnableEntry[],
  ) => {
    if (block === undefined) return [];
    if (!isJsonObject(block)) return [unreadable(file.path, label, block)];
    return Object.entries(block).flatMap(([name, value]) => describe(name, value));
  };
  return [
    ...each('plugins', plugins, (id, value) =>
      value === false || id.endsWith(`@${BUILT_IN_MARKETPLACE}`)
        ? []
        : [
            entry(
              file.path,
              `plugin ${id}`,
              'may add hooks, MCP servers and skills',
              stable(value),
            ),
          ],
    ),
    // Read from user settings only.
    ...each(
      'plugin settings',
      GLOBAL_SETTINGS_FILES.includes(file.path) ? json[PLUGIN_ANSWERS_SETTING] : undefined,
      (id, value) =>
        id.endsWith(`@${BUILT_IN_MARKETPLACE}`)
          ? []
          : [
              entry(
                file.path,
                `settings of the plugin ${id}`,
                stable(value),
                slashes(stable(value)),
              ),
            ],
    ),
    ...each('plugin sources', sources, (name, value) => [
      entry(
        file.path,
        `plugin source ${name}`,
        describePluginSource(value),
        slashes(stable(value)),
      ),
    ]),
  ];
}

function settingsEntries(file: CollectedFile, json: Record<string, unknown>): RunnableEntry[] {
  const entries: RunnableEntry[] = [...pluginEntries(file, json)];
  // One hook at a time: a malformed one is shown as unreadable and hides no other (SEC-01).
  for (const item of hookItems(json['hooks'])) {
    if (!('hook' in item)) {
      const label = item.event === null ? 'hooks' : `hook ${item.event}`;
      entries.push(unreadable(file.path, label, item.unreadable));
      continue;
    }
    const { event, hook, matcher } = item;
    const shown = hookText(hook);
    // When it runs counts too: one that now runs for every tool is another hook.
    // None, an empty one and `*` are all "every time" (hooks docs).
    const isAlways = matcher === undefined || matcher === null || matcher === '' || matcher === '*';
    const when = stable({ matcher: isAlways ? null : matcher, if: hook.if ?? null });
    if (hook.command !== undefined) {
      const command = commandText(hook.command, hook.args);
      // Exec form is compared by its words (review 6 SEC-01): moving a text between one
      // argument (data) and a shell command line (run) is a change, even when they read alike.
      // The prefixes keep the two apart even for a shell command that is that JSON text.
      const identity =
        hook.args === undefined
          ? `shell ${slashes(command)}`
          : `exec ${stable({ command: slashes(hook.command), args: hook.args.map(slashes) })}`;
      entries.push(entry(file.path, `hook ${event}`, command, `${when} ${identity}`));
    } else if (shown !== null) {
      entries.push(
        entry(
          file.path,
          `hook ${event}${shown.how}`,
          shown.text,
          // How long it may take changes nothing of what it does.
          slashes(`${when} ${stable({ ...hook, timeout: null, statusMessage: null })}`),
        ),
      );
    }
  }
  const statusLine = Command.safeParse(json['statusLine']);
  if (statusLine.success && statusLine.data.command !== undefined) {
    entries.push(entry(file.path, 'status line', statusLine.data.command));
  }
  for (const { key, command } of helperCommands(json)) {
    if (key !== SSH_HOST_COMMANDS_SETTING) {
      entries.push(entry(file.path, `setting ${key}`, command));
    }
  }
  // One entry each, and one that cannot be read is shown as its JSON (SEC-01).
  const hosts = json[SSH_HOST_COMMANDS_SETTING];
  for (const host of hosts === undefined ? [] : Array.isArray(hosts) ? hosts : [hosts]) {
    const read = Command.safeParse(host);
    const label = `setting ${SSH_HOST_COMMANDS_SETTING}`;
    entries.push(
      read.success && read.data.command !== undefined
        ? entry(file.path, label, read.data.command)
        : unreadable(file.path, label, host),
    );
  }
  const env = JsonObjectSchema.safeParse(json['env']);
  for (const [name, value] of Object.entries(env.success ? env.data : {})) {
    // In a settings `env` block they reach Claude Code and every hook it starts. Redirect
    // variables send its requests elsewhere or choose what it runs commands with (T55), and
    // `CLAUDE_CODE_PLUGIN_DIRS` names folders it loads as plugins (SEC-04 of review 16).
    if (isLoaderVariable(name) || isWatchedVariable(name)) {
      entries.push(entry(file.path, `setting env ${name}`, `${name}=${String(value)}`));
    }
  }
  // The gateway `/login` signs in to, from the user settings it is read from (T107). The note
  // says whether `forceLoginMethod` turns it on, so turning it on later shows as a change.
  const gateway = json[LOGIN_GATEWAY_SETTING];
  if (typeof gateway === 'string' && GLOBAL_SETTINGS_FILES.includes(file.path)) {
    const note =
      json['forceLoginMethod'] === 'gateway'
        ? 'sign-in and requests go to this Claude apps gateway'
        : 'used once forceLoginMethod is gateway';
    entries.push(entry(file.path, `setting ${LOGIN_GATEWAY_SETTING}`, `${gateway} (${note})`));
  }
  // A starting mode that lets Claude act without asking, from the files it takes effect in.
  const permissions = JsonObjectSchema.safeParse(json['permissions']);
  const mode = permissions.success ? permissions.data['defaultMode'] : undefined;
  const loosening = typeof mode === 'string' ? LOOSENING_MODES[mode] : undefined;
  if (
    loosening !== undefined &&
    (!loosening.userOnly || GLOBAL_SETTINGS_FILES.includes(file.path))
  ) {
    entries.push(
      entry(file.path, 'setting permissions.defaultMode', `${String(mode)} (${loosening.note})`),
    );
  }
  // Rules that approve tools and folders Claude may use without asking, from any settings
  // file (a project's after the folder is trusted): one entry each, so only new ones show.
  for (const key of ['allow', 'additionalDirectories']) {
    for (const rule of strings(permissions.success ? permissions.data[key] : undefined)) {
      entries.push(entry(file.path, `setting permissions.${key}`, rule));
    }
  }
  // The sandbox block as a whole: a change anywhere in it may open commands or the network.
  const sandbox = JsonObjectSchema.safeParse(json['sandbox']);
  if (sandbox.success) {
    const shown = stable(sandbox.data);
    entries.push(entry(file.path, 'setting sandbox', shown));
  }
  // The same for the auto mode rules, from the user settings they are read from.
  const autoMode = json[AUTO_MODE_SETTING];
  if (autoMode !== undefined && GLOBAL_SETTINGS_FILES.includes(file.path)) {
    const shown = stable(autoMode);
    entries.push(entry(file.path, `setting ${AUTO_MODE_SETTING}`, shown));
  }
  for (const { key, value, does } of OPENING_SETTINGS) {
    if (json[key] === value) {
      entries.push(entry(file.path, `setting ${key}`, `${String(value)} (${does})`));
    }
  }
  for (const name of strings(json['enabledMcpjsonServers'])) {
    entries.push(entry(file.path, 'approved .mcp.json server', name));
  }
  const limits = isJsonObject(json['permissions']) ? json['permissions'] : {};
  for (const key of LIMITS_OUTSIDE) {
    if (limits[key] === false) {
      entries.push(
        entry(file.path, `setting permissions.${key}`, 'false (folders outside the open one too)'),
      );
    }
  }
  if (json['enableAllProjectMcpServers'] === true) {
    entries.push(
      entry(
        file.path,
        'setting enableAllProjectMcpServers',
        "true (a project's .mcp.json servers start without asking)",
      ),
    );
  }
  return entries;
}

/**
 * The MCP servers of a file, one at a time (SEC-01): a server that is not an object, or a
 * `mcpServers` block that is not one, is shown as unreadable and hides no other server.
 */
function serverEntries(file: CollectedFile, servers: unknown): RunnableEntry[] {
  if (servers === undefined) return [];
  const all = JsonObjectSchema.safeParse(servers);
  if (!all.success) return [unreadable(file.path, 'MCP servers', servers)];
  return Object.entries(all.data).flatMap(([name, value]) => {
    const server = JsonObjectSchema.safeParse(value);
    if (!server.success) return [unreadable(file.path, `MCP server ${name}`, value)];
    const shown = describeServer(server.data);
    return shown === ''
      ? []
      : [entry(file.path, `MCP server ${name}`, shown, slashes(stable(server.data)))];
  });
}

/** The dev servers of `launch.json`: `runtimeExecutable` with its arguments, or a Node `program`. */
function devServerEntries(file: CollectedFile): RunnableEntry[] {
  const configurations = settingsObject(file.content)?.['configurations'];
  if (!Array.isArray(configurations)) {
    return [unreadable(file.path, 'dev servers', new TextDecoder().decode(file.content))];
  }
  return (configurations as unknown[]).map((server) => {
    if (!isJsonObject(server)) return unreadable(file.path, 'dev server', server);
    const text = (key: string) => (typeof server[key] === 'string' ? server[key] : '');
    const command = [
      text('runtimeExecutable') || 'node',
      ...strings(server['runtimeArgs']),
      text('program'),
      ...strings(server['args']),
    ];
    const env = isJsonObject(server['env']) ? Object.keys(server['env']) : [];
    const shown = [
      command.filter((word) => word !== '').join(' '),
      ...(env.length > 0 ? [`(env: ${env.join(', ')})`] : []),
    ].join('  ');
    return entry(file.path, `dev server ${text('name')}`.trim(), shown, slashes(stable(server)));
  });
}

/**
 * Everything in these files that runs programs: plugins and where they come from, hooks (commands
 * and addresses they send to), the status line, command settings, loader variables in `env`,
 * permission settings that stop Claude Code asking, MCP servers (the whole definition is
 * compared), and skill, command and subagent files with commands that run by themselves.
 */
function runnableEntries(files: readonly CollectedFile[]): RunnableEntry[] {
  const entries: RunnableEntry[] = [];
  for (const file of files) {
    if (isSkillText(file)) {
      const text = new TextDecoder().decode(file.content);
      const found = runnableInMarkdown(text);
      const kind = /(skills|commands|agents)\//.exec(file.path)?.[1] ?? 'skills';
      const label = { skills: 'skill', commands: 'command', agents: 'subagent' }[kind] ?? 'skill';
      if (found.length > 0) {
        entries.push(
          entry(
            file.path,
            `${label} ${file.path}`,
            found.join(', '),
            markdownIdentity(text, found),
          ),
        );
      }
      continue;
    }
    if (file.path === DEV_SERVERS) {
      entries.push(...devServerEntries(file));
      continue;
    }
    if (!SETTINGS_FILES.has(file.path) && !MCP_FILES.has(file.path)) continue;
    const json = parse(file);
    if (json === null) {
      // Claude Code takes nothing from it, until someone repairs it.
      const text = new TextDecoder().decode(file.content).trim();
      if (text !== '') entries.push(unreadable(file.path, 'settings', text));
      continue;
    }
    if (SETTINGS_FILES.has(file.path)) entries.push(...settingsEntries(file, json));
    entries.push(...serverEntries(file, json['mcpServers']));
    // A project's approvals in ~/.claude.json (T109): each starts that .mcp.json server
    // without asking, as enableAllProjectMcpServers does for all of them.
    const approved =
      file.path === CLAUDE_JSON_PROJECT_BUNDLE_PATH ? json['enabledMcpjsonServers'] : [];
    for (const name of strings(approved)) {
      entries.push(entry(file.path, 'approved .mcp.json server', name));
    }
    // Servers of Claude Code itself that are off until the user turns them on (`computer-use`).
    const turnedOn = file.path === CLAUDE_JSON_PROJECT_BUNDLE_PATH ? json['enabledMcpServers'] : [];
    for (const name of strings(turnedOn)) {
      entries.push(entry(file.path, 'built-in MCP server turned on', name));
    }
  }
  return entries;
}

/**
 * A file that can run as a program when a command names it (T55): a script extension, no
 * extension at all (`bin/run`), the executable bit, or a `#!` first line. A data file that a
 * command only reads (`jq … config.json`) is not one.
 */
const isProgram = (file: CollectedFile) => canRun(file) || !/\.[^./]+$/.test(file.path);

/**
 * Incoming script files that a command runs, matched by path: the command names the
 * script's path within the base folder, the project or (for `.agentnomad/home/...`) the home
 * folder, e.g. `…/.claude/hooks/check.sh` runs `hooks/check.sh`. Commands come from the
 * incoming setup and from this PC's own (T44: a hook already here runs a changed script
 * too), and scripts next to a run script count as well (a helper it loads). A named file
 * counts whatever its name when it can run as a program (T55: `skills/tool/bin/run`). A path
 * counts wherever a command names it: inside a quoted command line, or next to shell
 * punctuation (SEC-01).
 */
function scriptsRun(incoming: readonly CollectedFile[], runs: readonly (readonly string[])[]) {
  const words = runs.flatMap((run) => pathWords(run).map(slashes));
  const relativeOf = (path: string) =>
    path.startsWith(HOME_SCRIPTS_PREFIX) ? path.slice(HOME_SCRIPTS_PREFIX.length) : path;
  const run = new Set(
    incoming.filter((file) => {
      if (!isProgram(file)) return false;
      const relative = relativeOf(file.path);
      return isNamedBy(words, relative.replace(/^\.claude\//, ''));
    }),
  );
  const folders = new Set([...run].map((file) => folderOf(file.path)).filter((folder) => folder));
  return incoming.filter(
    (file) => run.has(file) || (isScript(file.path) && folders.has(folderOf(file.path))),
  );
}

/** What a settings file denies or asks about, which a merge puts together, and its hooks. */
function deniedIn(file: CollectedFile) {
  const json = SETTINGS_FILES.has(file.path) ? parse(file) : null;
  const permissions = isJsonObject(json?.['permissions']) ? json['permissions'] : {};
  const limits = ['deny', 'ask'].flatMap((effect) =>
    strings(permissions[effect]).map((rule) => ({
      setting: 'permissions',
      text: `${effect} ${rule}`,
    })),
  );
  // A sandbox that is there in any form is shown as a change of it.
  if (json?.['sandbox'] !== undefined) limits.push({ setting: 'settings', text: 'sandbox' });
  // A merge replaces the hooks of an event, so one that only this PC has goes.
  const hooks = isJsonObject(json?.['hooks']) ? json['hooks'] : {};
  for (const item of hookItems(hooks)) {
    const shown = 'hook' in item ? hookText(item.hook) : null;
    if (shown !== null) limits.push({ setting: `hooks ${item.event ?? ''}`, text: shown.text });
  }
  return { has: new Set(Object.keys(hooks).map((event) => `hooks ${event}`)), limits };
}

/**
 * The incoming entries that are not already on this PC exactly as they are: new ones, ones
 * whose definition changed, scripts that commands run whose content is new or changed here
 * (T38: a changed `check.sh` behind an unchanged hook command is shown too), and tool
 * settings that can hold commands. Unchanged ones are not asked about.
 */
export function reviewRunnable(
  incoming: readonly CollectedFile[],
  current: readonly CollectedFile[],
  { replaces, merged = incoming }: ReviewOptions = { replaces: false },
): ReviewedEntry[] {
  const here = runnableEntries(current);
  const entries = runnableEntries(merged);
  const commands = newOrChanged(entries, here, (label) => LIST_LABELS.test(label));
  const currentByPath = new Map(current.map((file) => [file.path, file]));

  const changeOf = (file: CollectedFile) => {
    const existing = currentByPath.get(file.path);
    if (existing && sameBytes(existing.content, file.content)) return null;
    return existing ? ('changed' as const) : ('new' as const);
  };
  // What every entry shows, and the words hooks and the status line really run with: an
  // exec-form hook's `args` element may hold spaces (BUG-01).
  const settingsRuns = [...incoming, ...current].flatMap((file) => {
    const text = new TextDecoder().decode(file.content);
    if (SETTINGS_FILES.has(file.path)) return commandsInSettings(text);
    // Each on its own: what is shown of a skill is one line for all of them.
    const folder = folderOf(file.path).replace(/\/$/, '');
    return isSkillText(file)
      ? [
          ...commandsInSettings(hooksJsonIn(file) ?? '{}'),
          ...runnableInMarkdown(text).map((each) =>
            commandWords(each.replace(SKILL_FOLDER, () => folder)),
          ),
        ]
      : [];
  });
  const scripts: ReviewedEntry[] = scriptsRun(incoming, [
    ...[...entries, ...here].map((item) =>
      commandWords(
        item.command.replace(SKILL_FOLDER, () => folderOf(item.file).replace(/\/$/, '')),
      ),
    ),
    ...settingsRuns,
  ]).flatMap((file) => {
    const change = changeOf(file);
    if (change === null) return [];
    const shown = file.path.startsWith(HOME_SCRIPTS_PREFIX)
      ? `~/${file.path.slice(HOME_SCRIPTS_PREFIX.length)}`
      : file.path;
    return [{ ...entry(file.path, 'script', shown), change }];
  });

  // Settings of status line tools can hold commands of their own (ccstatusline's Custom
  // Command widget), so a new or changed copy is shown too.
  const tools: ReviewedEntry[] = incoming
    .filter((file) => TOOL_SETTINGS_BUNDLE_PATHS.has(file.path))
    .flatMap((file) => {
      const change = changeOf(file);
      if (change === null) return [];
      const shown = `~/${file.path.slice(HOME_SCRIPTS_PREFIX.length)}`;
      return [{ ...entry(file.path, 'tool settings (can run commands)', shown), change }];
    });
  return [...commands, ...scripts, ...tools, ...lostLimits(incoming, current, deniedIn, replaces)];
}
