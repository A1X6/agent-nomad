/**
 * Reading Claude Code settings and command lines: the commands a `settings.json` runs and
 * the words and program of a command. Pure text rules, no file access (SOLID-05).
 */
import * as z from 'zod';

import {
  isJsonObject,
  JsonObjectSchema,
  parseJsonWith,
  strings,
  valueOrNull,
} from '../../system/json.ts';
import {
  COMMAND_SETTINGS,
  ENV_FILE_VARIABLE,
  SSH_HOST_COMMANDS_SETTING,
} from './reviewed-settings.ts';
import { commandWords } from '../shared/command-words.ts';
import { PACKAGE_RUNNERS, RUNTIME_COMMANDS } from './global-paths.ts';

const HookSchema = z.looseObject({
  type: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  if: z.unknown().optional(),
  headers: z.unknown().optional(),
  allowedEnvVars: z.unknown().optional(),
});
const HookCommandSchema = z.looseObject({ command: z.string().optional() });
const HookGroupSchema = z.looseObject({
  matcher: z.unknown().optional(),
  hooks: z.array(z.unknown()).optional(),
});

/**
 * One item of a settings `hooks` block: a hook, or a part of the block that could not be
 * read (`event` `null`: the whole block).
 */
export type HookItem =
  | {
      readonly event: string;
      /** Which tools or names it runs for, as its group says it. */
      readonly matcher: unknown;
      readonly hook: z.infer<typeof HookSchema>;
    }
  | { readonly event: string | null; readonly unreadable: unknown };

/**
 * Every hook of a settings `hooks` block, read one by one (SEC-01): an event, group or hook
 * that does not have the expected shape comes back as `unreadable` on its own and never
 * hides the others.
 */
export function hookItems(hooks: unknown): HookItem[] {
  if (hooks === undefined) return [];
  const events = JsonObjectSchema.safeParse(hooks);
  if (!events.success) return [{ event: null, unreadable: hooks }];
  const items: HookItem[] = [];
  for (const [event, groups] of Object.entries(events.data)) {
    if (!Array.isArray(groups)) {
      items.push({ event, unreadable: groups });
      continue;
    }
    for (const group of groups) {
      const parsed = HookGroupSchema.safeParse(group);
      if (!parsed.success) {
        items.push({ event, unreadable: group });
        continue;
      }
      for (const hook of parsed.data.hooks ?? []) {
        const read = HookSchema.safeParse(hook);
        items.push(
          read.success
            ? { event, matcher: parsed.data.matcher, hook: read.data }
            : { event, unreadable: hook },
        );
      }
    }
  }
  return items;
}

/** Parsed settings JSON, or `null` when the text is not a JSON object. */
export function parseSettings(settingsJson: string): Record<string, unknown> | null {
  return valueOrNull(parseJsonWith(JsonObjectSchema, settingsJson));
}

/**
 * The words a command's program gets (BUG-01). In exec form (`args` set) Claude Code starts
 * `command` with each `args` element as one word, exactly as written and with no shell; in
 * shell form the shell splits `command`.
 */
function runWords(command: string, args: readonly string[] | undefined): string[] {
  return args === undefined ? commandWords(command) : [command, ...args];
}

/**
 * A hook's command as shown (review 6 SEC-01): in exec form each `args` element quoted, so
 * `tool "a b; c"` (one word, no shell) never prints like the shell command `tool a b; c`.
 */
export function commandText(command: string, args: readonly string[] | undefined): string {
  return args === undefined
    ? command
    : [command, ...args.map((arg) => JSON.stringify(arg))].join(' ');
}

/**
 * What a hook does, as the review shows it: `how` goes beside the event's name. `null`: nothing
 * Claude Code would run. Every type of its hooks page: a command, an address, a tool of an MCP
 * server, and a question to a model whose answer decides.
 */
export function hookText(
  hook: z.infer<typeof HookSchema>,
): { readonly how: string; readonly text: string } | null {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  if (hook.command !== undefined) return { how: '', text: commandText(hook.command, hook.args) };
  if (hook.url !== undefined) {
    const headers = isJsonObject(hook.headers) ? Object.keys(hook.headers) : [];
    const variables = strings(hook.allowedEnvVars);
    const extras = [
      ...(headers.length > 0 ? [`headers: ${headers.join(', ')}`] : []),
      ...(variables.length > 0 ? [`with your ${variables.join(', ')}`] : []),
    ];
    return {
      how: ' (sends data to)',
      text: extras.length > 0 ? `${hook.url}  (${extras.join('; ')})` : hook.url,
    };
  }
  if (hook.type === 'mcp_tool') {
    return {
      how: '',
      text: `tool ${text(hook['tool'])} of the MCP server ${text(hook['server'])}`,
    };
  }
  if (hook.type === 'prompt' || hook.type === 'agent') {
    return { how: ' (asks Claude, whose answer decides)', text: text(hook['prompt']) };
  }
  return null;
}

