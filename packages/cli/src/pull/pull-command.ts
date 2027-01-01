import {
  type Bundle,
  type BundleFile,
  type BundleScope,
  type SourceOs,
} from '@agentnomad/contracts';
import { INCOMING_MARKER, type BundleCodec, type CryptoService } from '@agentnomad/core';

import {
  chosenAgent,
  type AgentAdapter,
  type AgentRegistry,
  type AgentRestorePlan,
  type ChosenAgent,
  type CollectedFile,
  type ConflictChoice,
  type ConflictResolver,
  type DetectedAgent,
  type ScopeTarget,
} from '../agents/adapter.ts';
import { showNotices } from '../agents/notices.ts';
import type { ApiClient } from '../api/api-client.ts';
import { readDataKey, withSession } from '../auth/local-session.ts';
import type { CommandHandlers, PullOptions } from '../cli/commands.ts';
import { QUESTION_REASON } from '../cli/help-text.ts';
import { checkProjectFolder, ProjectFolderError } from '../cli/project-folder.ts';
import { finishSetups, setupLabel, type SetupOutcome } from '../cli/setup-outcomes.ts';
import { agentEnv } from '../env/env-references.ts';
import { planEnvRestore, warnNotSaved, writeEnvValues } from '../env/env-restore.ts';
import { ENV_BUNDLE_PATH, parseEnvSection, type EnvSection } from '../env/env-section.ts';
import type { EnvWriter } from '../env/shell-profile.ts';
import { askForPull, askHow, pickedFiles, type HowToChoose } from '../items/choose-items.ts';
import {
  compareSetups,
  envNamesIn,
  groupsOf,
  holdsPicked,
  idsNamed,
  portableBundleFiles,
  portableFiles,
  splitSetup,
  UnknownItemsError,
  unmatchedNames,
  type ListedItem,
} from '../items/setup-items.ts';
import {
  fromBundleFiles,
  localPathResolver,
  toBundleFiles,
  preferLocalEquivalents,
  rawFiles,
} from '../push/bundle-files.ts';
import type { SecretStore } from '../secrets/secret-store.ts';
import type { LocalState } from '../state/local-state.ts';
import { countingPrompter } from '../ui/counting-prompter.ts';
import { printableLine } from '../ui/printable.ts';
import type { Prompter, Reporter } from '../ui/prompter.ts';
import { pullSummary, restoreQuestion } from './pull-summary.ts';
import { downloadSetup, listSavedSetups, type SavedSetup } from './saved-setups.ts';

