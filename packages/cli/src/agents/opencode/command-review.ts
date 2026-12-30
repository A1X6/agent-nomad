import { withoutMark } from '@agentnomad/core';

import { isJsonObject, strings } from '../../system/json.ts';
import {
  RESERVED_DIR,
  type CollectedFile,
  type ReviewedEntry,
  type RunnableEntry,
} from '../adapter.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { entry, newOrChanged, slashes, stable, unreadable } from '../shared/review.ts';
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
    if (!isJsonObject(item)) return [];
    const command = commandOf(item['command']);
    return command === ''
      ? []
      : [entry(file.path, `${label} ${name}`, command, slashes(stable(item)))];
  });
}

/** The permission rules as a whole: the last match wins, so a change anywhere may open more. */
function permissionEntry(file: CollectedFile, label: string, rules: unknown): RunnableEntry[] {
  return rules === undefined ? [] : [entry(file.path, label, stable(rules), stable(rules))];
}

/** The code a provider or one of its models loads, and where it sends prompts. */
function providerEntries(file: CollectedFile, config: Record<string, unknown>): RunnableEntry[] {
  const describe = (label: string, from: Record<string, unknown>): RunnableEntry[] => {
    const part = (key: string) => (isJsonObject(from[key]) ? from[key] : {});
    const loads = text(from['package']) || text(from['npm']) || text(part('provider')['npm']);
    const sendsTo =
      text(part('settings')['baseURL']) ||
      text(part('options')['baseURL']) ||
      text(from['api']) ||
      text(part('provider')['api']);
    return [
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
  return [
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
    ...['agents', 'agent', 'mode'].flatMap((key) =>
      objectOf(config[key]).flatMap(([name, agent]) =>
        isJsonObject(agent)
          ? permissionEntry(
              file,
              `permissions of the agent ${name}`,
              agent['permissions'] ?? agent['permission'],
            )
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

/**
 * The permissions an agent file gives itself, as written; one line when its frontmatter is in a
 * form (`{`) this does not read, so the review fails toward showing it.
 */
function agentPermissions(markdown: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(withoutMark(markdown))?.[1];
  if (frontmatter === undefined) return null;
  if (/^\s*(?:\{|\?(?:\s|$))/.test(frontmatter)) return 'frontmatter the review cannot read';
  // From the key to the next one that starts a line; list items may start a line too.
  const found = [
    ...frontmatter.matchAll(/^["']?(?:permissions?|tools)["']?\s*:.*(?:\r?\n(?:[ \t-].*)?$)*/gm),
  ].map((match) => match[0].trim().replace(/\s+/g, ' '));
  return found.length === 0 ? null : found.join('; ');
}

/** A file outside OpenCode's own folders that is no plain document: a plugin's code, a script. */
const isElsewhere = (path: string) =>
  (path.startsWith(HOME_PREFIX) || !path.startsWith(`${RESERVED_DIR}/`)) &&
  !isSetupPath('global', path) &&
  !isSetupPath('project', path) &&
  !isDocument(path);

function runnableEntries(files: readonly CollectedFile[]): RunnableEntry[] {
  return files.flatMap((file) => {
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
      return blocks.length === 0
        ? []
        : [entry(file.path, `command ${file.path}`, blocks.join(', '))];
    }
    if (AGENT_FILE.test(file.path)) {
      const given = agentPermissions(new TextDecoder().decode(file.content));
      return given === null
        ? []
        : [entry(file.path, `permissions of the agent ${file.path}`, given)];
    }
    const config = configIn(file);
    if (config !== null) {
      return file.path === CLI_CONFIG_PATH ? cliEntries(file, config) : configEntries(file, config);
    }
    // A settings file that cannot be read is shown, never left out of the review.
    return CONFIG_PATHS.has(file.path) || file.path === CLI_CONFIG_PATH
      ? [unreadable(file.path, 'settings', new TextDecoder().decode(file.content))]
      : [];
  });
}

/** Labels that many entries share: a new one beside others is new, never a change of them. */
const LIST_LABELS = /^(plugin|(skills|instructions) downloaded from)$/;

/** Everything in `incoming` that runs programs and is not here exactly as it is. */
export const reviewRunnable = (
  incoming: readonly CollectedFile[],
  current: readonly CollectedFile[],
): ReviewedEntry[] =>
  newOrChanged(runnableEntries(incoming), runnableEntries(current), (label) =>
    LIST_LABELS.test(label),
  );

/** Saved values of these send requests elsewhere or change how OpenCode runs. */
export const isRedirectVariable = (name: string): boolean =>
  /(^|_)(BASE_URL|PROXY|ENDPOINT)$|^OPENCODE_/i.test(name);
