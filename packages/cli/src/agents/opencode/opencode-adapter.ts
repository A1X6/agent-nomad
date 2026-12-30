import { readdir } from 'node:fs/promises';

import { BACKUP_MARKER, INCOMING_MARKER } from '@agentnomad/core';

import { ENV_BUNDLE_PATH } from '../../env/env-section.ts';
import { exists, TEMP_MARKER } from '../../system/files.ts';
import type { AgentAdapter, EnvReferenceFiles, ScopeTarget } from '../adapter.ts';
import { agentVersionNotice, compareVersions } from '../notices.ts';
import { nodeDetectorSystem, pathsOf } from '../shared/detector-system.ts';
import { createProgramCli } from '../shared/program-cli.ts';
import { CHATS_GROUP } from '../shared/saved-chats.ts';
import { chatIdOf, chatsNote, collectChats, planChats } from './chats.ts';
import { createOpencodeCollector } from './collector.ts';
import { createOpencodeDetector, findOpencodeExecutable, opencodeConfigDir } from './detector.ts';
import { CONFIG_PATHS, mcpServersIn } from './opencode-config.ts';
import { OPENCODE_CONTENTS } from './opencode-contents.data.ts';
import { OPENCODE_PATHS as DATA } from './opencode-paths.data.ts';
import { createOpencodeRestorer } from './restorer.ts';
import { createOpencodeSessions, type OpencodeSessions } from './session-cli.ts';
import { OPENCODE_ITEMS } from './setup-items.ts';

export interface OpencodeAdapterOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
  /** Clock for backup names; injectable for tests. */
  readonly now?: () => Date;
  /** Where an organization's own settings are; injectable for tests. */
  readonly managedDir?: string;
  /** The chats of this PC; without it, those of the installed OpenCode. */
  readonly sessions?: OpencodeSessions;
}

/** The longest one chat command may take. */
const SESSION_TIMEOUT_MS = 60_000;

/** `{env:NAME}` in the settings files. */
const ENV_REFERENCES: EnvReferenceFiles = {
  mcp: new Set(),
  settings: CONFIG_PATHS,
  ownVariables: new Set(),
  pattern: /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
  servers: (config) => ({
    servers: Object.fromEntries(mcpServersIn(config).map(({ name, server }) => [name, server])),
    rest: Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'mcp')),
  }),
};

/** The folder of settings an organization enforces on this PC (OpenCode's config page). */
function managedFolder({ env, platform }: OpencodeAdapterOptions): string {
  if (platform === 'win32') {
    return pathsOf(platform).join(env['ProgramData'] ?? 'C:\\ProgramData', 'opencode');
  }
  return platform === 'darwin' ? '/Library/Application Support/opencode' : '/etc/opencode';
}

/** OpenCode, version 2: everything agentnomad knows about it. */
export function createOpencodeAdapter(options: OpencodeAdapterOptions): AgentAdapter {
  const system = nodeDetectorSystem(options.env, options.homedir, options.platform);
  const context = {
    baseDir: opencodeConfigDir(system),
    homedir: options.homedir,
    platform: options.platform,
  };
  const path = pathsOf(options.platform);
  const detector = createOpencodeDetector(system);
  const ignored = DATA.global.neverSynced.concat(DATA.global.files, DATA.global.folders);
  const copies = DATA.ignoredCopyPatterns.map((pattern) => new RegExp(pattern));
  const isCopy = (name: string) =>
    [BACKUP_MARKER, INCOMING_MARKER, TEMP_MARKER].some((marker) => name.includes(marker)) ||
    copies.some((pattern) => pattern.test(name));

  const now = options.now ?? (() => new Date());
  const restorer = createOpencodeRestorer({ ...context, now });

  /** OpenCode's own commands for chats; `null` without OpenCode 2 on this PC. */
  async function sessions(): Promise<OpencodeSessions | null> {
    if (options.sessions !== undefined) return options.sessions;
    const [executable, { version }] = await Promise.all([
      findOpencodeExecutable(system),
      detector.detect(),
    ]);
    if (executable === null || version === null || compareVersions(version, '2.0.0') < 0) {
      return null;
    }
    return createOpencodeSessions((env) =>
      createProgramCli(
        executable,
        { platform: options.platform, env: { ...options.env, ...env } },
        { timeoutMs: SESSION_TIMEOUT_MS },
      ),
    );
  }

  /** Entries of OpenCode's folders that agentnomad does not know, so nothing new is missed. */
  async function unknownEntries(target: ScopeTarget): Promise<string[]> {
    const project = target.kind === 'project';
    const folder = project ? path.join(target.projectDir, '.opencode') : context.baseDir;
    const known = new Set(
      project
        ? [
            ...DATA.project.files,
            ...DATA.project.folders,
            ...DATA.project.knownState,
            'node_modules',
          ]
        : [...ignored, ...DATA.global.knownState],
    );
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    return entries
      .filter((entry) => !known.has(entry.name) && !isCopy(entry.name))
      .map(
        (entry) => `${project ? '.opencode/' : ''}${entry.name}${entry.isDirectory() ? '/' : ''}`,
      )
      .sort();
  }

  return {
    id: 'opencode',
    displayName: 'OpenCode',
    detector,
    collector: createOpencodeCollector(context),
    restorer,
    envReferences: ENV_REFERENCES,
    items: {
      ...OPENCODE_ITEMS,
      pickedOnly: {
        group: CHATS_GROUP,
        collect: async (target, wanted) => collectChats(target, await sessions(), wanted),
      },
    },
    contents: OPENCODE_CONTENTS,
    async planRestore(plan) {
      const chosen: string[] = [];
      const chats = await planChats(
        plan,
        { sessions, baseDir: context.baseDir, platform: options.platform, now },
        chosen,
      );
      let written: readonly string[] = [];
      return {
        async restore(onConflict, restoreContext) {
          const reports = [
            await restorer.restore(plan.target, plan.files, onConflict, restoreContext),
            await chats(),
          ];
          written = reports.flatMap((report) => report.written);
          return {
            written,
            skipped: reports.flatMap((report) => report.skipped),
            backups: reports.flatMap((report) => report.backups),
            warnings: reports.flatMap((report) => report.warnings),
          };
        },
        afterRestore({ reporter }) {
          const opening = chatsNote(written);
          if (opening !== null) reporter.info(opening);
          return Promise.resolve();
        },
        summary: {
          files: plan.files.filter(
            ({ path: file }) => file !== ENV_BUNDLE_PATH && chatIdOf(file) === null,
          ).length,
          chosen,
        },
      };
    },
    inspector: {
      unknownEntries,
      async notices(command) {
        const folder = options.managedDir ?? managedFolder(options);
        if (command === 'agents' || !(await exists(folder))) return [];
        return [
          `This PC has OpenCode settings your organization manages (${folder}). They win over your own and are never synced.`,
        ];
      },
      versionNotice: (savedWith, here) => agentVersionNotice('OpenCode', savedWith, here),
    },
  };
}
