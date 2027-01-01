import { matchesKeys as matches, settingsText } from '@agentnomad/core';
import * as z from 'zod';

import {
  canonicalJson,
  isJsonObject,
  parseJsonWith,
  settingsObject,
  strings,
  valueOrNull,
} from '../../system/json.ts';
import type { CollectedFile } from '../adapter.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';

/*
 * Reading Codex's settings files (`config.toml`, a profile's `<name>.config.toml`, a project's
 * `.codex/config.toml`) and its `hooks.json`. Pure: no files, no questions.
 */

export const MAIN_CONFIG = 'config.toml';
const PROJECT_CONFIG = '.codex/config.toml';
const PROFILE = /^([A-Za-z0-9_-]+)\.config\.toml$/;

/** The profile a settings file is for (`review` of `review.config.toml`); `null`: it is for none. */
export const profileOf = (path: string): string | null => PROFILE.exec(path)?.[1] ?? null;

/** The settings files of the global setup, which Codex itself writes to as well. */
export const isGlobalConfig = (path: string): boolean =>
  path === MAIN_CONFIG || profileOf(path) !== null;

export const isConfigPath = (path: string): boolean =>
  path === PROJECT_CONFIG || isGlobalConfig(path);

/** Files that hold only hooks. */
export const HOOKS_PATHS: ReadonlySet<string> = new Set(['hooks.json', '.codex/hooks.json']);

type Settings = Record<string, unknown>;

/** The settings in `file`, or `null` when it is no settings file or cannot be read. */
export const configIn = (file: CollectedFile): Settings | null =>
  isConfigPath(file.path) ? settingsObject(file.content, file.path) : null;

const objectIn = (value: unknown): Settings => (isJsonObject(value) ? value : {});

const { desktopApp } = DATA;

const APP_PROGRAMS = desktopApp.programs.map((pattern) => new RegExp(pattern, 'i'));
const isAppVariable = (name: string) =>
  desktopApp.variables.some((start) => name.startsWith(start));

const isAppProgram = (program: string) => APP_PROGRAMS.some((pattern) => pattern.test(program));

const PREVIOUS = '--previous-notify';
/**
 * The user's own notifier: the desktop app puts its helper in front of it, and Codex starts both
 * (`previous_notifier` in its hooks/src/legacy_notify.rs). `null`: there is none.
 */
function ownNotifier(notify: readonly string[]): readonly string[] | null {
  let argv = notify;
  while (isAppProgram(argv[0] ?? '')) {
    const [, , flag, encoded] = argv;
    if (flag !== PREVIOUS || encoded === undefined) return null;
    argv = valueOrNull(parseJsonWith(z.array(z.string()), encoded)) ?? [];
  }
  return argv.length === 0 ? null : argv;
}

/** What the ChatGPT desktop app put there for this PC: servers, plugins, programs, variables. */
function isAppOwn(path: readonly string[], value: unknown): boolean {
  const [table, name = '', key = ''] = path;
  if (table === 'notify') {
    return path.length === 1 && isAppProgram(strings(value)[0] ?? '');
  }
  if (table === 'shell_environment_policy' && name === 'set') return isAppVariable(key);
  if (path.length !== 2 || !isJsonObject(value)) return false;
  if (table === 'marketplaces') return desktopApp.marketplaces.includes(name);
  if (table === 'plugins') {
    // Turned off is the user's own choice, so that one is kept.
    const from = name.slice(name.lastIndexOf('@') + 1);
    return desktopApp.marketplaces.includes(from) && value['enabled'] !== false;
  }
  return (
    table === 'mcp_servers' &&
    desktopApp.servers.includes(name) &&
    Object.keys(objectIn(value['env'])).some(isAppVariable)
  );
}

/** A plugin source that is a folder on this PC. */
const isLocalMarketplace = (value: unknown): boolean =>
  isJsonObject(value) && value['source_type'] === 'local';

/** The user's own plugin sources that are folders, so no other PC has them. */
export const localMarketplacesIn = (config: Settings): string[] =>
  Object.entries(objectIn(config['marketplaces']))
    .filter(
      ([name, source]) => isLocalMarketplace(source) && !isAppOwn(['marketplaces', name], source),
    )
    .map(([name]) => name);

