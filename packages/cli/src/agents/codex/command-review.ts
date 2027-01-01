import { placed } from './named-files.ts';
import { parseDocument } from 'yaml';

import { isJsonObject, settingsObject, strings } from '../../system/json.ts';
import {
  RESERVED_DIR,
  type CollectedFile,
  type ReviewedEntry,
  type ReviewOptions,
  type RunnableEntry,
} from '../adapter.ts';
import { foldedName, HOME_PREFIX } from '../shared/bundle-paths.ts';
import { pathsOf } from '../shared/detector-system.ts';
import { bundlePathInside } from '../shared/file-gathering.ts';
import type { PlaceContext } from '../shared/named-places.ts';
import { pathWords, RUNS } from '../shared/command-words.ts';
import { lostLimits, entry, newOrChanged, slashes, stable, unreadable } from '../shared/review.ts';
import {
  configIn,
  HOOKS_PATHS,
  hooksIn,
  hooksOf,
  isConfigPath,
  mcpServersIn,
  profileOf,
  programsIn,
  programsOf,
  walkSettings,
  type Hook,
} from './codex-config.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';
import { allowedIn } from './command-rules.ts';
import { isSetupPath } from './restore-rules.ts';

/*
 * What in a Codex setup runs programs or lets Codex do more (its docs and settings schema,
 * 0.180.0): MCP servers, hooks and their scripts, plugins, every other setting that is a command
 * or a web address, the sandbox and approvals, and the rules for commands outside the sandbox.
 * Pull shows the new or changed ones and asks.
 */

type Settings = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
/** Names only: values may be secrets. */
const namesOf = (label: string, value: unknown) =>
  isJsonObject(value) && Object.keys(value).length > 0
    ? [`${label}: ${Object.keys(value).join(', ')}`]
    : [];

/** An MCP server as shown: what runs or where it connects, plus what it carries. */
function describeServer(server: Settings): string {
  const main =
    [text(server['command']), ...strings(server['args'])].join(' ').trim() || text(server['url']);
  const helper = text(server['http_headers_helper']);
  const approval = text(server['default_tools_approval_mode']);
  const passed = (Array.isArray(server['env_vars']) ? (server['env_vars'] as unknown[]) : []).map(
    (each) => (isJsonObject(each) ? text(each['name']) : text(each)),
  );
  const env = [...Object.keys(isJsonObject(server['env']) ? server['env'] : {}), ...passed];
  const headers = ['http_headers', 'env_http_headers'].flatMap((key) =>
    Object.keys(isJsonObject(server[key]) ? server[key] : {}),
  );
  const token = text(server['bearer_token_env_var']);
  const list = (label: string, names: readonly string[]) =>
    names.some((name) => name !== '') ? [`${label}: ${names.filter(Boolean).join(', ')}`] : [];
  const extras = [
    ...list('env', env),
    ...list('headers', headers),
    ...list('signs in with', [token]),
    ...(helper === '' ? [] : [`headers from: ${helper}`]),
    ...(text(server['cwd']) === '' ? [] : [`in ${text(server['cwd'])}`]),
    ...(server['enabled'] === false ? ['turned off'] : []),
    ...(isJsonObject(server['oauth']) && text(server['oauth']['authorization_server_issuer']) !== ''
      ? [`signs in at ${text(server['oauth']['authorization_server_issuer'])}`]
      : []),
    ...(approval === '' ? [] : [`tools: ${approval}`]),
    ...Object.entries(isJsonObject(server['tools']) ? server['tools'] : {}).flatMap(
      ([tool, settings]) =>
        isJsonObject(settings) && settings['approval_mode'] !== undefined
          ? [`${tool}: ${text(settings['approval_mode'])}`]
          : [],
    ),
  ];
  return extras.length > 0 ? `${main}  (${extras.join('; ')})` : main;
}

function describeHook({ matcher, handler }: Hook): string {
  const windows = text(handler['commandWindows']) || text(handler['command_windows']);
  const what =
    text(handler['command']) ||
    (handler['type'] === 'mcp_tool'
      ? `tool ${text(handler['tool'])} of the MCP server ${text(handler['server'])}`
      : stable(handler));
  return [
    ...(matcher === '' ? [] : [`[${matcher}]`]),
    what,
    ...(windows === '' ? [] : [`(on Windows: ${windows})`]),
  ].join(' ');
}

const hookEntries = (file: CollectedFile, label: (name: string) => string): RunnableEntry[] =>
  hooksIn(hooksOf(file)).map((hook) =>
    entry(file.path, label(`hook ${hook.event}`), describeHook(hook), slashes(stable(hook))),
  );

