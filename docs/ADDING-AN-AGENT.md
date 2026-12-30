# Adding a new agent

agentnomad supports an agent through an **adapter**: one folder of code that answers "is it
installed, what is its setup, and how is it written back". Adding an agent means adding
one folder and **one line** that registers it. Nothing that exists changes: not Claude
Code's adapter, not push or pull, not encryption, not the server, and not anyone's saved
setups (data is stored per agent).

This guide walks through it with an imaginary agent, **Example CLI** (`example`), whose
setup lives in `~/.example`. Read [ARCHITECTURE.md](ARCHITECTURE.md) sections 4, 6 and 7
first; the OpenCode adapter in `packages/cli/src/agents/opencode/` is the worked example to
start from, and `claude-code/` shows every optional part.

> Want to add an agent with no code at all? That is planned: see
> [data-only agents](ROADMAP.md#v1x-data-only-agents) in the roadmap.

## Overview

```text
packages/cli/src/agents/
├── adapter.ts                  the interfaces you implement (do not change)
├── registry.ts                 the registry (do not change)
├── shared/                     helpers for every adapter (PATH lookup, reading and writing
│                               files, single things, the review, chats)
├── claude-code/                the largest adapter
├── opencode/                   a small, complete adapter: start from this one
├── codex/                      settings in TOML, with parts that belong to one PC
└── example/                    ← your new folder
    ├── example-paths.data.ts   what to sync, skip and refuse, as data
    ├── detector.ts             is it installed? where? which version?
    ├── collector.ts            global and project setups → bundle files
    ├── restore-rules.ts        where each bundle file may go back (or why not)
    ├── restorer.ts             write a pulled setup
    ├── translator.ts           optional: its half of `convert` (see opencode/translator.ts)
    └── example-adapter.ts      puts the parts together
packages/cli/src/app.ts         ← one line: register the adapter
packages/cli/test/example-*.test.ts
```

## Step 1 · Research the agent

Answer these from the agent's current documentation (and by looking at a real install on
each OS) before writing code:

- [ ] **Base folder:** where the global setup lives on macOS, Linux and Windows, and any
      environment variable that moves it (Claude Code: `CLAUDE_CONFIG_DIR`).
- [ ] **Detection:** the command name, how to get its version, other install locations.
- [ ] **Global setup:** which files and folders are the user's setup (settings,
      instructions, skills, commands, prompts, rules).
- [ ] **Project setup:** which files in a project root or project folder belong to the agent.
- [ ] **Never sync:** credentials and logins, history, sessions and transcripts, caches,
      logs, machine-specific state. When unsure, leave it out.
- [ ] **Things that run programs:** hooks, MCP servers, status lines, and the files that
      hold them. These must be shown for review on pull. When the agent publishes a schema of
      its settings, read every key of it, and keep the list in the data file.
- [ ] **Formats:** JSON, TOML, YAML, Markdown. JSON (also with comments) and TOML merge by key today;
      other formats fall back to "keep yours, save theirs next to it" until one is added to core's
      `settings-format.ts`.
- [ ] **Settings of one PC** in the same file as the user's (Codex: trusted folders): keep them out of
      the saved copy, and never change them on restore (see `codex/codex-config.ts`).
- [ ] **Real runs:** what moves the agent's folder for sure? A fake home folder is not enough for every
      agent: Codex on Windows needs `CODEX_HOME`, or it uses the real login.
- [ ] **Extensions or plugins:** reinstall them with the agent's own commands; never copy
      their files.
- [ ] **Organization-managed settings:** files an employer enforces; never sync them, only
      tell the user.

## Step 2 · The paths data file

Put every list in one data file, checked with a Zod schema when loaded, like
`claude-code/claude-code-paths.data.ts`. When the agent adds or moves a file later, this is
the only file to change.

```ts
// packages/cli/src/agents/example/example-paths.data.ts
import * as z from 'zod';

const RAW = {
  version: 1,
  global: {
    files: ['settings.json', 'INSTRUCTIONS.md'],
    folders: ['skills', 'commands'],
    neverSynced: ['credentials.json', 'history.jsonl', 'sessions', 'cache', 'logs'],
  },
  project: {
    rootFiles: ['INSTRUCTIONS.md'],
    folders: ['.example/skills', '.example/commands'],
    neverSynced: ['.git', '.example/local'],
  },
  skippedNames: ['.git', 'node_modules', '.DS_Store', 'Thumbs.db'],
};

const names = z.array(
  z
    .string()
    .min(1)
    .regex(/^[^\\]+$/, 'Use forward slashes'),
);

export const EXAMPLE_PATHS = z
  .strictObject({
    version: z.literal(1),
    global: z.strictObject({ files: names, folders: names, neverSynced: names }),
    project: z.strictObject({ rootFiles: names, folders: names, neverSynced: names }),
    skippedNames: names,
  })
  .parse(RAW);
```

