import { isOrderedBy } from '@agentnomad/core';

import { isJsonObject } from '../../system/json.ts';
import type { CollectedFile, ItemGroup, SetupItem, SetupItems } from '../adapter.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { byLabel, ItemBuilder, parsed, partOf, withoutExtension } from '../shared/item-builder.ts';
import { byDate, CHATS_GROUP } from '../shared/saved-chats.ts';
import { chatIdOf, chatItem } from './chats.ts';
import {
  CLI_CONFIG_PATH,
  CONFIG_PATHS,
  isPluginSwitch,
  mcpServersIn,
  PLUGIN_KEYS,
  pluginPackage,
} from './opencode-config.ts';
import { isNamed, pointedToBy } from './named-files.ts';
import { OPENCODE_PATHS } from './opencode-paths.data.ts';
import { isSetupPath } from './restore-rules.ts';

/*
 * An OpenCode setup as single things, under the same groups as a Claude Code one, so the list and
 * `--only skills` mean the same for both.
 */

const GROUPS = {
  basics: { id: 'basics', label: 'Basics' },
  skills: { id: 'skills', label: 'Skills & agents' },
  plugins: { id: 'plugins', label: 'Plugins' },
  look: { id: 'look', label: 'Look & style' },
  tools: { id: 'tools', label: 'Tools (MCP servers)' },
  chats: { id: CHATS_GROUP, label: 'Chats (private; pick the ones you want)', optIn: true },
} as const satisfies Record<string, ItemGroup>;

type GroupId = keyof typeof GROUPS;
type Builder = ItemBuilder<GroupId>;

/** `['a', 'b'], 1` → `{ a: { b: 1 } }`. */
const nested = (path: readonly string[], value: unknown): Record<string, unknown> => {
  const [first = '', ...rest] = path;
  return Object.fromEntries([[first, rest.length === 0 ? value : nested(rest, value)]]);
};

/** The schema line of a settings file goes with every part of it, so it is no thing to choose. */
const SCHEMA_KEY = '$schema';

/** Named definitions, each a thing beside the files of its folder. */
const DEFINITIONS: Readonly<Record<string, { readonly folder: string; readonly what: string }>> = {
  agents: { folder: 'agents', what: ' (agent)' },
  agent: { folder: 'agents', what: ' (agent)' },
  mode: { folder: 'agents', what: ' (agent)' },
  commands: { folder: 'commands', what: ' (command)' },
  command: { folder: 'commands', what: ' (command)' },
};

/** Keys of `cli.json` that are no matter of looks. */
const CLI_BASICS: ReadonlySet<string> = new Set(['keybinds', 'leader', 'prompt', 'terminal']);

function addPlugins(key: string, list: unknown[], part: PartOf, to: Builder): void {
  // Switches (`-name`, `*`) count in their order, so such a list is one thing.
  if (list.some(isPluginSwitch)) {
    to.add(
      'plugins/list',
      'plugins',
      'The plugin list, with what it turns off',
      part({ [key]: list }),
    );
    return;
  }
  for (const each of list) {
    const name = pluginPackage(each) ?? JSON.stringify(each);
    to.add(`plugins/${name}`, 'plugins', name, part({ [key]: [each] }));
  }
}

type PartOf = (value: Record<string, unknown>) => CollectedFile;

function splitConfig(file: CollectedFile, to: Builder): void {
  const config = parsed(file);
  const keys = Object.keys(config ?? {}).filter((key) => key !== SCHEMA_KEY);
  if (config === null || keys.length === 0) {
    to.add(`settings/${file.path}`, 'basics', `${file.path} (as it is)`, file);
    return;
  }
  const schema = config[SCHEMA_KEY];
  const part: PartOf = (value) =>
    partOf(file, { ...(schema !== undefined && { [SCHEMA_KEY]: schema }), ...value });
  const terminal = file.path === CLI_CONFIG_PATH;

  for (const key of keys) {
    const value = config[key];
    const definition = terminal ? undefined : DEFINITIONS[key];
    if (
      (PLUGIN_KEYS as readonly string[]).includes(key) &&
      Array.isArray(value) &&
      value.length > 0
    ) {
      addPlugins(key, value as unknown[], part, to);
    } else if (key === 'mcp' && !terminal && isJsonObject(value)) {
      const servers = mcpServersIn({ mcp: value });
      for (const { name, path, server } of servers) {
        to.add(`mcp/${name}`, 'tools', name, part(nested(path, server)));
      }
      if (value['timeout'] !== undefined || servers.length === 0) {
        const rest = Object.fromEntries(
          Object.entries(value).filter(
            ([name]) => name === 'timeout' || (servers.length === 0 && name === 'servers'),
          ),
        );
        to.add('settings/mcp', 'tools', 'MCP settings', part({ mcp: rest }));
      }
    } else if (definition && isJsonObject(value) && Object.keys(value).length > 0) {
      for (const [name, each] of Object.entries(value)) {
        to.add(
          `${definition.folder}/${name}`,
          'skills',
          `${name}${definition.what}`,
          part({ [key]: { [name]: each } }),
        );
      }
    } else if (terminal) {
      const looks = !CLI_BASICS.has(key);
      to.add(
        `terminal/${key}`,
        looks ? 'look' : 'basics',
        `${key} (terminal)`,
        part({ [key]: value }),
      );
    } else {
      to.add(`settings/${key}`, 'basics', key, part({ [key]: value }));
    }
  }
}

