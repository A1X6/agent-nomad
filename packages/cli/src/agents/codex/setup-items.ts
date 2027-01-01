import { isJsonObject } from '../../system/json.ts';
import type { CollectedFile, ItemGroup, SetupItem, SetupItems } from '../adapter.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { byLabel, ItemBuilder, parsed, partOf, withoutExtension } from '../shared/item-builder.ts';
import { byDate, CHATS_GROUP } from '../shared/saved-chats.ts';
import { chatIdOf, chatItem } from './chats.ts';
import { pathWords } from '../shared/command-words.ts';
import { slashes } from '../shared/review.ts';
import {
  configIn,
  HOOKS_PATHS,
  isConfigPath,
  profileOf,
  programsOf,
  valuesAt,
} from './codex-config.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';

/*
 * A Codex setup as single things, under the same groups as the other agents' setups, so the list
 * and `--only skills` mean the same for all.
 */

const GROUPS = {
  basics: { id: 'basics', label: 'Basics' },
  skills: { id: 'skills', label: 'Skills & agents' },
  plugins: { id: 'plugins', label: 'Plugins' },
  look: { id: 'look', label: 'Look & style' },
  tools: { id: 'tools', label: 'Tools (MCP servers)' },
  private: { id: 'private', label: 'Private (memory, keys)', optIn: true },
  chats: { id: CHATS_GROUP, label: 'Chats (private; pick the ones you want)', optIn: true },
} as const satisfies Record<string, ItemGroup>;

type GroupId = keyof typeof GROUPS;
type Builder = ItemBuilder<GroupId>;

/** The hooks and their scripts: one thing, as one without the other breaks. */
const HOOKS_ITEM = 'hooks';
const addHooks = (file: CollectedFile, to: Builder) => {
  to.add(HOOKS_ITEM, 'basics', 'Hooks and their scripts', file, { osSpecific: true });
};

/** Keys of `[tui]` that are no matter of looks. */
const TERMINAL_BASICS: ReadonlySet<string> = new Set(['keymap', 'presets', 'vim_mode_default']);

function splitConfig(file: CollectedFile, to: Builder): void {
  const config = parsed(file);
  if (config === null || Object.keys(config).length === 0) {
    to.add(`settings/${file.path}`, 'basics', `${file.path} (as it is)`, file);
    return;
  }
  const part = (value: Record<string, unknown>) => partOf(file, value);
  /** One thing for each entry of a table; `false`: it has none. */
  const each = (
    key: string,
    value: unknown,
    add: (name: string, only: CollectedFile, entry: unknown) => void,
  ): boolean => {
    if (!isJsonObject(value) || Object.keys(value).length === 0) return false;
    for (const [name, entry] of Object.entries(value)) {
      add(name, part({ [key]: { [name]: entry } }), entry);
    }
    return true;
  };

  for (const [key, value] of Object.entries(config)) {
    const isSplit =
      (key === 'mcp_servers' &&
        each(key, value, (name, only) => {
          to.add(`mcp/${name}`, 'tools', name, only);
        })) ||
      (key === 'plugins' &&
        each(key, value, (name, only) => {
          to.add(`plugins/${name}`, 'plugins', name, only);
          // Its source goes with it: one without the other cannot be installed.
          const from = name.slice(name.lastIndexOf('@') + 1);
          const sources = config['marketplaces'];
          if (isJsonObject(sources) && Object.hasOwn(sources, from)) {
            to.add(
              `plugins/${name}`,
              'plugins',
              name,
              part({ marketplaces: { [from]: sources[from] } }),
            );
          }
        })) ||
      (key === 'marketplaces' &&
        each(key, value, (name, only) => {
          to.add(`plugin-sources/${name}`, 'plugins', `${name} (plugin source)`, only);
        })) ||
      (key === 'agents' &&
        each(key, value, (name, only, entry) => {
          // `[agents]` holds roles by name, beside settings for all of them.
          if (isJsonObject(entry)) to.add(`agents/${name}`, 'skills', `${name} (agent)`, only);
          else to.add('settings/agents', 'basics', 'agents', only);
        })) ||
      (key === 'tui' &&
        each(key, value, (name, only) => {
          const basic = TERMINAL_BASICS.has(name);
          to.add(`terminal/${name}`, basic ? 'basics' : 'look', `${name} (terminal)`, only);
        }));
    if (isSplit) continue;
    if (key === 'default_permissions' || key === 'permissions') {
      // Codex refuses profiles without one that counts, and the name of one that is not there.
      to.add('settings/permissions', 'basics', 'permissions', part({ [key]: value }));
      continue;
    }
    const providers = config['model_providers'];
    if (key === 'model_provider' && typeof value === 'string' && isJsonObject(providers)) {
      // The same for the provider it names.
      const mine = Object.hasOwn(providers, value)
        ? { model_providers: { [value]: providers[value] } }
        : {};
      to.add(`settings/${key}`, 'basics', key, part({ [key]: value, ...mine }));
      continue;
    }
    if (key === 'hooks') addHooks(part({ [key]: value }), to);
    else
      to.add(`settings/${key}`, key === 'desktop' ? 'look' : 'basics', key, part({ [key]: value }));
  }
}

