import { isJsonObject, strings } from '../../system/json.ts';
import {
  RESERVED_DIR,
  type CollectedFile,
  type ReviewedEntry,
  type ReviewOptions,
  type RunnableEntry,
} from '../adapter.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { isNamedBy, pathWords, RUNS } from '../shared/command-words.ts';
import { isUnclearFrontmatter, readMarkdown } from '../shared/frontmatter.ts';
import {
  entry,
  lostLimits,
  newOrChanged,
  slashes,
  stable,
  unreadable,
  type Limit,
} from '../shared/review.ts';
import { rulesOf } from './permission-rules.ts';
import {
  CLI_CONFIG_PATH,
  CONFIG_PATHS,
  configIn,
  isPluginSwitch,
  mcpServersIn,
  PLUGIN_KEYS,
  pluginPackage,
} from './opencode-config.ts';
import { OPENCODE_PATHS } from './opencode-paths.data.ts';
import { isDocument, isSetupPath } from './restore-rules.ts';

/*
 * What in an OpenCode setup runs programs or lets OpenCode do more, as its docs and settings
 * schema describe it (2.7.0): MCP servers, plugins and tools (code inside OpenCode), formatters,
 * language servers, commands with shell blocks, token commands, provider packages and addresses,
 * the shell, permissions, what it downloads by itself, and sharing. Pull shows the new or changed ones and asks.
 */

const objectOf = (value: unknown) => (isJsonObject(value) ? Object.entries(value) : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
/** Names only: values may be secrets. */
const namesOf = (label: string, value: unknown) =>
  isJsonObject(value) && Object.keys(value).length > 0
    ? [`${label}: ${Object.keys(value).join(', ')}`]
    : [];

/** A command as shown: a list of words, or one text. */
const commandOf = (value: unknown): string =>
  Array.isArray(value) ? strings(value).join(' ') : text(value);

/** An MCP server as shown: what runs or where it connects, plus what it carries. */
function describeServer(server: Record<string, unknown>): string {
  const main = commandOf(server['command']) || text(server['url']);
  const extras = [
    ...namesOf('env', server['environment']),
    ...namesOf('headers', server['headers']),
    ...(text(server['cwd']) === '' ? [] : [`in ${text(server['cwd'])}`]),
    ...(server['identity'] === undefined
      ? []
      : [`with the token of ${stable(server['identity'])}`]),
    ...(isJsonObject(server['oauth']) && text(server['oauth']['auth_server_metadata_url']) !== ''
      ? [`signs in at ${text(server['oauth']['auth_server_metadata_url'])}`]
      : []),
  ];
  return extras.length > 0 ? `${main}  (${extras.join('; ')})` : main;
}

/** The shell blocks of a command's text: `` !`git diff` ``, run before the prompt is sent. */
const shellBlocks = (template: string): string[] =>
  [...template.matchAll(/!`([^`]+)`/g)].map((match) => `!\`${match[1] ?? ''}\``);

function pluginEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  return PLUGIN_KEYS.flatMap((key) => {
    const list = config[key];
    if (list === undefined) return [];
    if (!Array.isArray(list)) return [unreadable(file.path, 'plugins', list)];
    return (list as unknown[]).flatMap((each) => {
      if (isPluginSwitch(each)) return [];
      const name = pluginPackage(each);
      return name === null
        ? [unreadable(file.path, 'plugin', each)]
        : [entry(file.path, 'plugin', `${name} (code that runs inside OpenCode)`, stable(each))];
    });
  });
}

/** Formatters, language servers and token commands: named entries with a `command`. */
function namedCommands(file: CollectedFile, label: string, value: unknown): RunnableEntry[] {
  return objectOf(value).flatMap(([name, item]) => {
    if (!isJsonObject(item) || item['disabled'] === true) return [];
    // One without a command is OpenCode's own, turned on and started as the entry says.
    const shown =
      commandOf(item['command']) ||
      [
        text(item['issuer']) === '' ? 'the built-in one' : `signs in at ${text(item['issuer'])}`,
        ...namesOf('env', item['environment']),
      ].join('; ');
    return [entry(file.path, `${label} ${name}`, shown, slashes(stable(item)))];
  });
}

/**
 * The permission rules as a whole, in their order: the last match wins, so a change anywhere, or of
 * the order alone, may open more.
 */
