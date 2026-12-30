import { stat } from 'node:fs/promises';

import { isJsonObject, strings } from '../../system/json.ts';
import { printableLine } from '../../ui/printable.ts';
import type { AfterRestoreContext, RestorePlanContext } from '../adapter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import type { ProgramCli } from '../shared/program-cli.ts';
import { configIn, MAIN_CONFIG } from './codex-config.ts';

/*
 * The plugins a pulled setup uses: `config.toml` says which, and Codex's own commands install
 * them (`codex plugin add <name>@<source>`). Their files are never copied. What comes with the
 * ChatGPT desktop app is not in a saved setup at all.
 */

const PLUGIN_ID = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/;
/** An address `codex plugin marketplace add` takes; never one that reads as an option. */
const SOURCE = /^[A-Za-z0-9][\w.:/@~+-]*$/;
const REF = /^[A-Za-z0-9][\w./+-]*$/;
const SPARSE = /^[\w.][\w./-]*$/;

/** Where plugins come from: a repository the settings name. */
interface PluginSource {
  readonly name: string;
  readonly args: readonly string[];
}

interface WantedPlugins {
  readonly plugins: readonly string[];
  readonly sources: readonly PluginSource[];
}

/** The plugins turned on in the setup, with the sources to add for them. */
function wantedPlugins(files: RestorePlanContext['files']): WantedPlugins {
  const file = files.find(({ path }) => path === MAIN_CONFIG);
  const config = file === undefined ? null : configIn(file);
  const table = (key: string) => (isJsonObject(config?.[key]) ? Object.entries(config[key]) : []);
  const plugins = table('plugins').flatMap(([id, plugin]) =>
    PLUGIN_ID.test(id) && isJsonObject(plugin) && plugin['enabled'] !== false ? [id] : [],
  );
  const used = new Set(plugins.map((id) => id.slice(id.indexOf('@') + 1)));
  const sources = table('marketplaces').flatMap(([name, value]) => {
    if (!used.has(name) || !isJsonObject(value)) return [];
    const { source, ref } = value;
    if (typeof source !== 'string' || !SOURCE.test(source)) return [];
    const sparse = strings(value['sparse_paths']).filter((path) => SPARSE.test(path));
    return [
      {
        name,
        args: [
          source,
          ...(typeof ref === 'string' && REF.test(ref) ? ['--ref', ref] : []),
          ...sparse.flatMap((path) => ['--sparse', path]),
        ],
      },
    ];
  });
  return { plugins, sources };
}

/** Why a command failed, by what it said: its error, else the first line that is no warning. */
function reasonIn(output: string): string {
  const lines = output.split('\n').map((line) => line.trim());
  const said =
    lines.find((line) => /^error\b/i.test(line)) ??
    lines.find((line) => line !== '' && !/^warning\b/i.test(line));
  return printableLine(said ?? 'no reason given');
}

export interface PluginsDeps {
  /** Codex's command; `null`: it is not on this PC. */
  readonly cli: () => Promise<ProgramCli | null>;
  readonly baseDir: string;
  readonly platform: NodeJS.Platform;
}

/** Asks, before anything is written, which plugins to install; the follow-up installs them. */
export async function planPlugins(
  context: Pick<
    RestorePlanContext,
    'files' | 'target' | 'prompter' | 'reporter' | 'assumeYes' | 'allowCommands'
  >,
  deps: PluginsDeps,
  summary: string[],
): Promise<(after: AfterRestoreContext) => Promise<void>> {
  const nothing = () => Promise.resolve();
  if (context.target.kind !== 'global') return nothing;
  const path = pathsOf(deps.platform);
  const wanted = wantedPlugins(context.files);
  const isHere = async (id: string) => {
    const [name = '', source = ''] = id.split('@');
    const folder = path.join(deps.baseDir, 'plugins', 'cache', source, name);
    return (await stat(folder).catch(() => null))?.isDirectory() === true;
  };
  const here = await Promise.all(wanted.plugins.map(isHere));
  const plugins = wanted.plugins.filter((_id, index) => here[index] !== true);
  if (plugins.length === 0) return nothing;
  const { reporter } = context;
  const how = plugins.map((id) => `  codex plugin add ${id}`);
  const cli = await deps.cli();
  if (cli === null) {
    reporter.warn(
      ['Codex is not on this PC, so its plugins are not installed. Later, run:', ...how].join('\n'),
    );
    return nothing;
  }
  reporter.info(['Plugins to install with Codex:', ...plugins.map((id) => `  ${id}`)].join('\n'));
  const count = `${String(plugins.length)} plugin${plugins.length === 1 ? '' : 's'}`;
  const install =
    context.allowCommands ||
    (!context.assumeYes && (await context.prompter.confirm(`Install ${count}?`, true)));
  if (!install) {
    if (context.assumeYes) {
      reporter.warn(
        'Plugins were not installed: --yes never installs or runs new code; add --allow-commands, or run pull without --yes to choose.',
      );
    }
    return nothing;
  }
  summary.push(`plugins to install: ${plugins.join(', ')}`);

  return async (after) => {
    const failed: string[] = [];
    const run = async (args: readonly string[]) => {
      const done = await cli.run(['plugin', ...args], deps.baseDir);
      return done.exitCode === 0 ? null : reasonIn(`${done.stderr}\n${done.stdout}`);
    };
    const used = new Set(plugins.map((id) => id.slice(id.indexOf('@') + 1)));
    const sources = new Map<string, string | null>();
    for (const { name, args } of wanted.sources.filter((source) => used.has(source.name))) {
      sources.set(name, await run(['marketplace', 'add', ...args]));
    }
    const installed: string[] = [];
    for (const id of plugins) {
      const problem = await run(['add', id]);
      const source = sources.get(id.slice(id.indexOf('@') + 1));
      if (problem === null) installed.push(id);
      else failed.push(`  ${id}: ${source ?? problem}`);
    }
    if (installed.length > 0) after.reporter.success(`Installed ${installed.join(', ')}.`);
    if (failed.length > 0) {
      after.reporter.warn(['Not installed (Codex said why):', ...failed].join('\n'));
    }
  };
}
