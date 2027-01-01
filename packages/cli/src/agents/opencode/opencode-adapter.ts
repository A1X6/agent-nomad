import { readdir } from 'node:fs/promises';

import { BACKUP_MARKER, INCOMING_MARKER } from '@agentnomad/core';

import { ENV_BUNDLE_PATH } from '../../env/env-section.ts';
import { exists, TEMP_MARKER } from '../../system/files.ts';
import type { AgentAdapter, EnvReferenceFiles, ScopeTarget } from '../adapter.ts';
import { agentVersionNotice, compareVersions } from '../notices.ts';
import { nodeDetectorSystem, pathsOf } from '../shared/detector-system.ts';
import { findGit } from '../shared/folder-files.ts';
import { movedFolderNote } from '../shared/moved-folder.ts';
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
import { OPENCODE_TRANSLATOR } from './translator.ts';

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
  const folder = { ...context, displayName: 'OpenCode', usual: '.config/opencode' };
  const path = pathsOf(options.platform);
  const detector = createOpencodeDetector(system);
  const ignored = DATA.global.neverSynced.concat(DATA.global.files, DATA.global.folders);
  const copies = DATA.ignoredCopyPatterns.map((pattern) => new RegExp(pattern));
  const isCopy = (name: string) =>
    [BACKUP_MARKER, INCOMING_MARKER, TEMP_MARKER].some((marker) => name.includes(marker)) ||
    copies.some((pattern) => pattern.test(name));

  const now = options.now ?? (() => new Date());
  const collector = createOpencodeCollector({ ...context, git: () => findGit(system) });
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

  /** What OpenCode also reads in the home folder that this setup does not hold. */
  async function readElsewhere(): Promise<string[]> {
    const at = (...parts: string[]) => exists(path.join(options.homedir, ...parts));
    const notes: string[] = [];
    const claude = [
      ...((await at('.claude', 'skills')) ? ['~/.claude/skills'] : []),
      // Only without an AGENTS.md of its own (its instructions page).
      ...((await at('.claude', 'CLAUDE.md')) &&
      !(await exists(path.join(context.baseDir, 'AGENTS.md')))
        ? ['~/.claude/CLAUDE.md']
        : []),
    ];
    if (claude.length > 0) {
      notes.push(
        `OpenCode also reads ${claude.join(' and ')}. ${claude.length === 1 ? 'It is' : 'They are'} saved with your Claude Code setup, not with this one.`,
      );
    }
    const above = ['opencode.json', 'opencode.jsonc', 'AGENTS.md'];
    const inHomeItself = (
      await Promise.all(above.map(async (name) => ((await at(name)) ? [`~/${name}`] : [])))
    ).flat();
    if (inHomeItself.length > 0) {
      notes.push(
        `OpenCode also reads ${inHomeItself.join(' and ')} for projects in your home folder. agentnomad does not save them there: move what you need to ~/.config/opencode, which counts everywhere.`,
      );
    }
    if (await at('.local', 'share', 'opencode', 'plugins')) {
      notes.push(
        'The plugins of the OpenCode desktop app (~/.local/share/opencode/plugins) are not saved; add them there again.',
      );
    }
    // A project's `.opencode/` is looked for in every folder above it, so also in the home folder.
    const inHome = [...DATA.project.files, ...DATA.project.folders].filter(
      (name) => name !== 'package.json',
    );
    const found = await Promise.all(inHome.map((name) => at('.opencode', name)));
    if (found.includes(true)) {
      notes.push(
        'OpenCode also uses the setup in ~/.opencode for projects in your home folder. agentnomad does not save it there: move it to ~/.config/opencode, which counts everywhere.',
      );
    }
    return notes;
  }

  /** Entries of OpenCode's folder that its settings name (a plugin beside them), so known too. */
  async function namedEntries(target: ScopeTarget, prefix: string): Promise<string[]> {
    const files = await collector.collect(target, { includeMemory: false });
    return files
      .filter((file) => file.path.startsWith(prefix))
      .map((file) => file.path.slice(prefix.length).split('/')[0] ?? '');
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
    const entries = (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(
      (entry) => !known.has(entry.name) && !isCopy(entry.name),
    );
    if (entries.length === 0) return [];
    const named = new Set(await namedEntries(target, project ? '.opencode/' : ''));
    return entries
      .filter((entry) => !named.has(entry.name))
      .map(
        (entry) => `${project ? '.opencode/' : ''}${entry.name}${entry.isDirectory() ? '/' : ''}`,
      )
      .sort();
  }

  return {
    id: 'opencode',
    displayName: 'OpenCode',
    detector,
    collector,
    restorer,
    envReferences: ENV_REFERENCES,
    items: {
      ...OPENCODE_ITEMS,
      pickedOnly: {
        group: CHATS_GROUP,
        collect: async (target, wanted) => collectChats(target, await sessions(), wanted),
      },
    },
    translator: OPENCODE_TRANSLATOR,
    contents: OPENCODE_CONTENTS,
    async planRestore(plan) {
      const chosen: string[] = [];
      const moved = movedFolderNote(folder, plan.files, 'pull');
      if (moved !== null) plan.reporter.warn(moved);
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
            beside: reports.flatMap((report) => report.beside ?? []),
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
        if (command === 'agents') return [];
        const managed = options.managedDir ?? managedFolder(options);
        const notes: string[] = [];
        if (await exists(managed)) {
          notes.push(
            `This PC has OpenCode settings your organization manages (${managed}). They win over your own and are never synced.`,
          );
        }
        if (command === 'push') notes.push(...(await readElsewhere()));
        return notes;
      },
      versionNotice: (savedWith, here) => agentVersionNotice('OpenCode', savedWith, here),
      pushNotes: (files) =>
        [movedFolderNote(folder, files, 'push')].filter((note) => note !== null),
    },
  };
}