function permissionEntry(file: CollectedFile, label: string, rules: unknown): RunnableEntry[] {
  const shown = JSON.stringify(rules);
  // Rules of all files are put together in the order of the files, so where one is counts.
  return rules === undefined
    ? []
    : [entry(file.path, label, shown, `${file.path} ${slashes(shown)}`)];
}

/** What an agent may do, by every key that says it: version 1's `tools` turns into permissions. */
function agentRules(agent: Readonly<Record<string, unknown>>): unknown {
  const given = ['permissions', 'permission', 'tools'].filter((key) => agent[key] !== undefined);
  return given.length <= 1
    ? agent[given[0] ?? '']
    : Object.fromEntries(given.map((key) => [key, agent[key]]));
}

/** Keys of a provider's settings that say where prompts go. */
const DESTINATION = /^(base_?url|api|enterprise_?url|resource_?name|issuer|endpoint)$/i;

/** The addresses anywhere in a provider or model, beside the ones shown by name. */
function destinationsIn(value: unknown): string[] {
  if (Array.isArray(value)) return (value as unknown[]).flatMap(destinationsIn);
  return objectOf(value).flatMap(([key, each]) =>
    typeof each === 'string' ? (DESTINATION.test(key) ? [each] : []) : destinationsIn(each),
  );
}

/** The code a provider or one of its models loads, and where it sends prompts. */
function providerEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  const describe = (label: string, from: Record<string, unknown>): RunnableEntry[] => {
    const part = (key: string) => (isJsonObject(from[key]) ? from[key] : {});
    const loads = text(from['package']) || text(from['npm']) || text(part('provider')['npm']);
    // A provider's models have entries of their own.
    const own = Object.fromEntries(Object.entries(from).filter(([key]) => key !== 'models'));
    const sendsTo = [...new Set(destinationsIn(own))].join(', ');
    const sends = [
      ...(strings(from['env']).length === 0 ? [] : [`env: ${strings(from['env']).join(', ')}`]),
      ...namesOf('headers', from['headers']),
      ...namesOf('headers', part('settings')['headers']),
      ...namesOf('headers', part('options')['headers']),
      ...(from['identity'] === undefined ? [] : [`the token of ${stable(from['identity'])}`]),
    ];
    return [
      ...(sends.length === 0
        ? []
        : [
            entry(
              file.path,
              `${label} (sends with each request)`,
              sends.join('; '),
              slashes(
                stable(
                  [
                    from['env'],
                    from['headers'],
                    part('settings')['headers'],
                    part('options')['headers'],
                    from['identity'],
                  ].map((each) => each ?? null),
                ),
              ),
            ),
          ]),
      ...(loads === '' ? [] : [entry(file.path, `${label} (loads code)`, loads)]),
      ...(sendsTo === '' ? [] : [entry(file.path, `${label} (sends prompts to)`, sendsTo)]),
    ];
  };
  return [...objectOf(config['providers']), ...objectOf(config['provider'])].flatMap(
    ([name, provider]) =>
      !isJsonObject(provider)
        ? []
        : [
            ...describe(`provider ${name}`, provider),
            ...objectOf(provider['models']).flatMap(([model, settings]) =>
              isJsonObject(settings) ? describe(`model ${name}/${model}`, settings) : [],
            ),
          ],
  );
}

const isWebAddress = (value: string) => /^https?:\/\//i.test(value);

/** What OpenCode downloads by itself: instructions, skill catalogs and reference repositories. */
function downloadEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  const { skills } = config;
  const from = (label: string, list: unknown) =>
    strings(list)
      .filter(isWebAddress)
      .map((url) => entry(file.path, label, url));
  return [
    ...from('instructions downloaded from', config['instructions']),
    ...from('skills downloaded from', isJsonObject(skills) ? skills['urls'] : skills),
    ...['references', 'reference'].flatMap((key) =>
      objectOf(config[key]).flatMap(([name, reference]) => {
        const repository = isJsonObject(reference)
          ? text(reference['repository'])
          : text(reference);
        // A text that starts as a path is a folder on this PC (its references page).
        return repository === '' || /^[.~/\\]|^[a-z]:[\\/]/i.test(repository)
          ? []
          : [entry(file.path, `reference ${name} (cloned with git)`, repository)];
      }),
    ),
  ];
}

