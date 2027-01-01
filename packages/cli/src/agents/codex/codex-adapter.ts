import { readdir, readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

import { BACKUP_MARKER, INCOMING_MARKER } from '@agentnomad/core';

import { ENV_BUNDLE_PATH } from '../../env/env-section.ts';
import { exists, TEMP_MARKER } from '../../system/files.ts';
import { isJsonObject } from '../../system/json.ts';
import type { AgentAdapter, EnvReferenceFiles, ScopeTarget } from '../adapter.ts';
import { agentVersionNotice } from '../notices.ts';
import { envValue, nodeDetectorSystem, pathsOf } from '../shared/detector-system.ts';
import { createFileWriter } from '../shared/file-writer.ts';
import { findGit } from '../shared/folder-files.ts';
import { movedFolderNote } from '../shared/moved-folder.ts';
import { createProgramCli } from '../shared/program-cli.ts';
import { CHATS_GROUP } from '../shared/saved-chats.ts';
import { chatIdOf, chatsNote, collectChats, planChats } from './chats.ts';
import { isConfigPath, isGlobalConfig, variablesIn } from './codex-config.ts';
import { CODEX_CONTENTS } from './codex-contents.data.ts';
import { CODEX_PATHS as DATA } from './codex-paths.data.ts';
import { createCodexCollector } from './collector.ts';
import { codexHome, createCodexDetector, findCodexExecutable } from './detector.ts';
import { planPlugins } from './plugins.ts';
import { createCodexRestorer } from './restorer.ts';
import { CODEX_ITEMS } from './setup-items.ts';
import { CODEX_TRANSLATOR } from './translator.ts';

export interface CodexAdapterOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
  /** Clock for backup names; injectable for tests. */
  readonly now?: () => Date;
  /** Where an organization's own settings are; injectable for tests. */
  readonly managedDir?: string;
}

/** The files with which an organization manages Codex on a PC (its managed configuration page). */
const MANAGED_FILES = ['requirements.toml', 'managed_config.toml', 'config.toml', 'hooks.json'];

function managedFolder({ env, platform }: CodexAdapterOptions): string {
  return platform === 'win32'
    ? pathsOf(platform).join(env['ProgramData'] ?? 'C:\\ProgramData', 'OpenAI', 'Codex')
    : '/etc/codex';
}

/** The variables the settings name, in the form the shared scan looks for. */
const asReferences = (value: unknown) => variablesIn(value).map((name) => `\${${name}}`);

