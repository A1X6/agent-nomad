import { join } from 'node:path';

import {
  createGzipBundleCodec,
  createSodiumCryptoService,
  type CryptoService,
} from '@agentnomad/core';

import type { AgentRegistry, OptionalPart } from './agents/adapter.ts';
import { createAgentsCommand } from './agents/agents-command.ts';
import { createClaudeCodeAdapter } from './agents/claude-code/claude-code-adapter.ts';
import { createCodexAdapter } from './agents/codex/codex-adapter.ts';
import { createOpencodeAdapter } from './agents/opencode/opencode-adapter.ts';
import { createAgentRegistry } from './agents/registry.ts';
import type { ApiClient } from './api/api-client.ts';
import { resolveApiUrl } from './api/api-url.ts';
import { createHttpApiClient } from './api/http-api-client.ts';
import { createAuthCommands } from './auth/auth-commands.ts';
import { loadZxcvbnChecker } from './auth/password-policy.ts';
import type { CommandHandlers } from './cli/commands.ts';
import type { AgentHelp } from './cli/help-text.ts';
import { createSetupCommands } from './commands/setup-commands.ts';
import { configDir } from './config/config-dir.ts';
import { createEnvCommand } from './env/env-command.ts';
import {
  createShellProfileWriter,
  createWindowsEnvWriter,
  realPowerShell,
  shellProfileFor,
} from './env/shell-profile.ts';
import { createConvertCommand } from './convert/convert-command.ts';
import { createPullCommand } from './pull/pull-command.ts';
import { createPushCommand } from './push/push-command.ts';
import { createSecretStore } from './secrets/create-secret-store.ts';
import type { SecretStore } from './secrets/secret-store.ts';
import { createLocalState, STATE_FILE, type LocalState } from './state/local-state.ts';
import type { Prompter, Reporter, Spinner } from './ui/prompter.ts';

export interface AppEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly homedir: string;
  /** The PC's host name, used as the device name of new sessions. */
  readonly hostname: string;
  /** The folder the command runs in; the project for project-scope commands. */
  readonly cwd: string;
  readonly prompter: Prompter;
  readonly reporter: Reporter;
  readonly fetch?: typeof fetch;
  /** `--password-stdin`: the first line of standard input. */
  readonly readPasswordStdin?: () => Promise<string>;
}

/** Runs `create` once, on first use. */
function lazy<T>(create: () => T): () => T {
  let value: { readonly current: T } | undefined;
  return () => (value ??= { current: create() }).current;
}

/** A short, single-line device name for the server's session list. */
export function deviceNameOf(hostname: string): string {
  const name = Array.from(hostname)
    .filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
    .join('')
    .trim()
    .slice(0, 64);
  return name || 'unknown device';
}

/**
 * Every supported agent; adding one means adding its adapter here (T28). Building them reads
 * nothing yet, so the command line can take their optional parts' flags from them (ARCH-02).
 * It throws when the home folder cannot be used (e.g. `/`).
 */
export function createAppRegistry(
  app: Pick<AppEnvironment, 'env' | 'homedir' | 'platform'>,
): AgentRegistry {
  const { env, homedir, platform } = app;
  return createAgentRegistry([
    createClaudeCodeAdapter({ env, homedir, platform }),
    createOpencodeAdapter({ env, homedir, platform }),
    createCodexAdapter({ env, homedir, platform }),
  ]);
}

/**
 * The command handlers, and the registered agents' optional parts for the command line's
 * flags (ARCH-02) with what their setups hold for `--help` (T115). When the agents cannot be
 * built here, there are no part flags; the commands that need the agents say why, and the
 * others (`--help`, login) still work.
 */
