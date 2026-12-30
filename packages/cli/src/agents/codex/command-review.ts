import { isJsonObject, settingsObject, strings } from '../../system/json.ts';
import {
  RESERVED_DIR,
  type CollectedFile,
  type ReviewedEntry,
  type RunnableEntry,
} from '../adapter.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { entry, newOrChanged, slashes, stable, unreadable } from '../shared/review.ts';
import {
  configIn,
  HOOKS_PATHS,
  hooksIn,
  hooksOf,
  isConfigPath,
  mcpServersIn,
  profileOf,
  programsIn,
  walkSettings,
  type Hook,
} from './codex-config.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';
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
  const extras = [
    ...namesOf('env', server['env']),
    ...namesOf('headers', server['http_headers']),
    ...(helper === '' ? [] : [`headers from: ${helper}`]),
    ...(text(server['cwd']) === '' ? [] : [`in ${text(server['cwd'])}`]),
    ...(approval === '' ? [] : [`tools: ${approval}`]),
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

const isAddressKey = (key: string) => /(^|_)(url|endpoint)$/.test(key);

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
        entry(
          file.path,
          label(`plugin ${name}`),
          'may add hooks, MCP servers and skills',
          stable(plugin),
        ),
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
          stable(config[key]),
        ),
      ),
    ...otherEntries(file, config, label),
  ];
}

/** What a rules file lets run outside the sandbox without asking, as far as it can be told. */
function allowedBy(rules: string): string {
  const calls = rules
    .replace(/^\s*#.*$/gm, '')
    .split(/\bprefix_rule\s*\(/)
    .slice(1);
  const allowed = calls
    .filter((call) => !/\bdecision\s*=\s*["'](prompt|forbidden)["']/.test(call))
    .map((call) => /\bpattern\s*=\s*(\[(?:[^[\]]|\[[^\]]*\])*\])/.exec(call)?.[1] ?? 'commands')
    .map((pattern) => pattern.replace(/["']/g, '').replace(/\s+/g, ' '));
  return allowed.length === 0
    ? 'which commands run outside the sandbox'
    : `run outside the sandbox without asking: ${allowed.join(', ')}`;
}

const RULES_FILE = /^(\.codex\/)?rules\/.+\.rules$/i;
const SCRIPT_FILE = /^(\.codex\/)?hooks\//i;
const SETUP_STEPS = /^\.codex\/environments\//i;
const PROSE = /\.(md|txt)$/i;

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
    if (new RegExp(`^${DATA.sharedPlugins}/`).test(path)) {
      return PROSE.test(path) ? [] : whole('plugin file', 'may run inside Codex');
    }
    return isElsewhere(path) ? whole('file', 'named by your settings or a plugin list') : [];
  });
}

/** Labels that many entries share: a new one beside others is new, never a change of them. */
const LIST_LABELS = /^hook /;

/** Everything in `incoming` that runs programs and is not here exactly as it is. */
export const reviewRunnable = (
  incoming: readonly CollectedFile[],
  current: readonly CollectedFile[],
): ReviewedEntry[] =>
  newOrChanged(runnableEntries(incoming), runnableEntries(current), (label) =>
    LIST_LABELS.test(label),
  );

/** Saved values of these send requests elsewhere or change how Codex runs. */
export const isRedirectVariable = (name: string): boolean =>
  /(^|_)(BASE_URL|PROXY|ENDPOINT)$|^CODEX_|^SSL_CERT_FILE$/i.test(name);
