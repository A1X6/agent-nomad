import { hooksJsonIn } from './runnable-markdown.ts';
import { isJsonObject, strings } from '../../system/json.ts';
import type { CollectedFile, ItemGroup, SetupItems } from '../adapter.ts';
import { foldedName, underFolder } from '../shared/bundle-paths.ts';
import { byLabel, ItemBuilder, parsed, partOf, withoutExtension } from '../shared/item-builder.ts';
import { ACCOUNT_PLUGINS_PART } from './account-plugins.ts';
import { ACCOUNT_SKILLS_PART } from './account-skills.ts';
import { CHATS_GROUP } from '../shared/saved-chats.ts';
import { byProjectAndDate, chatItem, isChatPath } from './chats.ts';
import { CLAUDE_CODE_PATHS as DATA } from './claude-code-paths.data.ts';
import { isImportDocument } from './claude-md-imports.ts';
import {
  ACCOUNT_PLUGINS_PREFIX,
  ACCOUNT_SKILLS_PREFIX,
  canRun,
  CLAUDE_JSON_BUNDLE_PATH,
  CLAUDE_JSON_MCP_KEY,
  HOME_SCRIPTS_PREFIX,
  LOCAL_MARKETPLACES_PREFIX,
  PLUGIN_DATA_PREFIX,
  PLUGIN_DIRS_PREFIX,
  PLUGIN_STORE_PREFIX,
  PLUGIN_VERSIONS_BUNDLE_PATH,
  PLUGINS_BUNDLE_PATH,
  PROGRAMS_BUNDLE_PATH,
  TOOL_SETTINGS_BUNDLE_PATHS,
} from './global-paths.ts';
import { hookScripts, projectHookScripts } from './hook-scripts.ts';
import { helperCommands } from './settings-commands.ts';
import { PLUGIN_DATA_PART } from './plugin-data.ts';
import {
  AUTO_MEMORY_BUNDLE_PREFIX,
  CLAUDE_JSON_PROJECT_BUNDLE_PATH,
  PROJECT_SETTINGS_FILES,
} from './project-paths.ts';
import {
  BUILT_IN_MARKETPLACE,
  ENV_FILE_VARIABLE,
  PLUGIN_SOURCE_SETTINGS,
  PLUGINS_SETTING,
} from './reviewed-settings.ts';
import { SKILLS_DIR_MARKETPLACE, skillsPluginFolders } from './skills-dir-plugins.ts';

/*
 * A Claude Code setup as single things the user can add, update or remove on their own: which
 * thing each bundle file, or each part of a shared JSON file, belongs to. Pure rules on bundle
 * paths and JSON. Parts that only work together stay one thing: the hooks and the status line
 * with the scripts they run, a plugin with its on/off setting and its marketplace, and the `env`
 * setting with the plugin folders it names.
 */

const GROUPS = {
  basics: { id: 'basics', label: 'Basics' },
  skills: { id: 'skills', label: 'Skills & agents' },
  plugins: { id: 'plugins', label: 'Plugins & mods' },
  look: { id: 'look', label: 'Look & style' },
  tools: { id: 'tools', label: 'Tools (MCP servers)' },
  private: { id: 'private', label: 'Private (memory, keys, plugin data)', optIn: true },
  // Apart from the private things, so ticking that group's name never ticks every chat.
  chats: { id: CHATS_GROUP, label: 'Chats (private; pick the ones you want)', optIn: true },
} as const satisfies Record<string, ItemGroup>;

type GroupId = keyof typeof GROUPS;

/** The hooks, the status line and their scripts: one thing, as one without the other breaks. */
const HOOKS_ITEM = 'hooks';

/** Settings keys that go with the scripts they run. */
const HOOK_SETTINGS: ReadonlySet<string> = new Set(['hooks', 'statusLine', 'subagentStatusLine']);

/** Settings keys that hold one entry per plugin (`<name>@<marketplace>`). */
const PLUGIN_SETTINGS: ReadonlySet<string> = new Set([PLUGINS_SETTING, 'pluginConfigs']);
/** The settings key that holds one entry per marketplace, by either of its names. */
const isMarketplaceSetting = (key: string) => PLUGIN_SOURCE_SETTINGS.some((name) => name === key);

const LOOK_SETTINGS: ReadonlySet<string> = new Set(DATA.lookSettings);