/** Settings that open OpenCode, or what you do in it, to others. */
function sharingEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  const server = isJsonObject(config['server']) ? config['server'] : {};
  const hostname = text(server['hostname']);
  const { enterprise } = config;
  const sharedTo = isJsonObject(enterprise) ? text(enterprise['url']) : '';
  return [
    ...(sharedTo === ''
      ? []
      : [entry(file.path, 'setting enterprise (shared sessions go to)', sharedTo)]),
    ...(config['share'] === 'auto' || config['autoshare'] === true
      ? [entry(file.path, 'setting share', 'auto (every session is shared by a public link)')]
      : []),
    ...(hostname === '' && server['mdns'] !== true
      ? []
      : [entry(file.path, 'setting server (who can reach OpenCode)', stable(server))]),
  ];
}

function configEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  return [
    ...mcpServersIn(config).map(({ name, server }) =>
      isJsonObject(server)
        ? entry(file.path, `MCP server ${name}`, describeServer(server), slashes(stable(server)))
        : unreadable(file.path, `MCP server ${name}`, server),
    ),
    ...pluginEntries(file, config),
    // "An object also enables the built-ins", whatever is in it (its formatters page).
    ...(config['formatter'] === true || isJsonObject(config['formatter'])
      ? [
          entry(
            file.path,
            'setting formatter',
            'on (the built-in ones run after a change)',
            slashes(stable(config['formatter'])),
          ),
        ]
      : []),
    ...(config['automations'] === true
      ? [entry(file.path, 'setting automations', 'true (they may run by themselves)')]
      : []),
    ...namedCommands(file, 'formatter', config['formatter']),
    ...namedCommands(file, 'language server', config['lsp']),
    ...namedCommands(file, 'token command', config['identities']),
    ...providerEntries(file, config),
    ...(text(config['shell']) === ''
      ? []
      : [entry(file.path, 'setting shell', text(config['shell']))]),
    ...permissionEntry(file, 'setting permissions', config['permissions']),
    ...permissionEntry(file, 'setting permission', config['permission']),
    ...permissionEntry(file, 'setting tools', config['tools']),
    ...permissionEntry(file, 'setting policies', config['policies']),
    ...permissionEntry(
      file,
      'setting experimental.policies',
      isJsonObject(config['experimental']) ? config['experimental']['policies'] : undefined,
    ),
    ...(config['update'] === 'auto' || config['autoupdate'] === true
      ? [entry(file.path, 'setting update', 'auto (OpenCode installs its updates by itself)')]
      : []),
    ...['agents', 'agent', 'mode'].flatMap((key) =>
      objectOf(config[key]).flatMap(([name, agent]) =>
        isJsonObject(agent)
          ? permissionEntry(file, `permissions of the agent ${name}`, agentRules(agent))
          : [],
      ),
    ),
    ...['commands', 'command'].flatMap((key) =>
      objectOf(config[key]).flatMap(([name, command]) => {
        const blocks = isJsonObject(command) ? shellBlocks(text(command['template'])) : [];
        return blocks.length === 0 ? [] : [entry(file.path, `command ${name}`, blocks.join(', '))];
      }),
    ),
    ...downloadEntries(file, config),
    ...sharingEntries(file, config),
  ];
}

/** The terminal's settings: its plugins, and accepting every request without asking. */
function cliEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  const session = isJsonObject(config['session']) ? config['session'] : {};
  return [
    ...pluginEntries(file, config),
    ...(session['permissions'] === 'autoaccept'
      ? [
          entry(
            file.path,
            'setting session.permissions',
            'autoaccept (every permission request is accepted without asking)',
          ),
        ]
      : []),
  ];
}

const COMMAND_FILE = /^(\.opencode\/)?commands?\/.+\.md$/i;
const AGENT_FILE = /^(\.opencode\/)?(agents?|modes?)\/.+\.md$/i;
const CODE_FILE = new RegExp(`^(\\.opencode/)?(${OPENCODE_PATHS.codeFolders.join('|')})/`, 'i');

const UNCLEAR = 'frontmatter the review cannot read';

/**
 * The permissions an agent file gives itself; one line when its frontmatter is in a form this does not
 * read, so the review fails toward showing it.
 */