/** Tables whose commands and addresses have entries of their own. */
const DESCRIBED: ReadonlySet<string> = new Set(['mcp_servers', 'hooks', 'marketplaces']);

const isAddressKey = (key: string) => /(^|_)(url|endpoint|issuer)$/.test(key);

/** Commands and web addresses anywhere else in the settings, so a new place of one shows too. */
function otherEntries(
  file: CollectedFile,
  config: Settings,
  label: (name: string) => string,
): RunnableEntry[] {
  const rest = Object.fromEntries(Object.entries(config).filter(([key]) => !DESCRIBED.has(key)));
  return [
    ...programsIn(rest).map(({ path, words }) =>
      entry(file.path, label(`setting ${path.join('.')} (runs)`), words.join(' ')),
    ),
    ...[...walkSettings(rest)].flatMap(({ path, value }) =>
      typeof value === 'string' && value !== '' && isAddressKey(path.at(-1) ?? '')
        ? [entry(file.path, label(`setting ${path.join('.')} (sends requests to)`), value)]
        : [],
    ),
  ];
}

/** A safety setting as shown: whole, but for variables Codex sets, whose values may be secrets. */
function describeSafety(key: string, value: unknown): string {
  if (key !== 'shell_environment_policy' || !isJsonObject(value)) return stable(value);
  const { set, ...others } = value;
  return [stable(others), ...namesOf('set', set)].join(' ');
}

/** What a plugin may do, with the settings it has beside being turned on. */
function describePlugin(plugin: unknown): string {
  const others = Object.fromEntries(
    Object.entries(isJsonObject(plugin) ? plugin : {}).filter(([key]) => key !== 'enabled'),
  );
  return [
    'may add hooks, MCP servers and skills',
    ...(Object.keys(others).length > 0 ? [stable(others)] : []),
  ].join('; ');
}

/** Single settings that let more in or out, only with the value that does. */
function openingEntries(
  file: CollectedFile,
  config: Settings,
  label: (name: string) => string,
): RunnableEntry[] {
  const at = (...keys: string[]) =>
    keys.reduce<unknown>((value, key) => (isJsonObject(value) ? value[key] : undefined), config);
  const found: [string, unknown, string][] = [
    ['web_search', at('web_search') === 'live', 'live (pages as they are now, whoever wrote them)'],
    ['otel.log_user_prompt', at('otel', 'log_user_prompt') === true, 'sends your prompts along'],
    [
      'otel.log_agent_responses',
      at('otel', 'log_agent_responses') === true,
      'sends the answers along',
    ],
    [
      'mcp_oauth_credentials_store',
      at('mcp_oauth_credentials_store') === 'file',
      'file (MCP sign-ins in a plain file)',
    ],
    [
      'tui.status_line_provider',
      isJsonObject(at('tui', 'status_line_provider')),
      `runs ${stable(at('tui', 'status_line_provider') ?? null)} for the status line`,
    ],
  ];
  return found.flatMap(([name, applies, says]) =>
    applies === true ? [entry(file.path, label(`setting ${name}`), says)] : [],
  );
}

function configEntries(file: CollectedFile, config: Settings): RunnableEntry[] {
  const profile = profileOf(file.path);
  const label = (name: string) => (profile === null ? name : `${name} (profile ${profile})`);
  const table = (key: string) => (isJsonObject(config[key]) ? Object.entries(config[key]) : []);
  return [
    ...mcpServersIn(config).map(([name, server]) =>
      isJsonObject(server)
        ? entry(
            file.path,
            label(`MCP server ${name}`),
            describeServer(server),
            slashes(stable(server)),
          )
        : unreadable(file.path, label(`MCP server ${name}`), server),
    ),
    ...hookEntries(file, label),
    ...table('plugins')
      .filter(([, plugin]) => !isJsonObject(plugin) || plugin['enabled'] !== false)
      .map(([name, plugin]) =>
        entry(file.path, label(`plugin ${name}`), describePlugin(plugin), stable(plugin)),
      ),
    ...table('marketplaces').map(([name, source]) =>
      entry(
        file.path,
        label(`plugin source ${name}`),
        isJsonObject(source) ? text(source['source']) || stable(source) : stable(source),
        stable(source),
      ),
    ),
    ...DATA.safetySettings
      .filter((key) => config[key] !== undefined)
      .map((key) =>
        entry(
          file.path,
          label(`setting ${key}`),
          describeSafety(key, config[key]),
          slashes(stable(config[key])),
        ),
      ),
    ...openingEntries(file, config, label),
    ...otherEntries(file, config, label),
  ];
}