/** Whether the setting at `path` belongs to this PC only. */
const isLocal = (path: readonly string[], value: unknown): boolean =>
  DATA.localSettings.some((pattern) => matches(pattern, path)) ||
  isAppOwn(path, value) ||
  (path[0] === 'marketplaces' && path.length === 2 && isLocalMarketplace(value));

/** Settings in two: what a saved setup holds, and what stays on this PC. */
export function splitLocal(
  config: Settings,
  path: readonly string[] = [],
): { readonly shared: Settings; readonly local: Settings } {
  const shared = new Map<string, unknown>();
  const local = new Map<string, unknown>();
  for (const [key, value] of Object.entries(config)) {
    const at = [...path, key];
    if (isLocal(at, value)) {
      local.set(key, value);
      const own = at[0] === 'notify' ? ownNotifier(strings(value)) : null;
      if (own !== null) shared.set(key, own);
    } else if (!isJsonObject(value)) shared.set(key, value);
    else {
      const inside = splitLocal(value, at);
      const isEmpty = Object.keys(inside.local).length === 0;
      if (!isEmpty) local.set(key, inside.local);
      // An empty table the user wrote stays; one that held only local settings goes.
      if (isEmpty || Object.keys(inside.shared).length > 0) shared.set(key, inside.shared);
    }
  }
  return { shared: Object.fromEntries(shared), local: Object.fromEntries(local) };
}

/** Saved settings with what belongs to this PC: that counts as it is here, never mixed with a saved one. */
function withLocal(shared: Settings, local: Settings, path: readonly string[] = []): Settings {
  const joined = new Map(Object.entries(shared));
  for (const [key, value] of Object.entries(local)) {
    const at = [...path, key];
    const saved = joined.get(key);
    if (at[0] === 'notify' && saved !== undefined) {
      const [helper = '', action = 'turn-ended'] = strings(value);
      joined.set(key, [helper, action, PREVIOUS, JSON.stringify(strings(saved))]);
    } else if (!isLocal(at, value) && isJsonObject(saved) && isJsonObject(value)) {
      joined.set(key, withLocal(saved, value, at));
    } else joined.set(key, value);
  }
  return Object.fromEntries(joined);
}

const textOf = (file: CollectedFile) => new TextDecoder().decode(file.content);
const withText = (file: CollectedFile, text: string): CollectedFile => ({
  ...file,
  content: new TextEncoder().encode(text),
});

/**
 * A global settings file without what belongs to one PC, comments kept; `null` when nothing is
 * left. Any other file is as it was.
 */
export function withoutLocal(file: CollectedFile): CollectedFile | null {
  const config = isGlobalConfig(file.path) ? configIn(file) : null;
  if (config === null) return file;
  const { shared, local } = splitLocal(config);
  if (Object.keys(shared).length === 0) return null;
  if (Object.keys(local).length === 0) return file;
  return withText(file, settingsText(file.path, shared, textOf(file)));
}

/**
 * The saved `file` with the local settings of `here`, the text of the same file on this PC. Where
 * `here` holds nothing else, it goes under the saved text as it is, so the comments of both stay.
 */
export function withLocalOf(here: string, file: CollectedFile): CollectedFile {
  const [config, mine] = [configIn(file), settingsObject(here, file.path)];
  if (config === null || mine === null) return file;
  const { shared, local } = splitLocal(mine);
  if (Object.keys(local).length === 0) return file;
  const joined = withLocal(splitLocal(config).shared, local);
  if (Object.keys(shared).length === 0) {
    const both = `${textOf(file).trimEnd()}\n\n${here.trimStart()}`;
    const read = settingsObject(both, file.path);
    if (read !== null && canonicalJson(read) === canonicalJson(joined)) return withText(file, both);
  }
  return withText(file, settingsText(file.path, joined, textOf(file)));
}

/** Every value in the settings with the keys that lead to it, objects and lists too. */
export function* walkSettings(
  value: unknown,
  path: readonly string[] = [],
): Generator<{ readonly path: readonly string[]; readonly value: unknown }> {
  if (path.length > 0) yield { path, value };
  if (Array.isArray(value)) for (const each of value as unknown[]) yield* walkSettings(each, path);
  else if (isJsonObject(value)) {
    for (const [key, each] of Object.entries(value)) yield* walkSettings(each, [...path, key]);
  }
}