## Step 3 · The detector

Implement `Detector` from `adapter.ts`. Reuse the helpers in `shared/detector-system.ts`:
`findExecutable(system, command)` searches PATH like a shell (PATHEXT on Windows), and
`nodeDetectorSystem(env, homedir, platform)` gives the real file system and a safe
`--version` runner (no shell, time-limited).

```ts
// packages/cli/src/agents/example/detector.ts
import { join } from 'node:path';

import type { DetectedAgent, Detector } from '../adapter.ts';
import { findExecutable, type DetectorSystem } from '../shared/detector-system.ts';

export const exampleBaseDir = (system: DetectorSystem) =>
  system.env['EXAMPLE_HOME']?.trim() || join(system.homedir, '.example');

export function createExampleDetector(system: DetectorSystem): Detector {
  return {
    async detect(): Promise<DetectedAgent> {
      const baseDir = exampleBaseDir(system);
      const command = await findExecutable(system, 'example');
      const installed = command !== null || (await system.isDirectory(baseDir));
      const version = command ? await system.runVersion(command) : null;
      return {
        installed,
        baseDir: installed ? baseDir : null,
        version: version?.match(/\d+\.\d+\.\d+/)?.[0] ?? null,
      };
    },
  };
}
```

## Step 4 · The collector

Implement `Collector`: return `CollectedFile`s whose `path` is relative to the base folder
(global) or the project root (project), with forward slashes. `createFileGatherer` from
`shared/file-gathering.ts` reads single files and walks folders (following links once,
never into a folder for keys and logins, skipping the clutter your data file names and
agentnomad's own backup copies).

```ts
// packages/cli/src/agents/example/collector.ts
import type { CollectedFile, Collector } from '../adapter.ts';
import { underFolder } from '../shared/bundle-paths.ts';
import { createFileGatherer, uniqueByPath } from '../shared/file-gathering.ts';
import { EXAMPLE_PATHS } from './example-paths.data.ts';

export function createExampleCollector(options: {
  baseDir: string;
  platform: NodeJS.Platform;
}): Collector {
  const files = createFileGatherer(options.platform, {
    skippedNames: new Set(EXAMPLE_PATHS.skippedNames),
  });
  const { path } = files;

  return {
    async collect(target) {
      const found: CollectedFile[] = [];
      const scope = target.kind === 'global' ? EXAMPLE_PATHS.global : EXAMPLE_PATHS.project;
      const root = target.kind === 'global' ? options.baseDir : target.projectDir;
      const excluded = (bundlePath: string) =>
        scope.neverSynced.some((entry) => underFolder(bundlePath, entry));

      const single =
        target.kind === 'global' ? EXAMPLE_PATHS.global.files : EXAMPLE_PATHS.project.rootFiles;
      for (const name of single) {
        const file = await files.readIfFile(path.join(root, ...name.split('/')), name);
        if (file) found.push(file);
      }
      for (const folder of scope.folders) {
        found.push(...(await files.walk(path.join(root, ...folder.split('/')), folder, excluded)));
      }
      return uniqueByPath(found);
    },
  };
}
```

Collect only what is listed (an allowlist). Anything the agent adds later stays out until
the data file lists it; that is what keeps credentials out.

## Step 5 · Restore rules and the restorer

**Restore rules** are a pure function: for each bundle path, where it goes, or why it is
refused. Allow only what your collector could have produced. This is what stops a damaged
or tampered bundle from writing credentials, state or files outside the setup. See
`claude-code/restore-rules.ts`; names Windows cannot hold are refused with core's
`windowsNameProblem` (`path-resolver.ts`).

**The restorer** also tells pull's plan step what to ask before anything is written, and
never asks anything itself:

- `reviewRunnable(files, current)`: what in the pulled files runs programs (hooks, MCP
  servers, the scripts they run) and is new or changed against this PC. Pull lists these
  and asks; this is the main safety step of pull, so list everything the agent runs.
- `conflicts(files, current)`: each file here that differs, in the order `restore` meets
  them, with the question (`overwriteAllowed`, and a `message` when the default
  "`<path>` already exists here and is different." does not fit).
- `isRedirectVariable(name)`: saved environment variables that send programs' requests
  elsewhere (a proxy, another endpoint); pull gives them their own question.

It implements `Restorer.restore(target, files, onConflict, context)`:

1. For each file, ask the restore rules; report refused ones in `warnings`.
2. Skip files that are identical to what is on disk.
3. For a different existing file, call `onConflict(path, question)`: it answers from what
   the plan asked (or `--merge` / `--overwrite` / `--yes`). Use `createMergeStrategies`
   and `selectMergeStrategy` from `@agentnomad/core` to plan merge and overwrite (with a
   timestamped backup): pass it the merges your formats need in a `MergeChoices` (Claude
   Code: `[jsonMerge]`); anything none of them handles is kept side by side. A merge for
   another format (TOML, Markdown) is one more `MergeStrategy` in that list.
4. Write atomically (temporary file, then rename), keep a replaced file's permissions,
   use LF for scripts (CRLF for `.bat`/`.cmd` on Windows), set the executable bit on
   macOS and Linux.
5. Return what was written, skipped and backed up.

`claude-code/restorer.ts` does all of this for Claude Code. When the second adapter is
written, move its generic parts (atomic writes, line endings, permissions, the conflict
loop) into a shared `agents/shared/` module rather than copying them.

## Step 6 · Optional parts

- **`inspector.unknownEntries(target)`:** entries in the agent's folder that the data file
  does not know, so push can tell the user (see `claude-code/unknown-files.ts`).
- **`inspector.notices('push' | 'pull' | 'agents')`:** anything to point out, such as
  organization-managed settings (see `claude-code/managed-settings.ts`).
- **`inspector.versionNotice(savedWith, here, files)`:** what pull says about the version a
  setup was saved with (`agentVersionNotice` in `agents/notices.ts` is the usual text), and
  what in `files` this version cannot run (Claude Code: mods).
- **`inspector.pushNotes(files)`:** lines push's summary adds about the collected files, such
  as the plugins among them (see `skillsPluginsNote` in `claude-code/skills-dir-plugins.ts`).
- **`optionalParts`:** what push asks about, as data (an id, its scope, `defaultYes`, the
  question's default and what `--yes` does, what there is, the question, and `flagHelp`, the
  help for `--<id>` / `--no-<id>` in push and pull); the collector gets the chosen ids in
  `options.include`. The command line builds the flags from the registered adapters: nothing
  to add in `cli/`.
- **`items`:** how a setup splits into single things (a skill, an MCP server) under groups, so
  the user can add, update, remove or restore one; `--only` and `--remove` take their ids.
  `split(files)` must put every file in a thing, and give a part of a shared JSON file as an
  object with only that part (see `claude-code/setup-items.ts`). Joining them back is shared
  code (`items/setup-items.ts`). Without it, a setup is saved and restored whole.
  `pickedOnly` is for things that must never be part of "everything" (past chats): mark them
  `pickedOnly` in `split`, and write them in `planRestore` (see `claude-code/chats.ts`).
- **`contents`:** what a setup always, optionally and never holds, in the words of `--help`
  (see `claude-code/claude-code-contents.data.ts`); `push --help` and `pull --help` show it
  under "What is saved" and "What is restored". Without it, the agent has no such section.
- **`memoryDescription`:** what push's memory question names.
- **`envReferences`:** which bundle files hold MCP servers (`mcp`) and settings with an
  `env` block (`settings`) that can use `${VAR}`, the variables the agent sets itself
  (`ownVariables`), and an optional `label` for messages. Push offers to save the values
  these files use and `agentnomad env` lists them; without it, both find none (see
  `claude-code/env-files.ts`).
- **`planRestore(context)`:** the agent's own questions in pull's plan step, before anything
  is written, such as reinstalling extensions with the agent's own commands. It returns how
  to write the setup (usually the restorer's `restore`) and a follow-up that runs after
  writing and gets no prompter. Respect `context.assumeYes` and `context.allowCommands`:
  without `allowCommands`, never install or run anything unasked. When its questions leave
  part of the setup out, it returns `declined: true`, so a later push asks first. Fill
  `summary` (`files`: how many files it writes; `chosen`: one line per choice, e.g.
  `--<part> yes (names)`) so pull's summary before `Restore it now?` shows them (review 15
  UX-01).

## Step 7 · Put the adapter together

```ts
// packages/cli/src/agents/example/example-adapter.ts
import type { AgentAdapter } from '../adapter.ts';
import { nodeDetectorSystem } from '../shared/detector-system.ts';
import { createExampleCollector } from './collector.ts';
import { createExampleDetector, exampleBaseDir } from './detector.ts';
import { createExampleRestorer } from './restorer.ts';

export function createExampleAdapter(options: {
  env: Readonly<Record<string, string | undefined>>;
  homedir: string;
  platform: NodeJS.Platform;
}): AgentAdapter {
  const system = nodeDetectorSystem(options.env, options.homedir, options.platform);
  const baseDir = exampleBaseDir(system);
  return {
    id: 'example',
    displayName: 'Example CLI',
    detector: createExampleDetector(system),
    collector: createExampleCollector({ baseDir, platform: options.platform }),
    restorer: createExampleRestorer({
      baseDir,
      homedir: options.homedir,
      platform: options.platform,
    }),
  };
}
```

The `id` is permanent: it is part of every saved bundle's key. Use lowercase letters,
digits and dashes.

Import only `../adapter.ts`, `../shared/` and generic code (`../../system/`, `@agentnomad/core`),
never another adapter's folder: a lint rule in `eslint.config.js` refuses it, so a change
made for one agent cannot change another. A helper two adapters need goes in `shared/`.

## Step 8 · Register it (the one line)

In `packages/cli/src/app.ts`, add the adapter to the registry list in `createAppRegistry`:

```ts
createAgentRegistry([
  createClaudeCodeAdapter({ /* … */ }),
  createExampleAdapter({ env: app.env, homedir: app.homedir, platform: app.platform }),
]),
```

That is all the wiring. `agentnomad agents` now lists Example CLI; push and pull offer it
when it is installed or has saved setups; `--agent example` selects it.

## Step 9 · Tests

Copy the patterns from `packages/cli/test/claude-code-*.test.ts`:

- **Data file:** the schema accepts it; every list uses forward slashes.
- **Detector:** installed via the command, via the folder only, not installed; the folder
  environment variable; version parsing. Use a fake `DetectorSystem`, never the real PC.
- **Collector:** against a real temporary folder with a realistic setup, including files
  that must **never** be collected (credentials, history). Assert they are absent.
- **Restore rules:** every never-synced entry and unsafe path is refused, with its reason.
- **Restorer:** a round trip (collect on one fake PC, restore on another with a different
  home folder), conflicts (merge, overwrite with backup, skip), per-OS line endings and
  permissions.
- **End to end (recommended):** add the agent's files to `packages/e2e/src/steps.ts`, so the
  cross-OS chains push them on one OS and check them on another, and add its secrets to the
  plaintext check.

Tests must never read or write the real home folder or keychain: use temporary folders and
the fakes the existing tests use.

## Step 10 · Before opening a pull request

- [ ] `pnpm check` passes (typecheck, lint, format, tests).
- [ ] `pnpm test:e2e` passes.
- [ ] Push and pull tried by hand on at least two operating systems (a temporary home
      folder is enough), including a pull onto a PC that already has a different setup.
- [ ] Anything that runs programs is shown by pull before it is written: your restorer's
      `reviewRunnable` lists it (Claude Code's is `claude-code/command-review.ts`).
- [ ] `pnpm lint` passes: `push/`, `pull/`, `cli/`, `env/` and `commands/` (and every other
      generic folder) must not import your folder.
- [ ] README (supported agents), [ROADMAP.md](ROADMAP.md) and
      [ARCHITECTURE.md](ARCHITECTURE.md) (file reference) updated.
- [ ] The [threat model](security/threat-model.md) still holds: no credentials collected,
      nothing runs unseen.

## What you do not touch

| Part                                                 | Why it keeps working                                                  |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| `push`, `pull`, `list`, `status`, `delete`, `agents` | They only use the registry and the adapter interfaces.                |
| Encryption, bundles, project names (`core`)          | Agent-independent; the agent id is just part of the bundle's context. |
| The API and the database (`server`)                  | They store opaque ciphertext per agent and scope.                     |
| The contracts                                        | `AgentIdSchema` accepts any lowercase id.                             |
| Other adapters and their users' saves                | Data is stored per agent.                                             |