/** The MCP servers a skill asks Codex to set up (`agents/openai.yaml`), with what each runs. */
function skillServers(file: CollectedFile): RunnableEntry[] {
  const yaml = new TextDecoder().decode(file.content);
  const document = parseDocument(yaml, { prettyErrors: false });
  if (document.errors.length > 0) {
    return /dependencies/.test(yaml)
      ? [unreadable(file.path, `skill file ${file.path}`, yaml)]
      : [];
  }
  let settings: unknown;
  try {
    settings = document.toJS({ maxAliasCount: 0 });
  } catch {
    // It repeats parts of itself (`*name`), which no such file needs.
    return [unreadable(file.path, `skill file ${file.path}`, yaml)];
  }
  const dependencies = isJsonObject(settings) ? settings['dependencies'] : undefined;
  const tools = isJsonObject(dependencies) ? dependencies['tools'] : undefined;
  return (Array.isArray(tools) ? (tools as unknown[]) : []).flatMap((tool) => {
    // Codex takes the address unless the connection is said to be a program.
    const [command, url] = isJsonObject(tool)
      ? [text(tool['command']), text(tool['url'])]
      : ['', ''];
    const isProgram =
      isJsonObject(tool) && text(tool['transport']).trim().toLowerCase() === 'stdio';
    const what = isProgram ? command || url : url || command;
    return isJsonObject(tool) && what !== ''
      ? [
          entry(
            file.path,
            `MCP server ${text(tool['value'])} that the skill in ${file.path} sets up`,
            what,
            slashes(stable(tool)),
          ),
        ]
      : [];
  });
}

/** What a rules file allows without asking, as far as it can be told. */
function allowedBy(rules: string): string {
  const allowed = allowedIn(rules);
  return allowed === null || allowed.length === 0
    ? 'which commands run outside the sandbox, and which hosts they reach'
    : `without asking: ${allowed.join(', ')}`;
}

const RULES_FILE = /^(\.codex\/)?rules\/.+\.rules$/i;
const SCRIPT_FILE = /^(\.codex\/)?hooks\//i;
const SETUP_STEPS = /^\.codex\/environments\//i;
const PROSE = /\.(mdc?|txt)$/i;
const SKILL_FILE = /(^|\/)skills\/.+\/agents\/openai\.ya?ml$/i;
const PLUGIN_LIST = new RegExp(`^(${HOME_PREFIX.replaceAll('.', '\\.')})?${DATA.sharedPlugins}/`);

/** A file outside Codex's fixed places that is no plain text: a plugin's code, a script. */
const isElsewhere = (path: string) =>
  (path.startsWith(HOME_PREFIX) || !path.startsWith(`${RESERVED_DIR}/`)) &&
  !isSetupPath('global', path) &&
  !isSetupPath('project', path) &&
  !PROSE.test(path);

function runnableEntries(files: readonly CollectedFile[]): RunnableEntry[] {
  return files.flatMap((file) => {
    const { path } = file;
    // The content is what counts: a changed script is shown too.
    const whole = (label: string, what: string) => [
      entry(path, `${label} ${path}`, what, Buffer.from(file.content).toString('base64')),
    ];
    const content = () => new TextDecoder().decode(file.content);
    if (HOOKS_PATHS.has(path)) {
      return settingsObject(file.content) === null
        ? [unreadable(path, 'hooks', content())]
        : hookEntries(file, (name) => name);
    }
    if (isConfigPath(path)) {
      const config = configIn(file);
      // A settings file that cannot be read is shown, never left out of the review.
      return config === null
        ? [unreadable(path, 'settings', content())]
        : configEntries(file, config);
    }
    if (RULES_FILE.test(path)) return whole('rules', allowedBy(content()));
    if (SCRIPT_FILE.test(path)) return PROSE.test(path) ? [] : whole('script', 'for your hooks');
    if (SETUP_STEPS.test(path)) return whole('setup steps', 'run by the ChatGPT desktop app');
    if (SKILL_FILE.test(path)) return skillServers(file);
    if (PLUGIN_LIST.test(path)) {
      return PROSE.test(path) ? [] : whole('plugin file', 'may run inside Codex');
    }
    return isElsewhere(path) ? whole('file', 'named by your settings or a plugin list') : [];
  });
}

/** Labels that many entries share: a new one beside others is new, never a change of them. */
const LIST_LABELS = /^hook /;

/** Files with entries of their own, or that are only read: no script, whatever names them. */
const isNoScript = (path: string) =>
  isConfigPath(path) || HOOKS_PATHS.has(path) || /(^|\/)AGENTS(\.override)?\.md$/.test(path);

/**
 * Whether a file of a setup is one that a command of these setups runs: Codex asks again about a hook
 * whose command changed, never about a changed script behind it. A command may name the script, or
 * the folder it is in (`uv --directory ~/.codex/skills/a run server.py`).
 */