/** A command a `settings.json` runs: as shown, and the words its program gets. */
interface SettingsCommand {
  readonly text: string;
  readonly words: string[];
}

/** The command of a setting such as `apiKeyHelper`: a text, or `{ "command": … }`. */
function commandOf(value: unknown): string | undefined {
  const nested = HookCommandSchema.safeParse(value);
  return typeof value === 'string' ? value : nested.success ? nested.data.command : undefined;
}

/** The settings with a command of their own, beside hooks and the status line, and what they run. */
export function helperCommands(
  settings: Readonly<Record<string, unknown>>,
): { readonly key: string; readonly command: string }[] {
  const hosts = settings[SSH_HOST_COMMANDS_SETTING];
  return [
    ...COMMAND_SETTINGS.map((key) => ({ key, value: settings[key] })),
    ...(Array.isArray(hosts) ? (hosts as unknown[]) : []).map((value) => ({
      key: SSH_HOST_COMMANDS_SETTING,
      value,
    })),
  ].flatMap(({ key, value }) => {
    const command = commandOf(value);
    return command === undefined ? [] : [{ key, command }];
  });
}

/**
 * Commands in a `settings.json` that run files: every hook, the status line, and the settings
 * with a command of their own (`apiKeyHelper`, `fileSuggestion`). A hook that cannot be read is
 * left out on its own (SEC-01).
 */
export function settingsCommands(settingsJson: string): SettingsCommand[] {
  const settings = parseSettings(settingsJson);
  if (settings === null) return [];
  const commands = hookItems(settings['hooks']).flatMap((item) =>
    'hook' in item && item.hook.command !== undefined
      ? [
          {
            text: commandText(item.hook.command, item.hook.args),
            words: runWords(item.hook.command, item.hook.args),
          },
        ]
      : [],
  );
  const statusLine = HookCommandSchema.safeParse(settings['statusLine']);
  if (statusLine.success && statusLine.data.command !== undefined) {
    const command = statusLine.data.command;
    commands.push({ text: command, words: commandWords(command) });
  }
  for (const { command } of helperCommands(settings)) {
    commands.push({ text: command, words: commandWords(command) });
  }
  // A path, not a command line: Claude Code runs what is in it before each Bash command.
  const env = settings['env'];
  const envFile = isJsonObject(env) ? env[ENV_FILE_VARIABLE] : undefined;
  if (typeof envFile === 'string') commands.push({ text: envFile, words: [envFile] });
  return commands;
}

/** The commands of `settingsCommands`, as the words each one's program gets. */
export function commandsInSettings(settingsJson: string): string[][] {
  return settingsCommands(settingsJson).map((command) => command.words);
}

/** `ccstatusline@2.2.22` → `ccstatusline`; `@scope/tool@1` → `@scope/tool`. */
const withoutVersion = (spec: string) => spec.replace(/(?<=.)@[^/]*$/, '');

/**
 * The program a command's words start, e.g. `ccstatusline`, or `ccstatusline` for
 * `npx -y ccstatusline@latest` (`runner`: nothing to install). `null` for a script path,
 * a shell or a runtime.
 */
export function programOf(words: readonly string[]): { name: string; runner: boolean } | null {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? '')) index += 1;
  const first = words[index];
  if (first === undefined || /[\\/]/.test(first)) return null;
  const base = first.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (PACKAGE_RUNNERS.has(base)) {
    const spec = words.slice(index + 1).find((word) => !word.startsWith('-'));
    return spec === undefined ? null : { name: withoutVersion(spec), runner: true };
  }
  if (RUNTIME_COMMANDS.has(base) || !/^[A-Za-z0-9._-]+$/.test(first)) return null;
  return { name: base, runner: false };
}

/**
 * An MCP server as shown: what runs or where it connects, plus what else it carries. Also an
 * LSP server or monitor of a plugin (SEC-02), which have a `command` and `args` too.
 */
export function describeServer(server: Record<string, unknown>): string {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const args = Array.isArray(server['args']) ? server['args'].map(text) : [];
  const main =
    text(server['url']) || [text(server['command']), ...args].filter((part) => part).join(' ');
  const extras = [
    ...(typeof server['headersHelper'] === 'string'
      ? [`runs ${server['headersHelper']} for its headers`]
      : []),
    // Names only: values may be secrets.
    ...(typeof server['env'] === 'object' && server['env'] !== null
      ? [`env: ${Object.keys(server['env']).join(', ')}`]
      : []),
    ...(typeof server['headers'] === 'object' && server['headers'] !== null
      ? [`headers: ${Object.keys(server['headers']).join(', ')}`]
      : []),
  ];
  return extras.length > 0 ? `${main}  (${extras.join('; ')})` : main;
}