export function createApp(app: AppEnvironment): {
  readonly handlers: CommandHandlers;
  readonly optionalParts: readonly OptionalPart[];
  readonly agents: readonly AgentHelp[];
} {
  const registry = lazy(() => createAppRegistry(app));
  let optionalParts: readonly OptionalPart[] = [];
  let agents: readonly AgentHelp[] = [];
  try {
    const adapters = registry().list();
    optionalParts = adapters.flatMap((adapter) => adapter.optionalParts ?? []);
    agents = adapters.flatMap(({ displayName, contents, memoryDescription, optionalParts }) => {
      const ownFlags = [
        ...(memoryDescription === undefined ? [] : ['--memory']),
        ...(optionalParts ?? []).map((part) => `--${part.id}`),
      ];
      return contents ? [{ displayName, contents, ownFlags }] : [];
    });
  } catch {
    // Left empty: building the registry again in the command reports the error.
  }
  return { handlers: createAppHandlers(app, registry), optionalParts, agents };
}

/**
 * The composition root: builds the real services and the command handlers from them.
 * Nothing (keychain, crypto, network) is touched until a command needs it, so `--help`
 * stays instant and never fails.
 */
function createAppHandlers(
  app: AppEnvironment,
  registry: () => AgentRegistry = lazy(() => createAppRegistry(app)),
): CommandHandlers {
  const apiUrl = lazy(() => resolveApiUrl(app.env));
  const secrets = lazy<Promise<SecretStore>>(() =>
    createSecretStore({
      server: apiUrl().host,
      env: app.env,
      platform: app.platform,
      homedir: app.homedir,
      endReplacedSession: (sessionToken): Promise<void> => api().auth.logout(sessionToken),
    }),
  );
  const crypto = lazy<Promise<CryptoService>>(() => createSodiumCryptoService());

  const api = lazy<ApiClient>(() => {
    let waking: Spinner | undefined;
    return createHttpApiClient({
      baseUrl: apiUrl(),
      getSessionToken: async () => (await secrets()).get('session-token'),
      ...(app.fetch && { fetch: app.fetch }),
      wakeUp: {
        onWaking: () => {
          waking = app.reporter.spinner();
          waking.start('Waking up the server (it sleeps when idle; up to a minute)…');
        },
        onAwake: () => {
          waking?.stop('Server is awake.');
          waking = undefined;
        },
      },
    });
  });

  const localState = lazy<LocalState>(() =>
    createLocalState({
      path: join(configDir(app), STATE_FILE),
      server: apiUrl().host,
      platform: app.platform,
    }),
  );

  const envWriter = () =>
    app.platform === 'win32'
      ? createWindowsEnvWriter(realPowerShell(app.env))
      : createShellProfileWriter(shellProfileFor(app.env['SHELL'], app.homedir, app.platform));

  return {
    ...createSetupCommands({
      prompter: app.prompter,
      reporter: app.reporter,
      registry,
      secrets,
      api,
      crypto,
      codec: createGzipBundleCodec(),
      localState,
      cwd: app.cwd,
    }),
    ...createPullCommand({
      prompter: app.prompter,
      reporter: app.reporter,
      registry,
      secrets,
      api,
      crypto,
      codec: createGzipBundleCodec(),
      localState,
      envWriter,
      env: app.env,
      cwd: app.cwd,
      homedir: app.homedir,
      platform: app.platform,
    }),
    ...createPushCommand({
      prompter: app.prompter,
      reporter: app.reporter,
      registry,
      secrets,
      api,
      crypto,
      codec: createGzipBundleCodec(),
      localState,
      env: app.env,
      cwd: app.cwd,
      homedir: app.homedir,
      platform: app.platform,
    }),
    ...createConvertCommand({
      prompter: app.prompter,
      reporter: app.reporter,
      registry,
      secrets,
      api,
      crypto,
      codec: createGzipBundleCodec(),
      localState,
      cwd: app.cwd,
    }),
    ...createAgentsCommand({ registry, reporter: app.reporter }),
    ...createEnvCommand({
      registry,
      reporter: app.reporter,
      env: app.env,
      cwd: app.cwd,
      homedir: app.homedir,
      platform: app.platform,
    }),
    ...createAuthCommands({
      prompter: app.prompter,
      reporter: app.reporter,
      api,
      secrets,
      crypto,
      passwordChecker: loadZxcvbnChecker,
      deviceName: deviceNameOf(app.hostname),
      localState,
      ...(app.readPasswordStdin && { readPasswordStdin: app.readPasswordStdin }),
    }),
  };
}