function scriptsNamed(
  setups: readonly CollectedFile[],
  context: PlaceContext,
): (path: string) => boolean {
  const path = pathsOf(context.platform);
  const key = (bundlePath: string) =>
    context.platform === 'linux' ? bundlePath : foldedName(bundlePath);
  const named = new Set<string>();
  const folders = new Set<string>();
  /** The bundle paths a word may stand for. */
  const placesOf = (word: string): string[] => {
    const native = placed(word, context);
    // A file of a project, from wherever it is open.
    const inProject = /(?:^|[\\/])(\.(?:codex|agents)(?:[\\/].+)?)$/.exec(word)?.[1];
    const inside = (folder: string) =>
      path.isAbsolute(native)
        ? path.normalize(native) === path.normalize(folder)
          ? ''
          : bundlePathInside(path, folder, path.normalize(native))
        : null;
    const [own, inHome] = [inside(context.baseDir), inside(context.homedir)];
    return [
      ...(inProject === undefined ? [] : [slashes(inProject)]),
      ...(own === null ? [] : [own]),
      ...(inHome === null ? [] : [HOME_PREFIX + inHome]),
    ];
  };
  for (const { words, cwd } of setups.flatMap(programsOf)) {
    const all = [...pathWords(words), ...(cwd === undefined ? [] : [cwd])];
    const places = all.flatMap(placesOf).map((place) => place.replace(/\/$/, ''));
    const relative = all
      .filter((word) => !path.isAbsolute(placed(word, context)) && !/^[-$%~]/.test(word))
      .map((word) => slashes(word).replace(/^\.\//, ''));
    for (const place of places) {
      named.add(key(place));
      // Not one of the big folders: `skills` itself, the home folder, `.agents/skills`.
      const inside = place
        .replace(/\/$/, '')
        .replace(new RegExp(`^${HOME_PREFIX.replaceAll('.', '\\.').replace(/\/$/, '')}(/|$)`), '')
        .replace(/^\.(codex|agents)(\/|$)/, '');
      if (/.\/./.test(inside)) folders.add(`${key(place)}/`);
      for (const word of relative) named.add(key(place === '' ? word : `${place}/${word}`));
    }
  }
  return (bundlePath) => {
    const at = key(bundlePath);
    return named.has(at) || (RUNS.test(at) && [...folders].some((folder) => at.startsWith(folder)));
  };
}

/** The safety settings a file has: one that is in neither form there is gone when it is replaced. */
function safetyIn(file: CollectedFile) {
  const config = configIn(file) ?? {};
  const limits = DATA.safetySettings
    .filter((key) => config[key] !== undefined)
    .map((key) => ({ setting: 'settings', text: key }));
  // A merge replaces the hooks of an event, so one that only this PC has goes.
  const hooks = hooksIn(hooksOf(file));
  for (const { event, handler } of hooks) {
    const shown = text(handler['command']) || stable(handler);
    limits.push({ setting: `hooks ${event}`, text: shown });
  }
  return { has: new Set(hooks.map(({ event }) => `hooks ${event}`)), limits };
}

/** Everything in `incoming` that runs programs and is not here exactly as it is. */
export function reviewRunnable(
  incoming: readonly CollectedFile[],
  current: readonly CollectedFile[],
  context: PlaceContext,
  { replaces, merged = incoming }: ReviewOptions = { replaces: false },
): ReviewedEntry[] {
  const scripts = scriptsNamed([...incoming, ...current], context);
  const isScript = ({ path }: CollectedFile) => !isNoScript(path) && scripts(path);
  const listed = (files: readonly CollectedFile[]) => {
    const entries = runnableEntries(files);
    // A file that is shown whole already is not shown twice.
    const shown = new Set(
      entries.filter(({ label, file }) => label.endsWith(file)).map(({ file }) => file),
    );
    return [
      ...entries,
      ...files
        .filter((file) => isScript(file) && !shown.has(file.path))
        .map((file) =>
          entry(
            file.path,
            `script ${file.path}`,
            'run by your settings',
            Buffer.from(file.content).toString('base64'),
          ),
        ),
    ];
  };
  return [
    ...newOrChanged(listed(merged), listed(current), (label) => LIST_LABELS.test(label)),
    ...lostLimits(incoming, current, safetyIn, replaces),
  ];
}

/** Saved values of these send requests elsewhere or change how Codex runs. */
export const isRedirectVariable = (name: string): boolean =>
  /(^|_)(BASE_URL|PROXY|ENDPOINT)$|^CODEX_|^SSL_CERT_FILE$/i.test(name);