/** Codex: everything agentnomad knows about it. */
export function createCodexAdapter(options: CodexAdapterOptions): AgentAdapter {
  const { homedir, platform } = options;
  const system = nodeDetectorSystem(options.env, homedir, platform);
  const context = { baseDir: codexHome(system), homedir, platform };
  const folder = { ...context, displayName: 'Codex', usual: '.codex' };
  const path = pathsOf(platform);
  const now = options.now ?? (() => new Date());
  const collector = createCodexCollector({ ...context, git: () => findGit(system) });
  const restorer = createCodexRestorer({ ...context, now });
  const writer = createFileWriter({ homedir, platform, now });

  const envReferences: EnvReferenceFiles = {
    mcp: new Set(),
    settings: { has: isConfigPath },
    ownVariables: new Set(['CODEX_HOME', 'CODEX_SQLITE_HOME']),
    servers: ({ mcp_servers: servers, ...rest }) => ({
      servers: Object.fromEntries(
        Object.entries(isJsonObject(servers) ? servers : {}).map(([name, server]) => [
          name,
          asReferences(server),
        ]),
      ),
      rest: asReferences(rest),
    }),
    // Codex reads this file at every start, so its values count as set.
    async values() {
      const text = await readFile(path.join(context.baseDir, '.env'), 'utf8').catch(() => '');
      return Object.fromEntries(
        Object.entries(parseEnv(text)).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value]],
        ),
      );
    },
  };

  /** Codex's command, for the plugins; `null`: it is not on this PC. */
  async function cli() {
    const executable = await findCodexExecutable(system);
    // `CODEX_HOME` is said even when it is the usual one: Codex does not look at `HOME` for it.
    const env = { ...options.env, CODEX_HOME: context.baseDir };
    return executable === null ? null : createProgramCli(executable, { platform, env });
  }

  const patterns = [...DATA.global.knownStatePatterns, ...DATA.ignoredCopyPatterns].map(
    (pattern) => new RegExp(pattern),
  );
  const isCopyOrState = (name: string) =>
    [BACKUP_MARKER, INCOMING_MARKER, TEMP_MARKER].some((marker) => name.includes(marker)) ||
    patterns.some((pattern) => pattern.test(name));

  /** Entries of Codex's folders that agentnomad does not know, so nothing new is missed. */
  async function unknownEntries(target: ScopeTarget): Promise<string[]> {
    const project = target.kind === 'project';
    const folder = project ? path.join(target.projectDir, '.codex') : context.baseDir;
    const { global } = DATA;
    const known = new Set(
      project
        ? [...DATA.project.files, ...DATA.project.folders, ...DATA.project.knownState]
        : [
            ...global.files.map((entry) => entry.split('/')[0] ?? ''),
            ...global.folders,
            ...global.memoryFolders,
            ...global.neverSynced.map((entry) => entry.split('/')[0] ?? ''),
            ...global.knownState,
          ],
    );
    const entries = (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(
      ({ name }) => !known.has(name) && !isCopyOrState(name) && (project || !isGlobalConfig(name)),
    );
    if (entries.length === 0) return [];
    // A script the settings start, or a file they name, is known too.
    const prefix = project ? '.codex/' : '';
    const files = await collector.collect(target, { includeMemory: false });
    const saved = new Set(
      files
        .filter((file) => file.path.startsWith(prefix))
        .map((file) => file.path.slice(prefix.length).split('/')[0]),
    );
    return entries
      .filter(({ name }) => !saved.has(name))
      .map((entry) => `${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`)
      .sort();
  }

  return {
    id: 'codex',
    displayName: 'Codex',
    memoryDescription: 'what Codex learned from earlier chats',
    detector: createCodexDetector(system),
    collector,
    restorer,
    envReferences,
    items: {
      ...CODEX_ITEMS,
      pickedOnly: {
        group: CHATS_GROUP,
        collect: (target, wanted) => collectChats(target, context, wanted),
      },
    },
    translator: CODEX_TRANSLATOR,
    contents: CODEX_CONTENTS,
    async planRestore(plan) {
      const chosen: string[] = [];
      const moved = movedFolderNote(folder, plan.files, 'pull');
      if (moved !== null) plan.reporter.warn(moved);
      const install = await planPlugins(plan, { ...context, cli }, chosen);
      const chats = await planChats(plan, { ...context, writer }, chosen);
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
            beside: reports.flatMap((report) => report.beside ?? []),
            warnings: reports.flatMap((report) => report.warnings),
          };
        },
        async afterRestore(after) {
          await install(after);
          const { reporter } = after;
          if (written.some((file) => /(^|\/)hooks\.json$/.test(file))) {
            reporter.info('Codex runs a hook only after you approve it: open /hooks in Codex.');
          }
          if (
            plan.target.kind === 'project' &&
            written.some((file) => file.startsWith('.codex/'))
          ) {
            reporter.info(
              'Codex uses the settings in .codex/ only in a folder you trust: open Codex here once and accept.',
            );
          }
          const opening = chatsNote(written, plan.target);
          if (opening !== null) reporter.info(opening);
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
        if (command === 'agents') return [];
        const notes: string[] = [];
        const managed = options.managedDir ?? managedFolder(options);
        const own = [
          ...MANAGED_FILES.map((name) => path.join(managed, name)),
          path.join(context.baseDir, 'managed_config.toml'),
        ];
        if ((await Promise.all(own.map(exists))).includes(true)) {
          notes.push(
            `This PC has Codex settings your organization manages (${managed}). They win over your own and are never synced.`,
          );
        }
        if (command !== 'push') return notes;
        if (await exists(path.join(context.baseDir, 'environments.toml'))) {
          notes.push(
            'Codex: environments.toml is not saved. It names machines you work on and may hold their keys; copy it to the other PC yourself.',
          );
        }
        const folder = envValue(system, 'CODEX_HOME')?.trim() ?? '';
        if (folder !== '' && context.baseDir !== path.normalize(folder)) {
          notes.push('CODEX_HOME is not a full path, so ~/.codex is saved instead.');
        }
        return notes;
      },
      versionNotice: (savedWith, here) => agentVersionNotice('Codex', savedWith, here),
      pushNotes: (files) =>
        [movedFolderNote(folder, files, 'push')].filter((note) => note !== null),
    },
  };
}
