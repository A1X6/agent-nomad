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
  ...OPENCODE_PATHS.project.files.map((name) => `.opencode/${name}`),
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

/** `{file:path}` references: files whose text OpenCode puts in the settings, often keys. */
export const fileReferences = (config: Record<string, unknown>): string[] => [
  ...new Set(
    [...JSON.stringify(config).matchAll(/\{file:([^}"]+)\}/g)].map((match) => match[1] ?? ''),
  ),
];