/** `.mcp.json` approvals of a project, each a list of server names. */
const APPROVAL_KEYS = ['enabledMcpjsonServers', 'disabledMcpjsonServers'] as const;

const marketplaceOf = (pluginId: string) => pluginId.split('@')[1] ?? '';

/** What the plugin rules need of the whole setup. */
interface PluginContext {
  /** Marketplaces saved with their files: each is one thing with all its plugins. */
  readonly local: ReadonlySet<string>;
  /** Plugin ids named anywhere in the setup, to find a marketplace's plugins. */
  readonly ids: ReadonlySet<string>;
  /** The ones pull installs again; of any other id only its settings are saved. */
  readonly installed: ReadonlySet<string>;
}

/** The thing a plugin belongs to: itself, its local marketplace, or Claude Code's own ones. */
function pluginThing(id: string, context: PluginContext): { id: string; label: string } {
  const marketplace = marketplaceOf(id);
  if (marketplace === BUILT_IN_MARKETPLACE) {
    return { id: 'plugins/builtin', label: "Claude Code's own plugins (on or off)" };
  }
  // A plugin or mod in `skills/` is one thing with its folder there.
  if (marketplace === SKILLS_DIR_MARKETPLACE) {
    const name = id.split('@')[0] ?? id;
    return { id: `skills/${name}`, label: `${name} (plugin)` };
  }
  if (context.local.has(marketplace)) return marketplaceThing(marketplace);
  return { id: `plugins/${id}`, label: context.installed.has(id) ? id : `${id} (its settings)` };
}

const marketplaceThing = (name: string) => ({
  id: `marketplaces/${name}`,
  label: `${name} (marketplace)`,
});

/** The things a marketplace goes with: each of its plugins, or itself when it has none. */
function marketplaceThings(name: string, context: PluginContext) {
  const things = [...context.ids]
    .filter((id) => marketplaceOf(id) === name)
    .map((id) => pluginThing(id, context));
  return things.length === 0 ? [marketplaceThing(name)] : things;
}

/** `entry` of a saved plugin list, by its `id` or `what`. */
const entryName = (entry: unknown, key: string): string | null =>
  isJsonObject(entry) && typeof entry[key] === 'string' ? entry[key] : null;

const listIn = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** Every plugin id the setup names: its settings, its plugin list and its versions. */
function pluginContext(files: readonly CollectedFile[]): PluginContext {
  const ids = new Set<string>();
  const installed = new Set<string>();
  for (const file of files) {
    if (file.path === PLUGINS_BUNDLE_PATH) {
      const saved = parsed(file);
      for (const entry of listIn(saved?.['plugins'])) installed.add(entryName(entry, 'id') ?? '');
      for (const id of installed) ids.add(id);
      for (const entry of listIn(saved?.['skipped'])) ids.add(entryName(entry, 'what') ?? '');
    } else if (isSettingsFile(file.path)) {
      const settings = parsed(file);
      for (const key of PLUGIN_SETTINGS) {
        const byId = settings?.[key];
        if (isJsonObject(byId)) for (const id of Object.keys(byId)) ids.add(id);
      }
    }
  }
  ids.delete('');
  const local = files
    .filter((file) => file.path.startsWith(LOCAL_MARKETPLACES_PREFIX))
    .map((file) => file.path.slice(LOCAL_MARKETPLACES_PREFIX.length).replace(/\.json$/, ''));
  return { ids, installed, local: new Set(local) };
}

const isSettingsFile = (path: string) =>
  path === 'settings.json' || PROJECT_SETTINGS_FILES.includes(path);

/** `settings` for the shared file, `settings.local` for a project's personal one. */
const settingsName = (path: string) =>
  path.endsWith('settings.local.json') ? 'settings.local' : 'settings';