function agentPermissions(markdown: string): string | null {
  if (isUnclearFrontmatter(markdown)) return UNCLEAR;
  const rules = agentRules(readMarkdown(markdown).settings ?? {});
  return rules === undefined ? null : JSON.stringify(rules);
}

/** A file outside OpenCode's own folders that is no plain document: a plugin's code, a script. */
const isElsewhere = (path: string) =>
  (path.startsWith(HOME_PREFIX) || !path.startsWith(`${RESERVED_DIR}/`)) &&
  !isSetupPath('global', path) &&
  !isSetupPath('project', path) &&
  !isDocument(path);

function runnableEntries(files: readonly CollectedFile[]): RunnableEntry[] {
  return [...textEntries(files), ...files.flatMap(entriesOf)];
}

/** `{file:./t.md}`, which stands for the text of that file. */
const FILE_TEXT = /\{file:([^}]+)\}/g;

/** Whether `{file:<named>}` may be `path` of the setup, however far up or down it starts. */
function isNamedFile(named: string, path: string): boolean {
  const end = slashes(named).replace(/^(?:~\/|(?:\.{1,2}\/)+)/, '');
  const inside = path.startsWith(HOME_PREFIX)
    ? path.slice(HOME_PREFIX.length)
    : path.replace(/^\.opencode\//, '');
  return end === inside || end.endsWith(`/${inside}`) || inside.endsWith(`/${end}`);
}

/**
 * The files commands take their text from, with the shell blocks of the whole text: a block may be
 * in the file, or be made of both.
 */
function textEntries(files: readonly CollectedFile[]): RunnableEntry[] {
  const textIn = (file: CollectedFile) => new TextDecoder().decode(file.content);
  const templates = files.flatMap((file) => {
    if (COMMAND_FILE.test(file.path)) return [textIn(file)];
    const config = configIn(file) ?? {};
    return ['commands', 'command'].flatMap((key) =>
      objectOf(config[key]).map(([, command]) =>
        isJsonObject(command) ? text(command['template']) : '',
      ),
    );
  });
  const found = new Map<string, Set<string>>();
  for (const template of templates) {
    const used = new Set<string>();
    const whole = template.replace(FILE_TEXT, (_reference, named: string) => {
      const named_ = files.filter((file) => isNamedFile(named, file.path));
      for (const file of named_) used.add(file.path);
      return named_.map(textIn).join('\n').trimEnd();
    });
    const blocks = used.size === 0 ? [] : shellBlocks(whole);
    for (const path of blocks.length === 0 ? [] : used) {
      const known = found.get(path) ?? new Set<string>();
      for (const block of blocks) known.add(block);
      found.set(path, known);
    }
  }
  return [...found].map(([path, blocks]) =>
    entry(path, `text of a command ${path}`, [...blocks].join(', ')),
  );
}

function entriesOf(file: CollectedFile): RunnableEntry[] {
  if (CODE_FILE.test(file.path)) {
    // Its content is what counts: a changed plugin file is shown too.
    const content = Buffer.from(file.content).toString('base64');
    return [entry(file.path, `code ${file.path}`, 'runs inside OpenCode', content)];
  }
  if (isElsewhere(file.path)) {
    const content = Buffer.from(file.content).toString('base64');
    return [entry(file.path, `file ${file.path}`, 'in a folder your settings name', content)];
  }
  if (COMMAND_FILE.test(file.path)) {
    const blocks = shellBlocks(new TextDecoder().decode(file.content));
    return blocks.length === 0 ? [] : [entry(file.path, `command ${file.path}`, blocks.join(', '))];
  }
  if (AGENT_FILE.test(file.path)) {
    const markdown = new TextDecoder().decode(file.content);
    const given = agentPermissions(markdown);
    // One that cannot be read is compared by what it says.
    return given === null
      ? []
      : [
          entry(
            file.path,
            `permissions of the agent ${file.path}`,
            given,
            slashes(given === UNCLEAR ? markdown : given),
          ),
        ];
  }
  const config = configIn(file);
  if (config !== null) {
    return file.path === CLI_CONFIG_PATH ? cliEntries(file, config) : configEntries(file, config);
  }
  // A settings file that cannot be read is shown, never left out of the review.
  return CONFIG_PATHS.has(file.path) || file.path === CLI_CONFIG_PATH
    ? [unreadable(file.path, 'settings', new TextDecoder().decode(file.content))]
    : [];
}

/** Labels that many entries share: a new one beside others is new, never a change of them. */
const LIST_LABELS = /^(plugin|(skills|instructions) downloaded from)$/;

/** What a file forbids, asks about or turns off, by the setting that says it. */
function limitsOf(file: CollectedFile): { has: ReadonlySet<string>; limits: Limit[] } {
  const limits: Limit[] = [];
  const has = new Set<string>();
  const rules = (setting: string, from: Readonly<Record<string, unknown>>) => {
    if (agentRules(from) !== undefined) has.add(setting);
    for (const { effect, action, resource } of rulesOf(from)) {
      if (effect !== 'allow') limits.push({ setting, text: `${effect} ${action} ${resource}` });
    }
  };
  if (AGENT_FILE.test(file.path)) {
    const settings = readMarkdown(file.content).settings ?? {};
    rules('permissions', settings);
    return { has, limits };
  }
  const config = configIn(file) ?? {};
  rules('permissions', config);
  for (const key of ['agents', 'agent', 'mode']) {
    for (const [name, agent] of objectOf(config[key])) {
      if (isJsonObject(agent)) rules(`permissions of the agent ${name}`, agent);
    }
  }
  for (const key of [...PLUGIN_KEYS, 'disabled_providers']) {
    const list = config[key];
    if (!Array.isArray(list)) continue;
    has.add(key);
    for (const each of list as unknown[]) {
      if (key === 'disabled_providers' ? typeof each === 'string' : isOffSwitch(each)) {
        limits.push({
          setting: key,
          text: `${key === 'disabled_providers' ? 'off: ' : ''}${String(each)}`,
        });
      }
    }
  }
  return { has, limits };
}
/** `-acme.reviewer`: a plugin that is turned off. */
const isOffSwitch = (each: unknown) => typeof each === 'string' && each.startsWith('-');

/** Everything in `incoming` that runs programs and is not here exactly as it is. */
export const reviewRunnable = (
  incoming: readonly CollectedFile[],
  current: readonly CollectedFile[],
  { replaces, merged = incoming }: ReviewOptions = { replaces: false },
): ReviewedEntry[] => {
  const words = [...incoming, ...current].flatMap(startedWords);
  const listed = (files: readonly CollectedFile[]) => {
    const entries = runnableEntries(files);
    const shown = new Set(entries.map(({ file }) => file));
    const scripts = files.filter(
      (file) =>
        !shown.has(file.path) && isScript(file.path) && isNamedBy(words, insideOf(file.path)),
    );
    return [
      ...entries,
      ...scripts.map((file) =>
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
    ...lostLimits(incoming, current, limitsOf, replaces),
  ];
};

/** A file's path from the home folder, or from the folder its setup is in. */
const insideOf = (path: string): string =>
  path.startsWith(HOME_PREFIX) ? path.slice(HOME_PREFIX.length) : path.replace(/^\.opencode\//, '');
const isScript = (path: string) =>
  RUNS.test(path) && !CONFIG_PATHS.has(path) && path !== CLI_CONFIG_PATH;

/** The words of every program the settings start: servers, formatters, language servers, tokens. */
function startedWords(file: CollectedFile): string[] {
  const config = configIn(file) ?? {};
  const started = [
    ...mcpServersIn(config).map(({ server }) => server),
    ...['formatter', 'lsp', 'identities'].flatMap((key) =>
      objectOf(config[key]).map(([, value]) => value),
    ),
  ];
  return started.flatMap((each) => {
    if (!isJsonObject(each)) return [];
    const { command, cwd } = each;
    const words = pathWords(typeof command === 'string' ? [command] : strings(command));
    const from = text(cwd);
    return [...words, ...(from === '' ? [] : words.map((word) => `${from}/${word}`))].map((word) =>
      slashes(word).replace(/^\.\//, ''),
    );
  });
}

/** Saved values of these send requests elsewhere or change how OpenCode runs. */
export const isRedirectVariable = (name: string): boolean =>
  /(^|_)(BASE_URL|PROXY|ENDPOINT)$|^OPENCODE_/i.test(name);
