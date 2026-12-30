import { readFile } from 'node:fs/promises';

import * as z from 'zod';

import { JsonObjectSchema, parseJsonWith, valueOrNull } from '../../system/json.ts';
import type { Prompter, Reporter } from '../../ui/prompter.ts';
import { pathsOf } from '../shared/detector-system.ts';
import type { ProgramCli } from '../shared/program-cli.ts';
import {
  installedIn,
  readInstalledPlugins,
  type MarketplaceEntry,
  type PluginEntry,
  type PluginManifest,
  type PluginVersions,
} from './plugins.ts';

/** What is already on this PC, so nothing is added twice. */
export interface CurrentPlugins {
  readonly marketplaces: ReadonlySet<string>;
  /** `plugin@marketplace|scope`. */
  readonly installed: ReadonlySet<string>;
}

export interface PluginSyncPlan {
  readonly marketplaces: readonly MarketplaceEntry[];
  readonly plugins: readonly PluginEntry[];
  readonly alreadyInstalled: readonly PluginEntry[];
}

export interface PluginSyncResult {
  readonly installed: readonly string[];
  readonly failed: readonly { readonly what: string; readonly reason: string }[];
  readonly declined: readonly string[];
}

const installKey = (id: string, scope: string) => `${id}|${scope}`;

/** Only what is missing here: marketplaces not added yet, plugins not installed in that scope. */
export function planPluginSync(manifest: PluginManifest, current: CurrentPlugins): PluginSyncPlan {
  const plugins = manifest.plugins.filter(
    (plugin) => !current.installed.has(installKey(plugin.id, plugin.scope)),
  );
  const needed = new Set(plugins.map((plugin) => plugin.id.split('@')[1]));
  return {
    marketplaces: manifest.marketplaces.filter(
      (marketplace) => needed.has(marketplace.name) && !current.marketplaces.has(marketplace.name),
    ),
    plugins,
    alreadyInstalled: manifest.plugins.filter((plugin) =>
      current.installed.has(installKey(plugin.id, plugin.scope)),
    ),
  };
}

/** Reads this PC's `known_marketplaces.json` and `installed_plugins.json`. */
export async function readCurrentPlugins(
  baseDir: string,
  platform: NodeJS.Platform,
  projectDir?: string,
): Promise<CurrentPlugins> {
  const path = pathsOf(platform);
  const knownText = await readFile(
    path.join(baseDir, 'plugins', 'known_marketplaces.json'),
    'utf8',
  ).catch(() => null);
  const known = knownText === null ? null : valueOrNull(parseJsonWith(JsonObjectSchema, knownText));
  const keys = new Set<string>();
  for (const [id, installs] of Object.entries(
    (await readInstalledPlugins(baseDir, platform)) ?? {},
  )) {
    for (const install of installs) {
      // A project install only counts for the project being restored, compared as push
      // compares it (BUG-03: `e:\app` is `E:\app` on Windows).
      const here =
        install.scope === 'user' ||
        (projectDir === undefined
          ? install.projectPath === undefined
          : installedIn(install, projectDir, platform));
      if (here) keys.add(installKey(id, install.scope));
    }
  }
  return { marketplaces: new Set(Object.keys(known ?? {})), installed: keys };
}

/** The JSON result `claude plugin install --json` prints on its last line. */
const InstallResultSchema = z.looseObject({ outcome: z.string(), message: z.string().optional() });

function installOutcome(stdout: string): { ok: boolean; message: string } | null {
  const last = stdout.trim().split(/\r?\n/).pop() ?? '';
  const result = valueOrNull(parseJsonWith(InstallResultSchema, last));
  return result === null ? null : { ok: result.outcome === 'ok', message: result.message ?? '' };
}

/** What pull's plan step asks about saved plugins (T61): nothing is installed here. */
export interface AskPluginSyncDeps {
  readonly manifest: PluginManifest;
  readonly current: CurrentPlugins;
  readonly prompter: Pick<Prompter, 'confirm'>;
  readonly reporter: Pick<Reporter, 'info' | 'warn'>;
  /** `--yes`: never ask; without `allowCommands` nothing is installed (T38). */
  readonly assumeYes?: boolean;
  /** `--allow-commands`: install the list, command-source plugins included, without asking. */
  readonly allowCommands?: boolean;
}

/** What the user agreed to install; installing it asks nothing. */
export interface PluginSyncChoice {
  /** Marketplaces to add first. */
  readonly marketplaces: readonly MarketplaceEntry[];
  /** Plugins to install, in order; a command-source one only after its own yes. */
  readonly plugins: readonly PluginEntry[];
  readonly declined: readonly string[];
}

/**
 * The versions push saved (T100) and a reader of the versions now installed. Claude Code
 * 2.1.296 installs only the latest version of a plugin, so pull names each one that changed.
 */
export interface SavedVersionCheck {
  readonly saved: PluginVersions;
  readonly installed: (plugins: readonly PluginEntry[]) => Promise<PluginVersions | null>;
}

export interface InstallPluginsDeps {
  readonly claude: ProgramCli;
  readonly reporter: Pick<Reporter, 'info' | 'success' | 'warn'>;
  /** Saved versions to compare with what was installed; left out for a bundle without them. */
  readonly versions?: SavedVersionCheck;
  /** Where project-scope plugins are installed; the home folder for a global setup. */
  readonly cwd: string;
  /** Turns an install failure into a clearer reason, e.g. "blocked by your organization" (T31). */
  readonly explainFailure?: (reason: string) => string;
}