/** Folders whose every entry is one thing. */
const ENTRY_FOLDERS: Readonly<
  Record<string, { readonly id: string; readonly group: GroupId; readonly what: string }>
> = {
  skills: { id: 'skills', group: 'skills', what: '' },
  agents: { id: 'agents', group: 'skills', what: ' (agent)' },
  prompts: { id: 'prompts', group: 'skills', what: ' (prompt)' },
  rules: { id: 'rules', group: 'basics', what: ' (rules)' },
  environments: { id: 'environments', group: 'basics', what: ' (setup steps)' },
  themes: { id: 'themes', group: 'look', what: ' (theme)' },
  pets: { id: 'pets', group: 'look', what: ' (pet)' },
  avatars: { id: 'pets', group: 'look', what: ' (pet)' },
};

const SHARED_SKILLS = `${DATA.sharedSkills}/`;
const SHARED_PLUGINS = `${DATA.sharedPlugins}/`;
const shortName = (name: string) => withoutExtension(name).replace(/\.(toml|rules|tmTheme)$/i, '');

function addFile(file: CollectedFile, to: Builder): void {
  const { path } = file;
  const fromHome = path.startsWith(HOME_PREFIX) ? path.slice(HOME_PREFIX.length) : path;
  if (fromHome.startsWith(SHARED_SKILLS)) {
    const [skill = ''] = fromHome.slice(SHARED_SKILLS.length).split('/');
    to.add(`shared-skills/${skill}`, 'skills', `${shortName(skill)} (shared skill)`, file);
    return;
  }
  const inside = path.startsWith('.codex/') ? path.slice('.codex/'.length) : path;
  const [folder = '', name = ''] = inside.split('/');
  const entry = name === '' ? undefined : ENTRY_FOLDERS[folder];
  if (fromHome.startsWith(SHARED_PLUGINS) || folder === 'plugins') {
    // The list and the folders it names only work together.
    to.add('own-plugins', 'plugins', 'Your own plugins', file);
  } else if (entry !== undefined) {
    // An agent keeps its folders in its name: `team/reviewer`.
    const rest = entry.id === 'agents' ? inside.slice(folder.length + 1) : name;
    to.add(`${entry.id}/${shortName(rest)}`, entry.group, `${shortName(rest)}${entry.what}`, file);
  } else if (folder === 'hooks' || HOOKS_PATHS.has(path)) addHooks(file, to);
  else if (DATA.global.memoryFolders.includes(folder)) {
    to.add('memory/codex', 'private', 'Memory (what Codex learned)', file);
  } else if (path === 'AGENTS.md' || path === 'AGENTS.override.md') {
    to.add(`instructions/${path}`, 'basics', `${path} (instructions)`, file);
  } else {
    // A file a setting names, and anything these rules do not know: listed by its path.
    to.add(`files/${path}`, 'basics', path, file);
  }
}

/** What of a setup a thing's settings name: a script they run, or a file they read. */
function namedBy(item: SetupItem): (path: string) => boolean {
  const names = item.files.flatMap((file) => {
    const config = configIn(file) ?? {};
    return [
      ...programsOf(file).flatMap(({ words, cwd }) => [
        ...pathWords(words),
        ...(cwd === undefined ? [] : words.map((word) => `${cwd}/${word}`)),
      ]),
      ...DATA.fileSettings.flatMap(({ setting }) => valuesAt(config, setting)),
    ].map((name) => slashes(name).replace(/^\.\//, ''));
  });
  return (path) => {
    const inside = path.startsWith(HOME_PREFIX)
      ? path.slice(HOME_PREFIX.length)
      : path.replace(/^\.codex\//, '');
    return names.some((name) => name === inside || name.endsWith(`/${inside}`));
  };
}

/** How a Codex setup splits into things; every file goes to at least one. */
export const CODEX_ITEMS: SetupItems = {
  groups: Object.values(GROUPS),
  split(files) {
    const to: Builder = new ItemBuilder();
    const chats: SetupItem[] = [];
    for (const file of files) {
      const chat = chatIdOf(file.path);
      const profile = profileOf(file.path);
      if (chat !== null) chats.push(chatItem(chat, file));
      else if (profile !== null) {
        to.add(`profiles/${profile}`, 'basics', `${profile} (profile)`, file);
      } else if (isConfigPath(file.path)) splitConfig(file, to);
      else addFile(file, to);
    }
    // A file goes with the settings that name it: one without the other does not work.
    const isLoose = (item: SetupItem) => item.id.startsWith('files/');
    const all = to.items();
    const owners = all
      .filter((item) => !isLoose(item) && !item.id.startsWith('profiles/'))
      .map((item) => ({ item, names: namedBy(item) }));
    const owned = new Set<string>();
    for (const { id, files: own } of all.filter(
      (each) => isLoose(each) || /^agents\//.test(each.id),
    )) {
      for (const file of own.filter((each) => !isConfigPath(each.path))) {
        for (const { item, names } of owners.filter((each) => each.item.id !== id)) {
          if (!names(file.path)) continue;
          to.add(item.id, item.group as GroupId, item.label, file);
          if (isLoose({ ...item, id })) owned.add(id);
        }
      }
    }
    for (const id of owned) to.remove(id);
    return [...to.items().sort(byLabel), ...chats.sort(byDate)];
  },
};