/** Folders whose every entry is one thing; version 1's names go under the ones of today. */
const ENTRY_FOLDERS: Readonly<
  Record<string, { readonly id: string; readonly group: GroupId; readonly what: string }>
> = {
  agents: { id: 'agents', group: 'skills', what: ' (agent)' },
  agent: { id: 'agents', group: 'skills', what: ' (agent)' },
  modes: { id: 'modes', group: 'skills', what: ' (agent)' },
  mode: { id: 'modes', group: 'skills', what: ' (agent)' },
  commands: { id: 'commands', group: 'skills', what: ' (command)' },
  command: { id: 'commands', group: 'skills', what: ' (command)' },
  skills: { id: 'skills', group: 'skills', what: '' },
  skill: { id: 'skills', group: 'skills', what: '' },
  plugins: { id: 'local-plugins', group: 'plugins', what: ' (local plugin)' },
  plugin: { id: 'local-plugins', group: 'plugins', what: ' (local plugin)' },
  tools: { id: 'local-tools', group: 'plugins', what: ' (local tool)' },
  tool: { id: 'local-tools', group: 'plugins', what: ' (local tool)' },
  themes: { id: 'themes', group: 'look', what: ' (theme)' },
};

const SHARED_SKILLS = `${OPENCODE_PATHS.sharedSkills}/`;

function addFile(file: CollectedFile, to: Builder): void {
  const { path } = file;
  const fromHome = path.startsWith(HOME_PREFIX) ? path.slice(HOME_PREFIX.length) : path;
  if (fromHome.startsWith(SHARED_SKILLS)) {
    const [skill = ''] = fromHome.slice(SHARED_SKILLS.length).split('/');
    const label = `${withoutExtension(skill)} (shared skill)`;
    to.add(`shared-skills/${skill}`, 'skills', label, file);
    return;
  }
  const inside = path.startsWith('.opencode/') ? path.slice('.opencode/'.length) : path;
  const [folder = '', name = ''] = inside.split('/');
  const entry = name === '' ? undefined : ENTRY_FOLDERS[folder];
  if (entry !== undefined) {
    // An agent or command keeps its folders in its name: `team/reviewer`.
    const whole = entry.id === 'agents' || entry.id === 'commands' || entry.id === 'modes';
    const rest = whole ? inside.slice(folder.length + 1) : name;
    to.add(`${entry.id}/${rest}`, entry.group, `${withoutExtension(rest)}${entry.what}`, file);
  } else if (path === 'AGENTS.md') {
    to.add('instructions/AGENTS.md', 'basics', 'AGENTS.md (instructions)', file);
  } else {
    // Anything these rules do not know, e.g. saved by a newer agentnomad: listed by its path.
    to.add(`files/${path}`, 'basics', path, file);
  }
}

/** Stand-ins for the folders of a PC, to resolve settings in their portable form. */
const HOME = '/home-folder';
const PLACES = { homedir: HOME, baseDir: `${HOME}/.config/opencode`, platform: 'linux' } as const;

/** Settings with `{{HOME}}` and Windows separators as paths of the stand-in PC. */
const onStandIn = (file: CollectedFile): CollectedFile => ({
  ...file,
  content: new TextEncoder().encode(
    new TextDecoder().decode(file.content).replaceAll('{{HOME}}', HOME).replaceAll('\\\\', '/'),
  ),
});

/**
 * Gives each thing the files its own settings name (a plugin its folder, `instructions` its
 * documents), so one never travels without the other. Returns the files no thing names.
 */
function withNamedFiles(
  things: readonly SetupItem[],
  elsewhere: readonly CollectedFile[],
): { readonly things: SetupItem[]; readonly rest: CollectedFile[] } {
  if (elsewhere.length === 0) return { things: [...things], rest: [] };
  const paths = elsewhere.map((file) => file.path);
  const taken = new Set<string>();
  const withFiles = things.map((thing) => {
    const settings = thing.files.map(onStandIn);
    const rules = [
      pointedToBy({ kind: 'global' }, settings, PLACES),
      pointedToBy({ kind: 'project', projectDir: PLACES.baseDir }, settings, PLACES),
    ].map((pointed) => isNamed(pointed, paths));
    const named = elsewhere.filter((file) => rules.some((names) => names(file.path)));
    for (const file of named) taken.add(file.path);
    return named.length === 0 ? thing : { ...thing, files: [...thing.files, ...named] };
  });
  return { things: withFiles, rest: elsewhere.filter((file) => !taken.has(file.path)) };
}

/** How an OpenCode setup splits into things; every file goes to at least one. */
export const OPENCODE_ITEMS: SetupItems = {
  groups: Object.values(GROUPS),
  orderCounts: isOrderedBy(OPENCODE_PATHS.wholeSettings),
  split(files) {
    const to: Builder = new ItemBuilder();
    const chats: SetupItem[] = [];
    const elsewhere: CollectedFile[] = [];
    for (const file of files) {
      const chat = chatIdOf(file.path);
      if (chat !== null) chats.push(chatItem(chat, file));
      else if (CONFIG_PATHS.has(file.path) || file.path === CLI_CONFIG_PATH) splitConfig(file, to);
      else if (isSetupPath('global', file.path) || isSetupPath('project', file.path)) {
        addFile(file, to);
      } else elsewhere.push(file);
    }
    const { things, rest } = withNamedFiles(to.items(), elsewhere);
    const others: Builder = new ItemBuilder();
    for (const file of rest) addFile(file, others);
    return [...[...things, ...others.items()].sort(byLabel), ...chats.sort(byDate)];
  },
};