/** Each key of a settings file is a thing of its own, except the ones that belong together. */
function splitSettings(
  file: CollectedFile,
  context: PluginContext,
  to: ItemBuilder<GroupId>,
): void {
  const settings = parsed(file);
  const name = settingsName(file.path);
  const personal = name === 'settings.local' ? ' (settings.local.json)' : '';
  if (settings === null || Object.keys(settings).length === 0) {
    to.add(`${name}/file`, 'basics', `${file.path} (as it is)`, file);
    return;
  }
  for (const [key, value] of Object.entries(settings)) {
    const part = (inner: unknown) => partOf(file, { [key]: inner });
    if (HOOK_SETTINGS.has(key)) addHooks(part(value), to);
    else if (PLUGIN_SETTINGS.has(key) && isJsonObject(value) && Object.keys(value).length > 0) {
      for (const [id, setting] of Object.entries(value)) {
        const thing = pluginThing(id, context);
        to.add(thing.id, 'plugins', thing.label, part({ [id]: setting }));
      }
    } else if (isMarketplaceSetting(key) && isJsonObject(value) && Object.keys(value).length > 0) {
      for (const [marketplace, setting] of Object.entries(value)) {
        for (const thing of marketplaceThings(marketplace, context))
          to.add(thing.id, 'plugins', thing.label, part({ [marketplace]: setting }));
      }
    } else {
      to.add(
        `${name}/${key}`,
        LOOK_SETTINGS.has(key) ? 'look' : 'basics',
        `${key}${personal}`,
        part(value),
      );
    }
  }
}

/** Stand-ins for the folders of a PC, to resolve scripts in their portable form. */
const HOME = '/home-folder';
const PROJECT = '/project-folder';

/**
 * The scripts that a setting of its own runs (`apiKeyHelper`, `fileSuggestion`), with the things
 * those settings are, so one never travels without the other. `byHooks`: hooks or the status
 * line run it too.
 */
