import { isJsonObject, settingsObject, strings } from '../../system/json.ts';
import type { CollectedFile } from '../adapter.ts';
import { OPENCODE_PATHS } from './opencode-paths.data.ts';

/*
 * Reading OpenCode's settings files, in its own form and in the one version 1 used, which
 * OpenCode 2 still reads (its migrate-v1 page). Pure: no files, no questions.
 */

/** The settings files by bundle path: global, a project's root and its `.opencode/`. */
export const CONFIG_PATHS: ReadonlySet<string> = new Set([
  ...OPENCODE_PATHS.project.rootFiles.filter((name) => name !== 'AGENTS.md'),
  ...OPENCODE_PATHS.project.files
    .filter((name) => name !== 'package.json')
    .map((name) => `.opencode/${name}`),
]);

/** The terminal's settings. */
export const CLI_CONFIG_PATH = 'cli.json';

/** The settings in `file`, or `null` when it is no settings file or cannot be read. */
export const configIn = (file: CollectedFile): Record<string, unknown> | null =>
  CONFIG_PATHS.has(file.path) || file.path === CLI_CONFIG_PATH
    ? settingsObject(file.content)
    : null;

const objectIn = (value: unknown): Record<string, unknown> => (isJsonObject(value) ? value : {});

/** Keys of `mcp` that are not a server's name. */
const MCP_SETTINGS: ReadonlySet<string> = new Set(['servers', 'timeout']);

/** One MCP server and the keys that lead to it: `mcp.servers.<name>`, or version 1's `mcp.<name>`. */
export interface ConfiguredServer {
  readonly name: string;
  readonly path: readonly string[];
  readonly server: unknown;
}

export function mcpServersIn(config: Record<string, unknown>): ConfiguredServer[] {
  const mcp = objectIn(config['mcp']);
  return [
    ...Object.entries(objectIn(mcp['servers'])).map(([name, server]) => ({
      name,
      path: ['mcp', 'servers', name],
      server,
    })),
    ...Object.entries(mcp)
      .filter(([name]) => !MCP_SETTINGS.has(name))
      .map(([name, server]) => ({ name, path: ['mcp', name], server })),
  ];
}

/** The `plugins` list, with version 1's `plugin`. */
export const PLUGIN_KEYS = ['plugins', 'plugin'] as const;

/** What a plugin entry loads: a package or a folder; `null` for one that is neither. */
export function pluginPackage(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  const name = isJsonObject(entry) ? entry['package'] : undefined;
  // Version 1: `[package, options]`.
  const first = Array.isArray(entry) ? (entry as unknown[])[0] : undefined;
  return typeof name === 'string' ? name : typeof first === 'string' ? first : null;
}

/** An entry that turns plugins on or off by id (`-name`, `*`, `name.*`); the order of those counts. */
export const isPluginSwitch = (entry: unknown): boolean =>
  typeof entry === 'string' && (entry.startsWith('-') || entry.includes('*'));

/** The entries of a list setting that are paths: not web addresses. */
const localPaths = (value: unknown): string[] =>
  strings(value).filter((entry) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(entry));

/** The `instructions` entries that are files or patterns. */
export const instructionPaths = (config: Record<string, unknown>): string[] =>
  localPaths(config['instructions']);

/** The `skills` entries that are folders, with version 1's `skills.paths`. */
export const skillPaths = (config: Record<string, unknown>): string[] => {
  const { skills } = config;
  return localPaths(isJsonObject(skills) ? skills['paths'] : skills);
};

/** The prompt-like settings whose `{file:}` texts are part of a setup, never keys. */
const PROMPT_KEYS: ReadonlySet<string> = new Set(['system', 'prompt', 'template']);

/** Every text in a JSON value with the key it is under. */
function* textsIn(value: unknown, key = ''): Generator<{ key: string; text: string }> {
  if (typeof value === 'string') yield { key, text: value };
  else if (Array.isArray(value)) for (const each of value as unknown[]) yield* textsIn(each, key);
  else if (isJsonObject(value)) {
    for (const [name, each] of Object.entries(value)) yield* textsIn(each, name);
  }
}

/**
 * `{file:path}` references: files whose text OpenCode puts in the settings. `isPrompt`: it is the
 * text of an agent or command; elsewhere such files often hold keys.
 */
export const fileReferences = (
  config: Record<string, unknown>,
): { readonly entry: string; readonly isPrompt: boolean }[] =>
  [...textsIn(config)].flatMap(({ key, text }) =>
    [...text.matchAll(/\{file:([^}]+)\}/g)].map((match) => ({
      entry: match[1] ?? '',
      isPrompt: PROMPT_KEYS.has(key),
    })),
  );

/** Whether a plugin or reference is a folder on this PC: a path, by how it starts. */
const isLocalPath = (entry: string) => /^(\.{0,2}[\\/]|~[\\/]|file:|[a-z]:[\\/])/i.test(entry);

/** The plugins and the packages of providers that are folders on this PC. */
export const pluginFolders = (config: Record<string, unknown>): string[] => {
  const plugins = PLUGIN_KEYS.flatMap((key) => {
    const list = config[key];
    return Array.isArray(list) ? (list as unknown[]).map(pluginPackage) : [];
  });
  const packages = ['providers', 'provider'].flatMap((key) =>
    Object.values(objectIn(config[key])).flatMap((provider) => {
      const { package: own, npm, models } = objectIn(provider);
      const ofModels = Object.values(objectIn(models)).map((model) => objectIn(model)['package']);
      return [own, npm, ...ofModels].filter((entry) => typeof entry === 'string');
    }),
  );
  return [...plugins, ...packages].filter(
    (entry): entry is string => entry !== null && isLocalPath(entry),
  );
};

/** The sound files `cli.json` names. */
export const soundFiles = (config: Record<string, unknown>): string[] =>
  Object.values(objectIn(objectIn(config['attention'])['sounds'])).filter(
    (entry) => typeof entry === 'string',
  );

/** The `references` that are folders on this PC, not repositories. */
export const localReferences = (config: Record<string, unknown>): string[] =>
  ['references', 'reference'].flatMap((key) =>
    Object.values(objectIn(config[key])).flatMap((reference) => {
      const path = isJsonObject(reference) ? reference['path'] : reference;
      return typeof path === 'string' && (isJsonObject(reference) || isLocalPath(path))
        ? [path]
        : [];
    }),
  );

/** The programs the settings start, each as its words: MCP servers, formatters and the like. */
export function programsIn(
  config: Record<string, unknown>,
): { readonly what: string; readonly words: readonly string[]; readonly cwd?: string }[] {
  const wordsOf = (item: unknown): readonly string[] => {
    const command = isJsonObject(item) ? item['command'] : undefined;
    return typeof command === 'string' ? command.split(/\s+/) : strings(command);
  };
  const named = (label: string, key: string) =>
    Object.entries(objectIn(config[key])).map(([name, item]) => ({
      what: `${label} ${name}`,
      words: wordsOf(item),
    }));
  return [
    ...mcpServersIn(config).map(({ name, server }) => ({
      what: `MCP server ${name}`,
      words: wordsOf(server),
      ...(isJsonObject(server) && typeof server['cwd'] === 'string' && { cwd: server['cwd'] }),
    })),
    ...named('formatter', 'formatter'),
    ...named('language server', 'lsp'),
    ...named('token command', 'identities'),
  ].filter(({ words }) => words.length > 0);
}