export const mcpServersIn = (config: Settings): [string, unknown][] =>
  Object.entries(objectIn(config['mcp_servers']));

/** One hook: when it runs and what. */
export interface Hook {
  readonly event: string;
  readonly matcher: string;
  readonly handler: Settings;
}

/** The hooks in a `hooks` table: `{ Stop: [{ matcher, hooks: [{ type, command }] }] }`. */
export const hooksIn = (hooks: unknown): Hook[] =>
  Object.entries(objectIn(hooks)).flatMap(([event, groups]) =>
    !Array.isArray(groups)
      ? []
      : (groups as unknown[]).filter(isJsonObject).flatMap((group) => {
          const matcher = typeof group['matcher'] === 'string' ? group['matcher'] : '';
          const handlers = Array.isArray(group['hooks']) ? (group['hooks'] as unknown[]) : [];
          return handlers.filter(isJsonObject).map((handler) => ({ event, matcher, handler }));
        }),
  );

/** The hooks a file of a setup holds, in either of its forms. */
export const hooksOf = (file: CollectedFile): unknown =>
  HOOKS_PATHS.has(file.path) ? settingsObject(file.content)?.['hooks'] : configIn(file)?.['hooks'];

/** Keys whose value is a command line; `command` may have its arguments beside it. */
const COMMAND_KEYS: ReadonlySet<string> = new Set([
  'command',
  'commandWindows',
  'command_windows',
  'http_headers_helper',
  'headers_helper',
  'notify',
]);

/** A program the settings start. */
export interface StartedProgram {
  /** The keys that lead to it, e.g. `['mcp_servers', 'docs', 'command']`. */
  readonly path: readonly string[];
  readonly words: readonly string[];
  /** The folder it starts in, when the settings say one. */
  readonly cwd?: string;
}

/** The words of a command line; what is in quotes is one word. */
const wordsOf = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|[^\s"']+/g)].map(
    ([all, double, single]) => double ?? single ?? all,
  );

/** Every program the settings start, wherever it is set, so a new place of one is found too. */
export function programsIn(value: unknown, path: readonly string[] = []): StartedProgram[] {
  if (Array.isArray(value)) return (value as unknown[]).flatMap((each) => programsIn(each, path));
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([key, each]) => {
    const at = [...path, key];
    if (!COMMAND_KEYS.has(key)) return programsIn(each, at);
    const from = typeof value['cwd'] === 'string' ? { cwd: value['cwd'] } : {};
    if (typeof each === 'string') {
      const args =
        key === 'command' && Array.isArray(value['args']) ? strings(value['args']) : null;
      return each.trim() === ''
        ? []
        : [{ path: at, words: args === null ? wordsOf(each) : [each, ...args], ...from }];
    }
    const words = strings(each);
    return words.length === 0 ? programsIn(each, at) : [{ path: at, words, ...from }];
  });
}

/** The programs a file of a setup starts, by its settings or its hooks. */
export const programsOf = (file: CollectedFile): StartedProgram[] =>
  HOOKS_PATHS.has(file.path)
    ? programsIn(settingsObject(file.content)?.['hooks'], ['hooks'])
    : programsIn(configIn(file) ?? {});

/** The values at a setting such as `agents.*.config_file`. */
export const valuesAt = (config: Settings, setting: string): string[] =>
  [...walkSettings(config)].flatMap(({ path, value }) =>
    typeof value === 'string' && matches(setting, path) ? [value] : [],
  );

/**
 * The environment variables the settings name: Codex takes a name (`bearer_token_env_var`), never
 * `${NAME}` inside a text (0.180.0 passes that on as it is).
 */
export function variablesIn(config: unknown): string[] {
  const found = [...walkSettings(config)].flatMap(({ path, value }) => {
    const key = path.at(-1) ?? '';
    if (typeof value === 'string') {
      return /_env_var$|^env_key$/.test(key) || path.at(-2) === 'env_http_headers' ? [value] : [];
    }
    // `source = "remote"` is a variable of another machine.
    if (key === 'env_vars' && isJsonObject(value) && value['source'] !== 'remote') {
      return strings([value['name']]);
    }
    return /(^|_)env_vars$/.test(key) ? strings(value) : [];
  });
  return [...new Set(found)];
}