export interface PullDeps {
  readonly prompter: Prompter;
  /**
   * Asks "everything or choose": its own, so answering "everything" does not count as a question
   * that makes pull show its summary and ask again (T115).
   */
  readonly howPrompter?: Prompter;
  readonly reporter: Reporter;
  readonly registry: () => AgentRegistry;
  readonly secrets: () => Promise<SecretStore>;
  readonly api: () => ApiClient;
  readonly crypto: () => Promise<CryptoService>;
  readonly codec: BundleCodec;
  readonly localState: () => LocalState;
  readonly envWriter: () => EnvWriter;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** A project is restored into this folder. */
  readonly cwd: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

/** What the apply step gets: no prompter, so it cannot ask anything (T59). */
export type PullApplyDeps = Omit<PullDeps, 'prompter' | 'howPrompter'>;

/** The logged-in session and the data key, for the length of one pull. */
export interface PullKeys {
  readonly secrets: SecretStore;
  readonly crypto: CryptoService;
  readonly dataKey: Uint8Array;
}

type ScopeChoice = 'global' | 'project' | 'both';

/** What the user picked from a saved setup, when they chose single things. */
interface Picked {
  /** The bundle entries to restore instead of all of them. */
  readonly files: BundleFile[];
  /** Differing things not picked: their saved copies stay when this PC pushes. */
  readonly leftOut: readonly string[];
  /** Picking a claude.ai copy, plugin data or a saved value is the yes to adding it. */
  readonly parts: ReadonlyMap<string, boolean>;
  readonly envNames: readonly string[];
}

/** A setup downloaded, checked and reviewed. */
interface Prepared {
  readonly picked: Picked | null;
  readonly adapter: AgentAdapter;
  readonly setup: SavedSetup;
  readonly bundle: Bundle;
  readonly revision: number;
  readonly target: ScopeTarget;
  readonly files: CollectedFile[];
  /** What this PC has now, as the collector sees it. */
  readonly current: readonly CollectedFile[];
  /** The user declined commands it holds, so they were left out. */
  readonly declined: boolean;
  /** What only a file here says, by its path: gone when the file is replaced. */
  readonly removed: ReadonlyMap<string, readonly string[]>;
}

const differs = (path: string) => `${printableLine(path)} already exists here and is different.`;

/** One setup the plan will restore, with every answer the restore needs (T59). */
export interface PlannedRestore {
  readonly adapter: AgentAdapter;
  /** E.g. `Claude Code global setup`. */
  readonly name: string;
  readonly setup: SavedSetup;
  readonly revision: number;
  readonly sourceOs: SourceOs;
  readonly target: ScopeTarget;
  readonly files: readonly CollectedFile[];
  readonly declined: boolean;
  /** The answer for each file here that differs, by bundle path. */
  readonly conflicts: ReadonlyMap<string, ConflictChoice>;
  /** Saved environment values to add, already chosen. */
  readonly env: { readonly section: EnvSection; readonly toAdd: readonly string[] } | null;
  /** Ids of things that were not picked and differ here, noted for this PC's next push. */
  readonly leftOut?: readonly string[];
  /** The saved copy holds things only picked by themselves (chats), noted for the next push. */
  readonly hasPicked?: boolean;
  /** The agent's own answers for this setup: how to write it and what follows (T61). */
  readonly agentPlan: AgentRestorePlan;
}

/** Every answer pull needs, gathered before the first file is written (T59). */
export interface PullPlan {
  readonly restores: readonly PlannedRestore[];
  /** Setups already decided while planning: skipped. */
  readonly outcomes: readonly SetupOutcome[];
  /** The answer for every file from flags or "… all remaining files", if one was given. */
  readonly conflictAnswer: ConflictChoice | undefined;
}

type ConflictAnswer = ConflictChoice | 'merge-all' | 'overwrite-all' | 'skip-all';

/** "… all remaining files": the answer that then holds for every file (`--merge` and the rest). */
const FOR_ALL: Readonly<Record<'merge-all' | 'overwrite-all' | 'skip-all', ConflictChoice>> = {
  'merge-all': 'merge',
  'overwrite-all': 'overwrite',
  'skip-all': 'skip',
};

const describe = (adapter: AgentAdapter, setup: SavedSetup) =>
  setupLabel(adapter.displayName, setup.projectName);

/**
 * Pull's plan step (T59): chooses saved setups, downloads and checks them, and asks every
 * question before anything is written: an older copy, what would run programs, each file
 * here that differs, saved environment values, and each agent's own questions (T61). Without
 * a terminal, a question the flags leave open stops pull here (T46).
 */
export function createPullPlanner(deps: PullDeps) {
  const { prompter, reporter } = deps;

  async function chooseAgents(
    saved: readonly SavedSetup[],
    options: PullOptions,
  ): Promise<ChosenAgent[]> {
    const withSetups: { adapter: AgentAdapter; found: DetectedAgent }[] = [];
    for (const adapter of deps.registry().list()) {
      if (!saved.some((setup) => setup.agent === adapter.id)) continue;
      const found = await adapter.detector.detect();
      withSetups.push({ adapter, found });
    }
    if (options.agents) {
      return options.agents.map((id) => {
        const match = withSetups.find((entry) => entry.adapter.id === id);
        if (!match) {
          throw new Error(
            `No saved setup for agent "${id}". Run \`agentnomad list\` to see your saved setups.`,
          );
        }
        return chosenAgent(match);
      });
    }
    if (withSetups.length <= 1 || options.yes) {
      return withSetups.map(chosenAgent);
    }
    const count = (id: string) => saved.filter((setup) => setup.agent === id).length;
    const chosen = await prompter.multiselect(
      `Which agents? ${QUESTION_REASON.agents}`,
      withSetups.map((entry) => ({
        value: entry.adapter.id,
        label: entry.adapter.displayName,
        hint: `${entry.found.installed ? 'installed' : 'not installed here'}, ${String(count(entry.adapter.id))} saved`,
      })),
      { required: true, initial: withSetups.map((entry) => entry.adapter.id) },
    );
    return withSetups.filter((entry) => chosen.includes(entry.adapter.id)).map(chosenAgent);
  }

  async function chooseSetups(
    agent: ChosenAgent,
    saved: readonly SavedSetup[],
    options: PullOptions,
  ): Promise<SavedSetup[]> {
    const { adapter } = agent;
    // A project is never restored into the home folder or the agent's own folder: its
    // `.claude/` there is the global setup (BUG-05).
    const refusal = checkProjectFolder(deps.cwd, agent, deps, options.project !== undefined);
    const mine = saved.filter((setup) => setup.agent === adapter.id);
    const global = mine.find((setup) => setup.projectName === null);
    const projects = mine.filter((setup) => setup.projectName !== null);

    let choice: ScopeChoice;
    if (options.global || options.project !== undefined) {
      choice =
        options.global && options.project !== undefined
          ? 'both'
          : options.global
            ? 'global'
            : 'project';
    } else if (projects.length === 0) {
      choice = 'global';
    } else if (!global) {
      if (refusal !== null) throw new ProjectFolderError(deps.cwd, refusal);
      choice = 'project';
    } else if (options.yes || refusal !== null) {
      // --yes alone restores the global setup; a project is picked with --project.
      choice = 'global';
    } else {
      choice = await prompter.select(
        `${adapter.displayName}: what to restore? ${QUESTION_REASON.scopePull}`,
        [
          { value: 'global', label: 'Global setup' },
          { value: 'project', label: 'A project', hint: `into this folder: ${deps.cwd}` },
          { value: 'both', label: 'Both' },
        ],
      );
    }

    const chosen: SavedSetup[] = [];
    if (choice !== 'project') {
      if (!global) throw new Error(`There is no saved ${adapter.displayName} global setup.`);
      chosen.push(global);
    }
    if (choice !== 'global') {
      let project: SavedSetup | undefined;
      if (options.project !== undefined) {
        project = projects.find((setup) => setup.projectName === options.project);
        if (!project) {
          const names = projects.map((setup) => setup.projectName).join(', ') || 'none';
          throw new Error(
            `No saved ${adapter.displayName} project named "${options.project}". Saved: ${names}.`,
          );
        }
      } else if (projects.length === 1) {
        project = projects[0];
      } else {
        const remembered = await deps.localState().projectNameFor(deps.cwd);
        const pick = await prompter.select(
          'Which project? It is restored into this folder.',
          projects
            .map((setup) => ({
              value: setup.scopeKey,
              label: setup.projectName ?? '',
              ...(setup.projectName === remembered && { hint: 'saved from this folder' }),
            }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        );
        project = projects.find((setup) => setup.scopeKey === pick);
      }
      if (project) chosen.push(project);
    }
    return chosen;
  }

  /**
   * Per file: merge, overwrite, skip; "… all remaining" answers the rest; `--merge`,
   * `--overwrite` or `--skip-existing` answer all.
   * `fixed()` is the answer that holds for every file from now on, if there is one.
   */
  function conflictAsker(options: PullOptions) {
    let sticky: ConflictChoice | undefined = options.conflict;
    const fixed = () => sticky ?? (options.yes ? 'merge' : undefined);
    const ask: ConflictResolver = async (path, question) => {
      const answer = fixed();
      if (answer !== undefined)
        return answer === 'overwrite' && !question.overwriteAllowed ? 'merge' : answer;
      const chosen: ConflictAnswer = await prompter.select(question.message ?? differs(path), [
        {
          value: 'merge',
          label: 'Merge',
          hint: 'JSON: combine keys; other files: keep yours, add theirs next to it',
        },
        ...(question.overwriteAllowed
          ? [{ value: 'overwrite' as const, label: 'Overwrite', hint: 'a backup is kept' }]
          : []),
        { value: 'skip', label: 'Skip', hint: 'leave it as it is' },
        { value: 'merge-all', label: 'Merge all remaining files' },
        ...(question.overwriteAllowed
          ? [{ value: 'overwrite-all' as const, label: 'Overwrite all remaining files' }]
          : []),
        { value: 'skip-all', label: 'Skip all remaining files' },
      ]);
      if (chosen === 'merge-all' || chosen === 'overwrite-all' || chosen === 'skip-all') {
        sticky = FOR_ALL[chosen];
        return sticky;
      }
      return chosen;
    };
    return { ask, fixed };
  }

  /** Which things of one saved setup to restore: ticked in a list, or named by `--only`. */
  async function pick(
    adapter: AgentAdapter,
    setup: SavedSetup,
    bundle: Bundle,
    current: readonly CollectedFile[],
    how: Exclude<HowToChoose, { kind: 'all' }>,
  ): Promise<Picked | null> {
    const rules = adapter.items;
    if (rules === undefined) return null;
    const saved = splitSetup(rules, rawFiles(bundle.files));
    const here = splitSetup(
      rules,
      portableFiles(current, localPathResolver(deps.platform, deps.homedir)),
    );
    const listed = compareSetups(groupsOf(rules), here, saved).filter(
      ({ state }) => state !== 'only-here',
    );
    const ids =
      how.kind === 'named'
        ? idsNamed(how.only, listed)
        : await askForPull(
            prompter,
            describe(adapter, setup),
            groupsOf(rules),
            listed,
            new Set(await deps.localState().leftOutOf(adapter.id, setup.scopeKey)),
          );
    const chosen = listed.filter(({ item }) => ids.has(item.id));
    const names = (entries: readonly ListedItem[]) => entries.map(({ item }) => item.id);
    if (how.kind === 'named') {
      const unknown = unmatchedNames(how.only, listed);
      if (unknown.length > 0) throw new UnknownItemsError('--only', unknown, names(listed));
    }
    return {
      files: portableBundleFiles(pickedFiles(saved, here, ids)),
      leftOut: names(listed.filter(({ item, state }) => !ids.has(item.id) && state !== 'same')),
      parts: new Map(chosen.flatMap(({ item }) => (item.part ? [[item.part, true] as const] : []))),
      envNames: envNamesIn(ids),
    };
  }

  /**
   * Everything about one setup that comes before writing: download and check it, and ask
   * about an older copy and about what would run programs. An outcome: it is skipped.
   */
  async function prepareOne(
    adapter: AgentAdapter,
    version: string | null,
    setup: SavedSetup,
    keys: PullKeys,
    options: PullOptions,
    how: HowToChoose,
  ): Promise<Prepared | SetupOutcome> {
    const spinner = reporter.spinner();
    spinner.start(`Downloading and decrypting the ${describe(adapter, setup)}…`);
    let downloaded;
    try {
      downloaded = await withSession(keys.secrets, () =>
        downloadSetup(setup, {
          api: deps.api(),
          crypto: keys.crypto,
          codec: deps.codec,
          dataKey: keys.dataKey,
        }),
      );
    } finally {
      spinner.stop();
    }
    const { bundle, revision } = downloaded;

    // Older than what this PC already had (T38): deleted and saved again from another PC,
    // or a server sending an old copy. Never restored without a yes from the user.
    const known = await deps.localState().revisionOf(adapter.id, setup.scopeKey);
    if (known !== null && revision < known) {
      const note = `The saved ${describe(adapter, setup)} is revision ${String(revision)}, older than revision ${String(known)} that this PC already had. Either it was deleted and saved again from another PC, or the server is sending an old copy.`;
      reporter.warn(note);
      if (options.yes || !(await prompter.confirm('Restore this older copy anyway?', false))) {
        reporter.info(`Skipped the ${describe(adapter, setup)}.`);
        return options.yes
          ? {
              setup: describe(adapter, setup),
              result: 'not-done',
              reason: `the saved copy (revision ${String(revision)}) is older than the one this PC had (revision ${String(known)})`,
            }
          : { setup: describe(adapter, setup), result: 'declined' };
      }
    }

    const scope: BundleScope = bundle.scope;
    const target: ScopeTarget =
      scope.kind === 'global' ? { kind: 'global' } : { kind: 'project', projectDir: deps.cwd };
    const resolver = localPathResolver(deps.platform, deps.homedir);
    // What this PC has now: files that only differ in the home path's slashes stay as they
    // are, and anything that runs programs and is new here is confirmed before writing.
    const current = await adapter.collector.collect(target, { includeMemory: true });
    const picked = how.kind === 'all' ? null : await pick(adapter, setup, bundle, current, how);
    const entries = picked?.files ?? bundle.files;
    if (entries.length === 0) {
      reporter.info(`Nothing was picked from the ${describe(adapter, setup)}.`);
      return { setup: describe(adapter, setup), result: 'declined' };
    }
    let files = fromBundleFiles(entries, resolver);
    const versionNote =
      adapter.inspector?.versionNotice?.(bundle.agentVersion, version, files) ?? null;
    if (versionNote !== null) reporter.warn(versionNote);

    files = preferLocalEquivalents(entries, files, current, resolver);
    // Both as a saved copy says them: a path of this PC may be written in several ways.
    const asSaved = (from: readonly CollectedFile[]) =>
      fromBundleFiles(toBundleFiles(from, resolver), resolver);
    const [incoming, here] = [asSaved(files), asSaved(current)];
    // Known to be merged: then only what the merge changes here counts.
    const isMerge = options.conflict === 'merge' || (options.yes && options.conflict === undefined);
    const review = adapter.restorer.reviewRunnable(incoming, here, {
      replaces: options.conflict === 'overwrite',
      ...(isMerge && { merged: adapter.restorer.merged(incoming, here) }),
    });
    /** What only each file here says, which is gone when it is replaced: said in its question. */
    const shown = new Set(review.map((entry) => `${entry.file} ${entry.removes ?? ''}`));
    const removed = new Map<string, string[]>();
    for (const { file, removes } of adapter.restorer.reviewRunnable(incoming, here, {
      replaces: true,
    })) {
      if (removes === undefined || shown.has(`${file} ${removes}`)) continue;
      removed.set(file, [...(removed.get(file) ?? []), removes]);
    }
    let declined = false;
    if (review.length > 0) {
      reporter.info(
        [
          `The ${describe(adapter, setup)} would add or change these, which run programs on this PC:`,
          ...review.map(
            (entry) =>
              `  ${entry.change === 'new' ? '+' : '~'} ${printableLine(entry.label)}: ${printableLine(entry.command)}${entry.change === 'changed' ? '  (changed)' : ''}`,
          ),
        ].join('\n'),
      );
      // --yes never accepts new code by itself (T38): only --allow-commands does.
      const allow =
        options.allowCommands === true ||
        (!options.yes && (await prompter.confirm('Allow them?', false)));
      if (!allow) {
        declined = true;
        const blocked = new Set(review.map((entry) => entry.file));
        files = files.filter((file) => !blocked.has(file.path));
        reporter.warn(
          `Skipped ${[...blocked].map(printableLine).join(', ')}: they hold those commands or are run by them. The rest is restored.${options.yes ? ' --yes never accepts new commands; add --allow-commands to accept them.' : ''}`,
        );
      }
    }

    return { adapter, setup, bundle, revision, target, files, current, declined, picked, removed };
  }

  /** The answer for each file that is here and differs, as the agent's restorer lists them. */
  async function answerConflicts(
    { adapter, files, current, removed }: Prepared,
    ask: ConflictResolver,
  ): Promise<Map<string, ConflictChoice>> {
    const answers = new Map<string, ConflictChoice>();
    for (const conflict of adapter.restorer.conflicts(files, current)) {
      const gone = removed.get(conflict.path) ?? [];
      const question =
        gone.length === 0
          ? conflict.question
          : {
              ...conflict.question,
              message: `${conflict.question.message ?? differs(conflict.path)} Overwriting it removes: ${gone.map(printableLine).join(', ')}.`,
            };
      answers.set(conflict.path, await ask(conflict.path, question));
    }
    return answers;
  }

  /**
   * The agent's own questions for one setup (T61), e.g. an open app that rewrites a file, or
   * plugins to reinstall; without its own plan step, the restorer writes the files.
   */
  async function planAgent(
    restore: Omit<PlannedRestore, 'agentPlan'>,
    conflicts: ReturnType<typeof conflictAsker>,
    options: PullOptions,
    picked: Picked | null,
  ): Promise<AgentRestorePlan> {
    const { adapter, target, files } = restore;
    if (adapter.planRestore === undefined) {
      return {
        restore: (onConflict, context) =>
          adapter.restorer.restore(target, files, onConflict, context),
        afterRestore: () => Promise.resolve(),
      };
    }
    return adapter.planRestore({
      target,
      files,
      conflicts: restore.conflicts,
      conflictAnswer: conflicts.fixed(),
      askConflict: conflicts.ask,
      prompter,
      reporter,
      assumeYes: options.yes,
      allowCommands: options.allowCommands === true,
      parts: picked?.parts ?? options.parts ?? new Map(),
    });
  }

  return {
    /** `null`: nothing to pull (already said why). */
    async plan(options: PullOptions, keys: PullKeys): Promise<PullPlan | null> {
      const saved = await withSession(keys.secrets, () =>
        listSavedSetups(deps.api(), keys.crypto, keys.dataKey),
      );
      if (saved.length === 0) {
        reporter.info('Nothing is saved yet. Run `agentnomad push` on the PC that has your setup.');
        return null;
      }
      const agents = await chooseAgents(saved, options);
      const listsThings = agents.some(({ adapter }) => adapter.items !== undefined);
      if (agents.length === 0) {
        reporter.info('None of the saved setups are for an agent agentnomad supports here.');
        return null;
      }
      const chosen: { adapter: AgentAdapter; version: string | null; setups: SavedSetup[] }[] = [];
      for (const agent of agents) {
        const { adapter, version } = agent;
        chosen.push({ adapter, version, setups: await chooseSetups(agent, saved, options) });
      }

      await showNotices(
        chosen.map(({ adapter }) => adapter),
        'pull',
        reporter,
      );

      const how: HowToChoose = listsThings
        ? await askHow('pull', deps.howPrompter ?? prompter, {
            only: options.only,
            answered:
              options.yes ||
              options.conflict !== undefined ||
              options.allowCommands !== undefined ||
              options.envValues !== undefined ||
              options.parts !== undefined,
          })
        : { kind: 'all' };

      const outcomes: SetupOutcome[] = [];
      const prepared: Prepared[] = [];
      for (const { adapter, version, setups } of chosen) {
        for (const setup of setups) {
          const ready = await prepareOne(adapter, version, setup, keys, options, how);
          if ('result' in ready) outcomes.push(ready);
          else prepared.push(ready);
        }
      }

      const conflicts = conflictAsker(options);
      const answered: (Omit<PlannedRestore, 'agentPlan'> & { picked: Picked | null })[] = [];
      for (const ready of prepared) {
        const answers = await answerConflicts(ready, conflicts.ask);
        const envFile = ready.files.find((file) => file.path === ENV_BUNDLE_PATH);
        const section = envFile ? parseEnvSection(envFile.content) : null;
        const env = section
          ? {
              section,
              toAdd: (
                await planEnvRestore({
                  section,
                  env: await agentEnv(ready.adapter, deps.env),
                  writer: deps.envWriter(),
                  prompter,
                  reporter,
                  assumeYes: options.yes,
                  allowCommands: options.allowCommands === true,
                  ...(options.envValues !== undefined && { choice: options.envValues }),
                  ...(ready.picked !== null && { choice: ready.picked.envNames }),
                  isRedirectVariable: (name) => ready.adapter.restorer.isRedirectVariable(name),
                })
              ).toAdd,
            }
          : null;
        answered.push({
          adapter: ready.adapter,
          name: describe(ready.adapter, ready.setup),
          setup: ready.setup,
          revision: ready.revision,
          sourceOs: ready.bundle.sourceOs,
          target: ready.target,
          files: ready.files,
          declined: ready.declined,
          conflicts: answers,
          env,
          picked: ready.picked,
          ...(ready.picked !== null && { leftOut: ready.picked.leftOut }),
          hasPicked:
            ready.adapter.items !== undefined &&
            holdsPicked(ready.adapter.items, rawFiles(ready.bundle.files)),
        });
      }
      // Once for the whole pull: a name given to --env-values that no setup saved a value for
      // (or saved without values) is not added (UX-02 of review 16).
      if (answered.length > 0) {
        const saved = answered.flatMap(({ env }) => Object.keys(env?.section.variables ?? {}));
        warnNotSaved(reporter, options.envValues, saved);
      }
      // Then each agent's own questions, still before anything is written (T61).
      const restores: PlannedRestore[] = [];
      for (const { picked, ...restore } of answered) {
        restores.push({
          ...restore,
          agentPlan: await planAgent(restore, conflicts, options, picked),
        });
      }
      return { restores, outcomes, conflictAnswer: conflicts.fixed() };
    },
  };
}

/**
 * Pull's apply step (T59): writes each planned setup with the answers from the plan, adds the
 * chosen environment values, remembers the revision, then runs each agent's follow-up. It has
 * no prompter, so it never asks: a file that differs but was not asked about (only the
 * restorer saw it) is left as it is, and the setup is not done.
 */
export function createPullApplier(deps: PullApplyDeps) {
  const { reporter } = deps;

  async function applyOne(
    planned: PlannedRestore,
    conflictAnswer: ConflictChoice | undefined,
  ): Promise<SetupOutcome> {
    const { adapter, name, setup, revision, declined } = planned;
    const notAsked: string[] = [];
    const answer: ConflictResolver = (path, question) => {
      const chosen = planned.conflicts.get(path) ?? conflictAnswer;
      if (chosen === undefined) {
        notAsked.push(path);
        return Promise.resolve('skip');
      }
      return Promise.resolve(
        chosen === 'overwrite' && !question.overwriteAllowed ? 'merge' : chosen,
      );
    };
    const report = await planned.agentPlan.restore(answer, { sourceOs: planned.sourceOs });
    for (const warning of report.warnings) reporter.warn(warning);
    const parts = [
      `${String(report.written.length)} written`,
      ...(report.skipped.length > 0 ? [`${String(report.skipped.length)} skipped`] : []),
      ...(report.backups.length > 0 ? [`${String(report.backups.length)} backed up first`] : []),
    ];
    reporter.success(`Restored the ${name}: ${parts.join(', ')} (revision ${String(revision)}).`);
    const beside = report.beside ?? [];
    if (beside.length > 0) {
      reporter.warn(
        `Different here, so yours stays: ${beside.map(({ path }) => printableLine(path)).join(', ')}. The saved copy is next to it (…${INCOMING_MARKER}…): put them together and push without --yes, or pull with --overwrite to take the saved one.`,
      );
    }

    // Declined commands and files left unasked are noted, so a later push asks before
    // replacing them (T46, BUG-05).
    // With yours beside a newer one, a push that asks nothing would undo the newer one: until the
    // copy next to it is gone, as then the two were put together. At the revision this PC had
    // already, only its own edits differ.
    const state = deps.localState();
    const isNewer = (await state.revisionOf(adapter.id, setup.scopeKey)) !== revision;
    const isOpen =
      beside.length > 0 &&
      (isNewer ||
        ((await state.isPartial(adapter.id, setup.scopeKey)) &&
          beside.some(({ isNew }) => !isNew)));
    await state.setRevision(adapter.id, setup.scopeKey, revision, {
      partial: declined || planned.agentPlan.declined === true || notAsked.length > 0 || isOpen,
      ...(planned.leftOut !== undefined && { leftOut: planned.leftOut }),
      ...(planned.hasPicked === true && { picked: true }),
    });
    if (setup.projectName !== null)
      await deps.localState().rememberProject(deps.cwd, setup.projectName);

    if (planned.env !== null && planned.env.toAdd.length > 0) {
      await writeEnvValues(
        {
          section: planned.env.section,
          writer: deps.envWriter(),
          reporter,
          agentName: adapter.displayName,
        },
        planned.env.toAdd,
      );
    }

    if (notAsked.length === 0) return { setup: name, result: 'done' };
    const leftAlone = notAsked.map(printableLine).join(', ');
    reporter.warn(
      `Left as they are in the ${name}: ${leftAlone}. They differ here, but pull did not ask about them before writing. Pull again with --merge or --overwrite to choose.`,
    );
    return {
      setup: name,
      result: 'not-done',
      reason: `not asked about ${leftAlone}, so left as they are`,
    };
  }

  return {
    async apply(plan: PullPlan): Promise<SetupOutcome[]> {
      const outcomes: SetupOutcome[] = [];
      for (const planned of plan.restores) {
        outcomes.push(await applyOne(planned, plan.conflictAnswer));
      }
      // The agents' follow-ups (plugins, programs), with the answers from the plan.
      // Two setups of one agent say the same things about it: once is enough.
      const said = new Set<string>();
      const once = {
        ...reporter,
        info(message: string) {
          if (!said.has(message)) reporter.info(message);
          said.add(message);
        },
      };
      for (const planned of plan.restores) {
        await planned.agentPlan.afterRestore({ reporter: once });
      }
      return outcomes;
    },
  };
}

/**
 * `agentnomad pull` (T34): choose saved setups, download and decrypt them on this PC,
 * confirm what would run programs, restore with the user's merge / overwrite / skip
 * choices, then offer plugins, programs and environment variables. Plan, then apply (T59):
 * every question, the agent's own ones included (T61), comes before the first write, and
 * the apply step has no prompter. When the plan asked anything, pull shows what it will write
 * and asks once more first (T115). Exits with code 1 when a setup was not restored (BUG-03).
 */
export function createPullCommand(deps: PullDeps): Pick<CommandHandlers, 'pull'> {
  const questions = countingPrompter(deps.prompter);
  const planner = createPullPlanner({
    ...deps,
    prompter: questions.prompter,
    howPrompter: deps.prompter,
  });
  const applier = createPullApplier(deps);

  /** The summary and its one question (T115); `false`: the user said no, nothing is written. */
  async function confirmPlan(plan: PullPlan, options: PullOptions, asked: number) {
    if (options.yes || plan.restores.length === 0 || questions.asked() === asked) return true;
    deps.reporter.info(pullSummary(plan.restores));
    return deps.prompter.confirm(restoreQuestion(plan.restores.length), true);
  }

  return {
    async pull(options) {
      const secrets = await deps.secrets();
      const dataKey = await readDataKey(secrets);
      try {
        const asked = questions.asked();
        const plan = await planner.plan(options, {
          secrets,
          crypto: await deps.crypto(),
          dataKey,
        });
        if (plan === null) return;
        if (!(await confirmPlan(plan, options, asked))) {
          deps.reporter.info('Nothing was written.');
          return;
        }
        const applied = await applier.apply(plan);
        finishSetups('pull', [...plan.outcomes, ...applied]);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