/**
 * The questions of a plugin reinstall (T29, T61): shows what is missing, asks once, and asks
 * again for each plugin built by running a command. Installs nothing.
 */
export async function askPluginSync(deps: AskPluginSyncDeps): Promise<PluginSyncChoice> {
  const plan = planPluginSync(deps.manifest, deps.current);
  const nothing: PluginSyncChoice = { marketplaces: [], plugins: [], declined: [] };
  if (plan.plugins.length === 0) {
    if (deps.manifest.plugins.length > 0)
      deps.reporter.info('All saved plugins are already installed.');
    return nothing;
  }

  const list = [
    ...plan.marketplaces.map(
      (marketplace) => `  + marketplace ${marketplace.name}  (${marketplace.add})`,
    ),
    ...plan.plugins.map(
      (plugin) =>
        `  + ${plugin.id}  (${plugin.scope}${plugin.commandSource ? ', runs a command to build' : ''})`,
    ),
  ];
  deps.reporter.info(['Plugins to reinstall with Claude Code:', ...list].join('\n'));
  const count = `${String(plan.plugins.length)} plugin${plan.plugins.length === 1 ? '' : 's'}`;
  const reinstall =
    deps.allowCommands === true ||
    (!deps.assumeYes && (await deps.prompter.confirm(`Reinstall ${count}?`, true)));
  if (!reinstall) {
    if (deps.assumeYes) {
      deps.reporter.warn(
        `Plugins were not reinstalled: --yes never installs or runs new code; add --allow-commands, or run pull without --yes to choose.`,
      );
    }
    return { ...nothing, declined: plan.plugins.map((plugin) => plugin.id) };
  }

  const plugins: PluginEntry[] = [];
  const declined: string[] = [];
  for (const plugin of plan.plugins) {
    // Its own question, unless --allow-commands already accepted code from the setup
    // (--yes alone never gets this far: it reinstalls nothing).
    const accept =
      !plugin.commandSource ||
      deps.allowCommands === true ||
      (await deps.prompter.confirm(
        `${plugin.id} is built by running a command from its marketplace. Allow it?`,
        false,
      ));
    if (accept) plugins.push(plugin);
    else declined.push(plugin.id);
  }
  return { marketplaces: plan.marketplaces, plugins, declined };
}

/** Names each just-installed plugin whose version is not the saved one, one line each (T100). */
async function reportVersionChanges(
  check: SavedVersionCheck,
  installed: readonly PluginEntry[],
  reporter: Pick<Reporter, 'info'>,
): Promise<void> {
  const versionOf = (versions: PluginVersions | null, plugin: PluginEntry) =>
    versions?.plugins.find((entry) => entry.id === plugin.id && entry.scope === plugin.scope)
      ?.version;
  const now = await check.installed(installed);
  const changed = installed.flatMap((plugin) => {
    const was = versionOf(check.saved, plugin);
    const is = versionOf(now, plugin);
    return was !== undefined && is !== undefined && was !== is
      ? [`  ${plugin.id}  was ${was}, now ${is}`]
      : [];
  });
  if (changed.length === 0) return;
  reporter.info(
    [
      'Claude Code installs only the latest version of a plugin, so these changed:',
      ...changed,
    ].join('\n'),
  );
}

/**
 * Installs what the user agreed to (T29, T61): adds the marketplaces, then installs the
 * plugins with Claude Code's own commands. Asks nothing.
 */
export async function installPlugins(
  choice: PluginSyncChoice,
  deps: InstallPluginsDeps,
): Promise<PluginSyncResult> {
  const result = {
    installed: [] as string[],
    failed: [] as { what: string; reason: string }[],
    declined: [...choice.declined],
  };
  if (choice.plugins.length === 0) return result;

  const failedMarketplaces = new Set<string>();
  for (const marketplace of choice.marketplaces) {
    const run = await deps.claude.run(['plugin', 'marketplace', 'add', marketplace.add], deps.cwd);
    if (run.exitCode !== 0) {
      failedMarketplaces.add(marketplace.name);
      const reason = run.stderr.trim() || run.stdout.trim() || `exit code ${String(run.exitCode)}`;
      result.failed.push({
        what: `marketplace ${marketplace.name}`,
        reason: deps.explainFailure?.(reason) ?? reason,
      });
    }
  }

  for (const plugin of choice.plugins) {
    const marketplace = plugin.id.split('@')[1] ?? '';
    if (failedMarketplaces.has(marketplace)) {
      result.failed.push({
        what: plugin.id,
        reason: `marketplace ${marketplace} could not be added`,
      });
      continue;
    }
    const args = ['plugin', 'install', plugin.id, '--scope', plugin.scope, '--json'];
    if (plugin.commandSource) args.push('--yes');
    const run = await deps.claude.run(args, deps.cwd);
    const outcome = installOutcome(run.stdout);
    if (run.exitCode === 0 && (outcome === null || outcome.ok)) {
      result.installed.push(plugin.id);
    } else {
      const reason = outcome?.message || run.stderr.trim() || `exit code ${String(run.exitCode)}`;
      result.failed.push({ what: plugin.id, reason: deps.explainFailure?.(reason) ?? reason });
    }
  }

  if (result.installed.length > 0) {
    deps.reporter.success(`Reinstalled ${result.installed.join(', ')}.`);
    if (deps.versions) {
      const installed = choice.plugins.filter((plugin) => result.installed.includes(plugin.id));
      await reportVersionChanges(deps.versions, installed, deps.reporter);
    }
  }
  for (const failure of result.failed)
    deps.reporter.warn(`Could not install ${failure.what}: ${failure.reason}`);
  return result;
}