function helperScripts(
  files: readonly CollectedFile[],
): ReadonlyMap<string, { readonly things: Set<string>; byHooks: boolean }> {
  const found = new Map<string, { readonly things: Set<string>; byHooks: boolean }>();
  for (const file of files) {
    // A skill, command or subagent with hooks of its own.
    const own = hooksJsonIn(file);
    if (own !== null) {
      const inside = file.path.replace(/^\.claude\//, '');
      const [folder = '', name = ''] = inside.split('/');
      const text = own.replaceAll('{{HOME}}', HOME);
      for (const { bundlePath } of file.path.startsWith('.claude/')
        ? projectHookScripts(text, { projectDir: PROJECT, platform: 'linux' })
        : hookScripts(text, { homedir: HOME, baseDir: `${HOME}/.claude`, platform: 'linux' })) {
        if (bundlePath.replace(/^\.claude\//, '').startsWith(`${folder}/${name}/`)) continue;
        const known = found.get(bundlePath) ?? { things: new Set<string>(), byHooks: false };
        known.things.add(`${folder}/${name}`);
        found.set(bundlePath, known);
      }
      continue;
    }
    const settings = isSettingsFile(file.path) ? parsed(file) : null;
    if (settings === null) continue;
    const env = settings['env'];
    const helpers = new Set([
      ...helperCommands(settings).map(({ key }) => key),
      ...(isJsonObject(env) && env[ENV_FILE_VARIABLE] !== undefined ? ['env'] : []),
    ]);
    const scriptsOf = (part: Record<string, unknown>) => {
      const text = JSON.stringify(part).replaceAll('{{HOME}}', HOME);
      return file.path.startsWith('.claude/')
        ? projectHookScripts(text, { projectDir: PROJECT, platform: 'linux' })
        : hookScripts(text, { homedir: HOME, baseDir: `${HOME}/.claude`, platform: 'linux' });
    };
    const others = Object.fromEntries(
      Object.entries(settings).filter(([key]) => !helpers.has(key) || HOOK_SETTINGS.has(key)),
    );
    const hooked = new Set(scriptsOf(others).map((script) => script.bundlePath));
    for (const key of helpers) {
      if (HOOK_SETTINGS.has(key)) continue;
      for (const { bundlePath } of scriptsOf({ [key]: settings[key] })) {
        const known = found.get(bundlePath) ?? { things: new Set<string>(), byHooks: false };
        known.things.add(`${settingsName(file.path)}/${key}`);
        found.set(bundlePath, known);
      }
    }
    for (const path of hooked) {
      const known = found.get(path);
      if (known !== undefined) known.byHooks = true;
    }
  }
  return found;
}

/** The hooks and the status line of every settings file, with the scripts they run. */
const addHooks = (file: CollectedFile, to: ItemBuilder<GroupId>) => {
  to.add(HOOKS_ITEM, 'basics', 'Hooks and status line, with their scripts', file, {
    osSpecific: true,
  });
};

/** `.agentnomad/plugins.json` and the versions: each plugin with its marketplace. */
function splitPluginList(
  file: CollectedFile,
  context: PluginContext,
  to: ItemBuilder<GroupId>,
): void {
  const saved = parsed(file);
  if (saved === null) {
    to.add('plugins/list', 'plugins', 'Plugin list', file);
    return;
  }
  const versions = file.path === PLUGIN_VERSIONS_BUNDLE_PATH;
  const empty = versions ? { plugins: [] } : { marketplaces: [], plugins: [], skipped: [] };
  const marketplaces = listIn(saved['marketplaces']);
  const add = (id: string | null, list: string, entry: unknown) => {
    const thing =
      id === null ? { id: 'plugins/list', label: 'Plugin list' } : pluginThing(id, context);
    const from =
      id === null || list !== 'plugins' || versions
        ? []
        : marketplaces.filter((each) => entryName(each, 'name') === marketplaceOf(id));
    to.add(
      thing.id,
      'plugins',
      thing.label,
      partOf(file, {
        ...empty,
        [list]: [entry],
        ...(from.length > 0 && { marketplaces: from }),
      }),
    );
  };
  for (const entry of listIn(saved['plugins'])) add(entryName(entry, 'id'), 'plugins', entry);
  for (const entry of listIn(saved['skipped'])) add(entryName(entry, 'what'), 'skipped', entry);
  // A marketplace none of the listed plugins comes from.
  const used = new Set(
    listIn(saved['plugins']).map((entry) => marketplaceOf(entryName(entry, 'id') ?? '')),
  );
  for (const entry of marketplaces) {
    const name = entryName(entry, 'name');
    if (name !== null && used.has(name)) continue;
    for (const thing of name === null
      ? [{ id: 'plugins/list', label: 'Plugin list' }]
      : marketplaceThings(name, context))
      to.add(thing.id, 'plugins', thing.label, partOf(file, { ...empty, marketplaces: [entry] }));
  }
}

/** Each MCP server is a thing; what else the file holds stays with its other keys. */
function splitServers(
  file: CollectedFile,
  prefix: string,
  suffix: string,
  to: ItemBuilder<GroupId>,
  other: (key: string, value: unknown) => void,
): void {
  for (const [key, value] of Object.entries(parsed(file) ?? {})) {
    if (key === CLAUDE_JSON_MCP_KEY && isJsonObject(value) && Object.keys(value).length > 0) {
      for (const [server, config] of Object.entries(value))
        to.add(
          `${prefix}/${server}`,
          'tools',
          `${server}${suffix}`,
          partOf(file, { [key]: { [server]: config } }),
        );
    } else other(key, value);
  }
}

/** The files that hold a part of several things; `false`: not one of them. */
function splitSharedFile(
  file: CollectedFile,
  context: PluginContext,
  to: ItemBuilder<GroupId>,
): boolean {
  if (isSettingsFile(file.path)) splitSettings(file, context, to);
  else if (file.path === PLUGINS_BUNDLE_PATH || file.path === PLUGIN_VERSIONS_BUNDLE_PATH)
    splitPluginList(file, context, to);
  else if (file.path === '.mcp.json' && Object.keys(parsed(file) ?? {}).length > 0)
    splitServers(file, 'mcp', '', to, (key, value) => {
      to.add('mcp-file', 'tools', '.mcp.json (its other keys)', partOf(file, { [key]: value }));
    });
  else if (file.path === CLAUDE_JSON_BUNDLE_PATH && parsed(file) !== null)
    splitServers(file, 'mcp', '', to, (key, value) => {
      to.add(`settings/${key}`, 'basics', key, partOf(file, { [key]: value }));
    });
  else if (file.path === CLAUDE_JSON_PROJECT_BUNDLE_PATH && parsed(file) !== null) {
    const own = parsed(file)?.[CLAUDE_JSON_MCP_KEY];
    splitServers(file, 'mcp-local', ' (only you)', to, (key, value) => {
      if (key === 'disabledMcpServers') {
        // That a server is off goes with it.
        for (const server of strings(value)) {
          const isOwn = isJsonObject(own) && Object.hasOwn(own, server);
          to.add(
            isOwn ? `mcp-local/${server}` : 'mcp-file',
            'tools',
            isOwn ? `${server} (only you)` : 'Other MCP choices',
            partOf(file, { [key]: [server] }),
          );
        }
        return;
      }
      const approval = APPROVAL_KEYS.some((name) => name === key);
      for (const server of approval ? strings(value) : [])
        to.add(`mcp/${server}`, 'tools', server, partOf(file, { [key]: [server] }));
      if (!approval)
        to.add('mcp-file', 'tools', 'Other MCP choices', partOf(file, { [key]: value }));
    });
  } else return false;
  return true;
}

/** Where Claude Code keeps claude.ai skills its sync removed; never synced. */
const REMOVED_SKILLS = 'skills/.trash';

/** Folders whose every entry (`skills/review/`, `agents/tester.md`) is one thing. */
const ENTRY_FOLDERS: Readonly<Record<string, { group: GroupId; what: string }>> = {
  skills: { group: 'skills', what: '' },
  agents: { group: 'skills', what: ' (agent)' },
  commands: { group: 'skills', what: ' (command)' },
  workflows: { group: 'skills', what: ' (workflow)' },
  'scheduled-tasks': { group: 'skills', what: ' (scheduled task)' },
  classifiers: { group: 'basics', what: ' (Claude Approvals classifier)' },
  'code-review': { group: 'basics', what: ' (code review test set)' },
  rules: { group: 'basics', what: ' (rule)' },
  themes: { group: 'look', what: ' (theme)' },
  'output-styles': { group: 'look', what: ' (output style)' },
};

/** Single files with a plain name in the list. */
const SINGLE_FILES: Readonly<Record<string, string>> = {
  'keybindings.json': 'Keyboard shortcuts',
  'loop.md': '/loop prompt',
  'launch.json': 'Dev servers of the desktop app (launch.json)',
  'approvals.yml': 'Claude Approvals rules (approvals.yml)',
  'approvals.yaml': 'Claude Approvals rules (approvals.yaml)',
  'REVIEW.md': 'Code review instructions (REVIEW.md)',
};

/** The instruction files; anything they import is listed on its own. */
const INSTRUCTIONS: ReadonlySet<string> = new Set([
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  '.claude/CLAUDE.md',
  '.claude/AGENTS.md',
]);

/** The first part of `path` after `prefix`: `skills/a/b.md` after `skills/` → `a`. */
const entryAfter = (path: string, prefix: string) => path.slice(prefix.length).split('/')[0] ?? '';

/** The thing a file that belongs to one thing goes to. */
function addWholeFile(
  file: CollectedFile,
  plugins: ReadonlyMap<string, boolean>,
  to: ItemBuilder<GroupId>,
): void {
  const { path } = file;
  // A project keeps in `.claude/` what a global setup has in its base folder.
  const inside = path.startsWith('.claude/') ? path.slice('.claude/'.length) : path;
  const folder = inside.split('/')[0] ?? '';
  const entry = inside.includes('/') ? ENTRY_FOLDERS[folder] : undefined;

  if (path.startsWith(PLUGIN_DIRS_PREFIX)) {
    to.add('settings/env', 'basics', 'env, with the plugin folders it names', file, {
      relabel: true,
    });
  } else if (path.startsWith(LOCAL_MARKETPLACES_PREFIX)) {
    const thing = marketplaceThing(
      path.slice(LOCAL_MARKETPLACES_PREFIX.length).replace(/\.json$/, ''),
    );
    to.add(thing.id, 'plugins', thing.label, file);
  } else if (path.startsWith(ACCOUNT_SKILLS_PREFIX)) {
    const name = entryAfter(path, ACCOUNT_SKILLS_PREFIX);
    to.add(`account-skills/${name}`, 'skills', `${name} (from claude.ai)`, file, {
      part: ACCOUNT_SKILLS_PART,
    });
  } else if (path.startsWith(ACCOUNT_PLUGINS_PREFIX)) {
    const name = entryAfter(path, ACCOUNT_PLUGINS_PREFIX).replace(/\.json$/, '');
    to.add(`account-plugins/${name}`, 'plugins', `${name} (from claude.ai)`, file, {
      part: ACCOUNT_PLUGINS_PART,
    });
  } else if (path.startsWith(PLUGIN_DATA_PREFIX) || path.startsWith(PLUGIN_STORE_PREFIX)) {
    const store = path.startsWith(PLUGIN_STORE_PREFIX);
    const name = entryAfter(path, store ? PLUGIN_STORE_PREFIX : PLUGIN_DATA_PREFIX);
    to.add(
      `${store ? 'plugin-store' : 'plugin-data'}/${name}`,
      'private',
      store ? `Saved choices of ${name.replace(/-[0-9a-f]+\.json$/, '')}` : `Data of ${name}`,
      file,
      { part: PLUGIN_DATA_PART },
    );
  } else if (path.startsWith(`${AUTO_MEMORY_BUNDLE_PREFIX}/`)) {
    // Global: one folder per project; a project: its notes, all in one.
    const rest = path.slice(AUTO_MEMORY_BUNDLE_PREFIX.length + 1);
    const project = rest.includes('/') ? entryAfter(rest, '') : null;
    if (project === null) to.add('memory/auto', 'private', 'Memory (auto)', file);
    else to.add(`memory/auto/${project}`, 'private', `Memory of ${project}`, file);
  } else if (folder === 'agent-memory') {
    const agent = entryAfter(inside, 'agent-memory/');
    to.add(`memory/agent/${agent}`, 'private', `Memory of the ${agent} agent`, file);
  } else if (entry !== undefined) {
    const name = entryAfter(inside, `${folder}/`);
    const plugin = folder === 'skills' ? plugins.get(foldedName(name)) : undefined;
    const what = plugin === undefined ? entry.what : plugin ? ' (mod)' : ' (plugin)';
    to.add(
      `${folder}/${name}`,
      plugin === undefined ? entry.group : 'plugins',
      `${withoutExtension(name)}${what}`,
      file,
      { relabel: true },
    );
  } else if (INSTRUCTIONS.has(path)) {
    to.add(`instructions/${path}`, 'basics', `${path} (instructions)`, file);
  } else if (/^(claude-security-guidance|security-patterns)\./.test(inside)) {
    to.add('security-rules', 'basics', 'Rules of the security-guidance plugin', file);
  } else if (SINGLE_FILES[inside] !== undefined) {
    to.add(inside, 'basics', SINGLE_FILES[inside], file);
  } else if (
    folder === 'hooks' ||
    path === PROGRAMS_BUNDLE_PATH ||
    TOOL_SETTINGS_BUNDLE_PATHS.has(path) ||
    canRun(file)
  ) {
    addHooks(file, to);
  } else if (isImportDocument(path)) {
    to.add('instructions/imports', 'basics', 'Files your instructions import', file);
  } else if (path.startsWith(HOME_SCRIPTS_PREFIX)) {
    addHooks(file, to);
  } else {
    // Anything these rules do not know, e.g. saved by a newer agentnomad: listed by its path.
    to.add(`files/${path}`, 'basics', path, file);
  }
}

/** How a Claude Code setup splits into things; every file goes to at least one. */
export const CLAUDE_CODE_ITEMS: SetupItems = {
  groups: Object.values(GROUPS),
  split(all) {
    // A copy saved before 2.1.358 was reviewed may hold skills claude.ai's sync removed: pull
    // refuses them, so they are no thing to choose, and the next push of single things drops them.
    const files = all.filter(
      (file) => !underFolder(file.path, REMOVED_SKILLS) && !isChatPath(file.path),
    );
    const chats = all.filter((file) => isChatPath(file.path)).map(chatItem);
    const to = new ItemBuilder<GroupId>();
    const context = pluginContext(files);
    const plugins = new Map(
      skillsPluginFolders(files).map((folder) => [foldedName(folder.name), folder.mod]),
    );
    const helpers = helperScripts(files);
    for (const file of files) {
      if (splitSharedFile(file, context, to)) continue;
      const helper = helpers.get(file.path);
      // Its setting is a thing already, or comes later: the first `add` gives it its label.
      for (const id of helper?.things ?? []) {
        to.add(id, 'basics', id.slice(id.indexOf('/') + 1), file);
      }
      const inHooks = /^(\.claude\/)?hooks\//.test(file.path);
      if (helper === undefined || helper.byHooks || inHooks) addWholeFile(file, plugins, to);
    }
    // A list with no entries at all still belongs to the setup.
    const split = to.items();
    const covered = new Set(split.flatMap((item) => item.files.map((file) => file.path)));
    for (const file of files) {
      if (!covered.has(file.path)) to.add(`files/${file.path}`, 'basics', file.path, file);
    }
    return [...to.items().sort(byLabel), ...chats.sort(byProjectAndDate)];
  },
};
