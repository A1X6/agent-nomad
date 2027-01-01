import { basename } from 'node:path';

import {
  BUNDLE_FORMAT_VERSION,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_FILES,
  ProjectNameSchema,
  type Bundle,
  toBase64,
  toHex,
  type BundleScope,
} from '@agentnomad/contracts';
import {
  encryptProjectName,
  scopeKeyFor,
  sealBundle,
  sourceOsOf,
  type BundleCodec,
  type CryptoService,
} from '@agentnomad/core';

import {
  chosenAgent,
  type AgentAdapter,
  type AgentRegistry,
  type ChosenAgent,
  type CollectedFile,
  type ScopeTarget,
  type SetupItems,
} from '../agents/adapter.ts';
import { showNotices, unknownEntriesNotice } from '../agents/notices.ts';
import type { ApiClient } from '../api/api-client.ts';
import { ApiError } from '../api/api-errors.ts';
import { readDataKey, withSession } from '../auth/local-session.ts';
import type { CommandHandlers, PushOptions } from '../cli/commands.ts';
import { ENV_VALUES_ALL, ENV_VALUES_NONE, QUESTION_REASON } from '../cli/help-text.ts';
import { checkProjectFolder } from '../cli/project-folder.ts';
import { finishSetups, setupLabel, type SetupOutcome } from '../cli/setup-outcomes.ts';
import { agentEnv, scanEnvReferences } from '../env/env-references.ts';
import { chooseEnvValues, envSectionFile } from '../env/env-section.ts';
import {
  askForPush,
  askHow,
  namedForPush,
  type HowToChoose,
  type PushSelection,
} from '../items/choose-items.ts';
import {
  compareSetups,
  groupLines,
  groupsOf,
  holdsPicked,
  portableBundleFiles,
  portableFiles,
  sameFiles,
  someNames,
  splitSetup,
  UnknownItemsError,
  unmatchedNames,
  type ListedItem,
  type SplitSetup,
} from '../items/setup-items.ts';
import { downloadSetup, listSavedRevisions } from '../pull/saved-setups.ts';
import type { SecretStore } from '../secrets/secret-store.ts';
import type { LocalState } from '../state/local-state.ts';
import { countingPrompter } from '../ui/counting-prompter.ts';
import { formatSize, formatSizeOver } from '../ui/format-size.ts';
import { printableLine } from '../ui/printable.ts';
import type { Prompter, Reporter } from '../ui/prompter.ts';
import { localPathResolver, rawFiles, toBundleFiles } from './bundle-files.ts';
import { changeLines, pushSummary, uploadQuestion, type ChosenContent } from './push-summary.ts';
import {
  everythingBut,
  planThings,
  type SavedCopy,
  type SetupChanges,
  type ThingsPlan,
} from './push-things.ts';

export interface PushDeps {
  readonly prompter: Prompter;
  readonly reporter: Reporter;
  readonly registry: () => AgentRegistry;
  readonly secrets: () => Promise<SecretStore>;
  readonly api: () => ApiClient;
  readonly crypto: () => Promise<CryptoService>;
  readonly codec: BundleCodec;
  readonly localState: () => LocalState;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The folder push runs in: the project, when a project is chosen. */
  readonly cwd: string;
  readonly homedir: string;
  readonly platform: NodeJS.Platform;
}

/** What the apply step gets: no prompter, so it cannot ask anything (T59). */
export type PushApplyDeps = Omit<PushDeps, 'prompter'>;

/** What uploading a planned setup needs. */
export type UploadDeps = Pick<
  PushDeps,
  'reporter' | 'secrets' | 'api' | 'crypto' | 'codec' | 'localState' | 'cwd'
>;

/**
 * What push says without a login: its own wording, kept when push's own error class was
 * replaced by NotLoggedInError (T62).
 */
const NOT_LOGGED_IN_ON_THIS_PC = 'You are not logged in on this PC. Run `agentnomad login` first.';

/** The logged-in session and the data key, for the length of one push. */
export interface PushKeys {
  readonly secrets: SecretStore;
  readonly crypto: CryptoService;
  readonly dataKey: Uint8Array;
}

/** What encryption adds to a bundle, rounded up. */
const SEALED_EXTRA_BYTES = 1024;

/** How many chats are named when the picked ones do not fit. */
const LARGEST_SHOWN = 5;

type ScopeChoice = 'global' | 'project' | 'both';

/** One save: an agent and a scope. */
interface PushItem {
  readonly adapter: AgentAdapter;
  readonly version: string | null;
  readonly scope: BundleScope;
  readonly target: ScopeTarget;
}

/** What goes into every setup: memory, and per agent the optional parts chosen (T61). */
interface Contents {
  readonly includeMemory: boolean;
  readonly include: ReadonlyMap<AgentAdapter, ReadonlySet<string>>;
}

/** One upload the plan decided on: the bundle and the revision it replaces on the server. */
export interface PlannedUpload {
  readonly adapter: AgentAdapter;
  /** E.g. `Claude Code global setup`. */
  readonly setup: string;
  readonly scope: BundleScope;
  readonly scopeKey: string;
  readonly bundle: Omit<Bundle, 'revision'>;
  readonly expectedRevision: number;
  /** What the summary adds about the files, from the agent (T97: the plugins among them). */
  readonly notes: readonly string[];
  /** What goes in only when the user chooses it, as the summary before upload names it (T115). */
  readonly chosen: readonly ChosenContent[];
  /** Its things by group, for the summary; missing when the agent has no such list. */
  readonly groups?: readonly string[];
  /** What changes in the saved copy, when single things were chosen. */
  readonly changes?: SetupChanges;
  /** It was not made from this PC's files, so this PC does not count as having it. */
  readonly fromElsewhere?: true;
  /** What the state file notes once it is saved: things kept as saved, and a partial pull. */
  readonly note?: {
    readonly leftOut: readonly string[];
    readonly partial: boolean;
    /** It holds things only picked by themselves (chats). */
    readonly picked: boolean;
  };
}

/** One setup collected from this PC, before anything is decided about it. */
interface Collected {
  readonly item: PushItem;
  readonly scopeKey: string;
  readonly files: readonly CollectedFile[];
  readonly chosen: readonly ChosenContent[];
}

/** A collected setup beside its saved copy, thing by thing. */
interface Compared extends Collected {
  readonly rules: SetupItems;
  readonly here: SplitSetup;
  readonly saved: SavedCopy | null;
  readonly savedRevision: number;
  readonly listed: readonly ListedItem[];
  readonly leftOutBefore: ReadonlySet<string>;
}

/** Every answer push needs, gathered before the first upload (T59). */
export interface PushPlan {
  readonly uploads: readonly PlannedUpload[];
  /** Setups already decided while planning: nothing to save, or skipped. */
  readonly outcomes: readonly SetupOutcome[];
}

const describe = (item: PushItem) =>
  setupLabel(item.adapter.displayName, item.scope.kind === 'global' ? null : item.scope.name);

/** Every name must be a group or a thing: `--only` of any copy, `--remove` of the saved one. */
function checkNames(
  how: Extract<HowToChoose, { kind: 'named' }>,
  setups: readonly Pick<Compared, 'listed'>[],
): void {
  const listed = setups.flatMap((setup) => setup.listed);
  const check = (flag: string, names: readonly string[], among: readonly ListedItem[]) => {
    const unknown = unmatchedNames(names, among);
    if (unknown.length > 0) {
      const known = [...new Set(among.map(({ item }) => item.id))];
      throw new UnknownItemsError(flag, unknown, known);
    }
  };
  check('--only', how.only, listed);
  check(
    '--remove',
    how.remove,
    listed.filter(({ state }) => state !== 'only-here'),
  );
}

/**
 * Push's plan step (T59): asks every question (agents, scopes, project name, memory, the
 * agents' optional parts, environment values, replacing a newer copy, pushing after a partial
 * pull), collects each setup and decides what happens to it. Nothing is uploaded here.
 * Without a terminal, a question the flags leave open stops push here, before anything is
 * saved (T46).
 */
export function createPushPlanner(deps: PushDeps) {
  const { prompter, reporter } = deps;

  async function chooseAgents(options: PushOptions): Promise<ChosenAgent[]> {
    const registry = deps.registry();
    const detected = await Promise.all(
      registry.list().map(async (adapter) => ({ adapter, found: await adapter.detector.detect() })),
    );
    const installed = detected.filter((entry) => entry.found.installed);
    if (options.agents) {
      return options.agents.map((id) => {
        const match = detected.find((entry) => entry.adapter.id === id);
        if (!match)
          throw new Error(
            `Unknown agent "${id}". Run \`agentnomad agents\` to see the supported ones.`,
          );
        if (!match.found.installed)
          throw new Error(`${match.adapter.displayName} is not installed on this PC.`);
        return chosenAgent(match);
      });
    }
    if (installed.length === 0) return [];
    if (installed.length === 1 || options.yes) {
      return installed.map(chosenAgent);
    }
    const chosen = await prompter.multiselect(
      `Which agents? ${QUESTION_REASON.agents}`,
      installed.map((entry) => ({
        value: entry.adapter.id,
        label: entry.adapter.displayName,
        ...(entry.found.version !== null && { hint: entry.found.version }),
      })),
      { required: true, initial: installed.map((entry) => entry.adapter.id) },
    );
    return installed.filter((entry) => chosen.includes(entry.adapter.id)).map(chosenAgent);
  }

  async function chooseScope(agent: ChosenAgent, options: PushOptions): Promise<ScopeChoice> {
    const { adapter } = agent;
    // The home folder and the agent's own folder are never a project: their `.claude/` is the
    // global setup (BUG-05).
    const refusal = checkProjectFolder(deps.cwd, agent, deps, options.project !== undefined);
    if (options.global && options.project !== undefined) return 'both';
    if (options.global) return 'global';
    if (options.project !== undefined) return 'project';
    if (refusal !== null || options.yes) return 'global';
    return prompter.select(`${adapter.displayName}: what to save? ${QUESTION_REASON.scopePush}`, [
      { value: 'global', label: 'Global setup', hint: 'your settings, skills, agents, commands…' },
      { value: 'project', label: 'This project', hint: deps.cwd },
      { value: 'both', label: 'Both' },
    ]);
  }

  /**
   * The folder's saved name, the `--project` name, or a new one the user types once. The
   * apply step remembers it once the project is saved, so a cancelled push forgets it (UX-03).
   */
  async function projectName(options: PushOptions): Promise<string> {
    const state = deps.localState();
    return (
      (options.project ??
        (await state.projectNameFor(deps.cwd)) ??
        (
          await prompter.text('Name this project (you will pick it by this name on other PCs)', {
            placeholder: basename(deps.cwd),
            validate: (value) => {
              const parsed = ProjectNameSchema.safeParse(value.trim() || basename(deps.cwd));
              return parsed.success ? undefined : parsed.error.issues[0]?.message;
            },
          })
        ).trim()) ||
      basename(deps.cwd)
    );
  }

  /** Each chosen agent with its scopes: one item per setup to save. */
  async function chooseItems(
    agents: readonly ChosenAgent[],
    options: PushOptions,
  ): Promise<PushItem[]> {
    const items: PushItem[] = [];
    let name: string | null = null;
    for (const agent of agents) {
      const { adapter, version } = agent;
      const choice = await chooseScope(agent, options);
      if (choice !== 'project')
        items.push({ adapter, version, scope: { kind: 'global' }, target: { kind: 'global' } });
      if (choice !== 'global') {
        name ??= await projectName(options);
        items.push({
          adapter,
          version,
          scope: { kind: 'project', name },
          target: { kind: 'project', projectDir: deps.cwd },
        });
      }
    }
    return items;
  }

  /**
   * Memory, and each agent's optional parts (T61), e.g. Claude Code's copy of the user's own
   * claude.ai skills for the global setup (T42).
   */
  async function chooseContents(
    agents: readonly { adapter: AgentAdapter }[],
    items: readonly PushItem[],
    options: PushOptions,
  ): Promise<Contents> {
    const described = [
      ...new Set(agents.flatMap(({ adapter }) => adapter.memoryDescription ?? [])),
    ].join('; ');
    const includeMemory =
      options.memory ??
      (options.yes || described === ''
        ? false
        : await prompter.confirm(
            `Include memory (${described})? ${QUESTION_REASON.memory}`,
            false,
          ));

    // Each part is only asked about when there is something, and only for its own scope.
    const include = new Map<AgentAdapter, Set<string>>();
    for (const { adapter } of agents) {
      const chosen = new Set<string>();
      include.set(adapter, chosen);
      for (const part of adapter.optionalParts ?? []) {
        const flag = options.parts?.get(part.id);
        const saving = items.some(
          (item) => item.adapter === adapter && item.scope.kind === part.scope,
        );
        if (!saving || flag === false) continue;
        const found = await part.available();
        if (found.problem) reporter.warn(part.unreadable(found.problem));
        if (found.notice) reporter.warn(found.notice);
        if (found.names.length > 0) {
          const yes =
            flag ??
            (options.yes
              ? part.defaultYes
              : await prompter.confirm(part.question(found.names), part.defaultYes));
          if (yes) chosen.add(part.id);
        } else if (flag === true) {
          reporter.info(part.noneFound);
        }
      }
    }
    return { includeMemory, include };
  }

  /**
   * For choosing single things: memory and every optional part, so the list can show them. What
   * is not ticked never leaves this PC.
   */
  async function allContents(items: readonly PushItem[]): Promise<Contents> {
    const include = new Map<AgentAdapter, Set<string>>();
    for (const { adapter, scope } of items) {
      const parts = include.get(adapter) ?? new Set<string>();
      include.set(adapter, parts);
      if (adapter.items === undefined) continue;
      for (const part of adapter.optionalParts ?? []) {
        if (part.scope !== scope.kind) continue;
        const found = await part.available();
        if (found.problem) reporter.warn(part.unreadable(found.problem));
        if (found.notice) reporter.warn(found.notice);
        if (found.names.length > 0) parts.add(part.id);
      }
    }
    return { includeMemory: true, include };
  }

  /**
   * Collects one setup and asks which environment values go with it; `null`: nothing to save.
   * `things`: single things are chosen from it later, so it takes every value without asking,
   * reads what is only picked by itself (chats, only the named ones for `--only`), and may be
   * empty.
   */
  async function collectItem(
    item: PushItem,
    contents: Contents,
    options: PushOptions,
    things: Exclude<HowToChoose, { kind: 'all' }> | null,
  ): Promise<Pick<Collected, 'files' | 'chosen'> | null> {
    const leftOut: string[] = [];
    const parts = new Set(
      (item.adapter.optionalParts ?? [])
        .filter(
          (part) =>
            part.scope === item.scope.kind && contents.include.get(item.adapter)?.has(part.id),
        )
        .map((part) => part.id),
    );
    const collected: CollectedFile[] = [
      ...(await item.adapter.collector.collect(item.target, {
        includeMemory: contents.includeMemory,
        include: parts,
        onSkipped: (path, reason) => leftOut.push(`  - ${path}: ${reason}`),
      })),
    ];
    const { pickedOnly } = item.adapter.items ?? {};
    if (things !== null && pickedOnly !== undefined) {
      const wanted = (id: string) =>
        things.kind === 'choose' ||
        things.only.includes(id) ||
        things.only.includes(pickedOnly.group);
      const spinner = reporter.spinner();
      spinner.start(`Looking at what else the ${describe(item)} could hold…`);
      try {
        collected.push(
          ...(await pickedOnly.collect(item.target, {
            wanted,
            onSkipped: (what, reason) => leftOut.push(`  - ${printableLine(what)}: ${reason}`),
          })),
        );
      } finally {
        spinner.stop();
      }
    }
    if (leftOut.length > 0) reporter.warn([`${describe(item)}: left out`, ...leftOut].join('\n'));
    const unknown = unknownEntriesNotice(
      item.adapter.displayName,
      (await item.adapter.inspector?.unknownEntries(item.target)) ?? [],
    );
    if (unknown !== null) reporter.warn(`${describe(item)}: ${unknown}`);
    if (collected.length === 0 && things === null) {
      reporter.info(`Nothing to save for the ${describe(item)}.`);
      return null;
    }

    const envSection = await chooseEnvValues({
      scan: scanEnvReferences(collected, item.adapter.envReferences),
      env: await agentEnv(item.adapter, deps.env),
      prompter,
      assumeYes: options.yes,
      ...(options.envValues !== undefined && { choice: options.envValues }),
      ...(things !== null && { choice: ENV_VALUES_ALL }),
    });
    const named = typeof options.envValues === 'object' ? options.envValues : [];
    const notSaved = named.filter((name) => envSection?.variables[name] === undefined);
    if (notSaved.length > 0) {
      reporter.warn(
        `Not saved with the ${describe(item)}: ${notSaved.join(', ')} (the setup does not use ${notSaved.length === 1 ? 'it, or it is' : 'them, or they are'} not set on this PC).`,
      );
    }
    if (envSection) collected.push(envSectionFile(envSection));

    return {
      files: collected,
      chosen: [
        ...(item.adapter.memoryDescription === undefined
          ? []
          : [{ flag: '--memory', chosen: contents.includeMemory ? 'yes' : 'no' }]),
        {
          flag: '--env-values',
          chosen: envSection ? Object.keys(envSection.variables).join(', ') : ENV_VALUES_NONE,
        },
        ...(item.adapter.optionalParts ?? [])
          .filter((part) => part.scope === item.scope.kind)
          .map((part) => ({ flag: `--${part.id}`, chosen: parts.has(part.id) ? 'yes' : 'no' })),
      ],
    };
  }

  /**
   * Whether to upload one collected setup, and over which revision. Asks before pushing a
   * setup whose last pull did not restore everything (T46, BUG-05) and before replacing a
   * copy the server has in another revision than this PC knows (T38); a no from the user is
   * their choice, a skip by `--yes` is not done.
   */
  async function decide(
    item: PushItem,
    scopeKey: string,
    saved: ReadonlyMap<string, number>,
    options: PushOptions,
  ): Promise<{ expectedRevision: number; unseen: boolean } | SetupOutcome> {
    const setup = describe(item);
    const skipped = (reason: string): SetupOutcome =>
      options.yes ? { setup, result: 'not-done', reason } : { setup, result: 'declined' };
    const state = deps.localState();

    // This PC's last pull left out declined commands or kept files it did not ask about, so
    // replacing the saved copy could drop parts of it for every PC. state.json does not say
    // which, so the words fit both (UX-01).
    if (await state.isPartial(item.adapter.id, scopeKey)) {
      const question = `This PC's last pull of the ${setup} did not restore everything, so pushing now may drop parts of the saved copy (and of your other PCs on their next pull). Push anyway?`;
      if (options.yes || !(await prompter.confirm(question, false))) {
        reporter.warn(
          `Skipped the ${setup}: its last pull here did not restore everything. Run \`agentnomad pull\` first and answer its questions, or push without --yes to choose.`,
        );
        return skipped('its last pull here did not restore everything');
      }
    }

    const known = await state.revisionOf(item.adapter.id, scopeKey);
    const onServer = saved.get(`${item.adapter.id}/${scopeKey}`) ?? null;
    if (onServer !== known) {
      const question =
        onServer === null
          ? `The saved ${setup} was deleted since this PC last had it. Save it again?`
          : `A newer copy of the ${setup} (revision ${String(onServer)}) was saved from another PC. Replace it with this PC's setup?`;
      if (options.yes || !(await prompter.confirm(question, false))) {
        const reason = onServer === null ? 'it was deleted on the server' : 'a newer copy exists';
        reporter.warn(
          `Skipped the ${setup}: ${reason}. Run \`agentnomad pull\` first to keep its changes.`,
        );
        return skipped(reason);
      }
    }
    return { expectedRevision: onServer ?? 0, unseen: onServer !== known };
  }

  /** The collected files as a bundle: this PC's own, or `files` already put together. */
  function bundleOf(
    item: PushItem,
    files: Bundle['files'],
    sourceOs = sourceOsOf(deps.platform),
  ): Omit<Bundle, 'revision'> {
    return {
      formatVersion: BUNDLE_FORMAT_VERSION,
      agent: item.adapter.id,
      scope: item.scope,
      sourceOs,
      agentVersion: item.version,
      files,
    };
  }

  /** Puts a collected setup beside its saved copy (downloaded and opened on this PC). */
  async function compare(
    collected: Collected,
    rules: SetupItems,
    onServer: number | null,
    keys: PushKeys,
  ): Promise<Compared> {
    const { item, scopeKey, files } = collected;
    const here = splitSetup(
      rules,
      portableFiles(files, localPathResolver(deps.platform, deps.homedir)),
    );
    let saved: SavedCopy | null = null;
    let savedRevision = 0;
    if (onServer !== null) {
      const spinner = reporter.spinner();
      spinner.start(`Reading the saved ${describe(item)}…`);
      try {
        const { bundle, revision } = await withSession(keys.secrets, () =>
          downloadSetup(
            {
              agent: item.adapter.id,
              scopeKey,
              projectName: item.scope.kind === 'project' ? item.scope.name : null,
            },
            { api: deps.api(), crypto: keys.crypto, codec: deps.codec, dataKey: keys.dataKey },
          ),
        );
        saved = { ...splitSetup(rules, rawFiles(bundle.files)), sourceOs: bundle.sourceOs };
        savedRevision = revision;
      } finally {
        spinner.stop();
      }
    }
    const listed = compareSetups(groupsOf(rules), here, saved ?? { files: [], items: [] });
    const leftOutBefore = new Set(await deps.localState().leftOutOf(item.adapter.id, scopeKey));
    return { ...collected, rules, here, saved, savedRevision, listed, leftOutBefore };
  }

  /**
   * The size of a saved copy with things only picked by themselves in it (chats), as it would be
   * uploaded; 0 without any, as the size of other setups is checked when they are uploaded.
   */
  async function sizeWithPicked(item: PushItem, plan: ThingsPlan): Promise<number> {
    if (item.adapter.items === undefined || !holdsPicked(item.adapter.items, plan.files)) return 0;
    const bundle = bundleOf(item, portableBundleFiles(plan.files), plan.sourceOs);
    const encoded = await deps.codec.encode({ ...bundle, revision: 1 });
    return encoded.byteLength + SEALED_EXTRA_BYTES;
  }

  /** Says that the picked chats do not fit, naming the largest ones. */
  function tooLargeWithPicked(
    setup: string,
    size: number,
    plan: ThingsPlan,
    rules: SetupItems,
  ): string {
    const picked = rules
      .split(plan.files)
      .filter((item) => item.pickedOnly === true)
      .map((item) => ({
        item,
        size: item.files.reduce((sum, { content }) => sum + content.byteLength, 0),
      }))
      .sort((a, b) => b.size - a.size);
    return [
      `That makes the ${setup} ${formatSizeOver(size, MAX_BUNDLE_BYTES)}, and a saved setup holds ${formatSize(MAX_BUNDLE_BYTES)}. Pick fewer of these; the largest first:`,
      ...picked.slice(0, LARGEST_SHOWN).map(({ item }) => `  - ${printableLine(item.label)}`),
    ].join('\n');
  }

  /**
   * One setup whose single things the user chose, by ticking or by `--only` and `--remove`.
   * Only those change; everything else keeps its saved copy, so a newer saved copy or a partial
   * pull needs no question here.
   */
  async function planChosen(
    compared: Compared,
    how: Exclude<HowToChoose, { kind: 'all' }>,
  ): Promise<PlannedUpload | SetupOutcome> {
    const { item, scopeKey, here, saved, savedRevision, listed, leftOutBefore, rules } = compared;
    const setup = describe(item);
    const state = deps.localState();
    if (listed.length === 0) {
      reporter.info(`Nothing to save for the ${setup}.`);
      return { setup, result: 'done' };
    }
    const plan = (selection: PushSelection) =>
      planThings({
        groups: groupsOf(rules),
        here,
        saved,
        listed,
        selection,
        leftOutBefore,
        os: sourceOsOf(deps.platform),
      });
    let selection: PushSelection;
    let planned: ThingsPlan;
    if (how.kind === 'named') {
      selection = namedForPush(listed, how);
      if (selection.take.size === 0 && selection.remove.size === 0) {
        reporter.info(`Nothing named is in the ${setup}, so it stays as it is.`);
        return { setup, result: 'done' };
      }
      planned = plan(selection);
      const size = await sizeWithPicked(item, planned);
      if (size > MAX_BUNDLE_BYTES) {
        reporter.error(tooLargeWithPicked(setup, size, planned, rules));
        return {
          setup,
          result: 'not-done',
          reason: `${formatSizeOver(size, MAX_BUNDLE_BYTES)}, over the ${formatSize(MAX_BUNDLE_BYTES)} limit`,
        };
      }
    } else {
      const known = await state.revisionOf(item.adapter.id, scopeKey);
      const newer = saved !== null && known !== savedRevision;
      if (newer) {
        reporter.warn(
          `The ${setup} was saved from another PC since this PC last had it (revision ${String(savedRevision)}). Things that differ start unticked, so nothing newer is replaced unless you tick it.`,
        );
      }
      // Chats fill a setup fast: the list is shown again until what is ticked fits.
      let before: ReadonlySet<string> | undefined;
      for (;;) {
        selection = await askForPush(
          prompter,
          setup,
          groupsOf(rules),
          listed,
          (id) => newer || leftOutBefore.has(id),
          before,
        );
        planned = plan(selection);
        const size = await sizeWithPicked(item, planned);
        if (size <= MAX_BUNDLE_BYTES) break;
        reporter.warn(tooLargeWithPicked(setup, size, planned, rules));
        before = new Set([...selection.take, ...selection.keep]);
      }
    }
    if (planned.files.length === 0) {
      reporter.warn(
        `That would leave nothing in the saved ${setup}, so it was not changed. To delete it, run \`agentnomad delete\`.`,
      );
      return { setup, result: 'not-done', reason: 'nothing would be left in it' };
    }
    if (saved !== null && sameFiles(planned.files, saved.files, saved.orderCounts)) {
      reporter.info(`The saved ${setup} already holds exactly that; nothing to upload.`);
      return { setup, result: 'done' };
    }
    return {
      adapter: item.adapter,
      setup,
      scope: item.scope,
      scopeKey,
      bundle: bundleOf(item, portableBundleFiles(planned.files), planned.sourceOs),
      expectedRevision: savedRevision,
      notes: changeLines(planned.changes),
      chosen: [],
      changes: planned.changes,
      note: {
        leftOut: planned.leftOut,
        partial: await state.isPartial(item.adapter.id, scopeKey),
        picked: holdsPicked(rules, planned.files),
      },
    };
  }

  /**
   * A push of the whole setup. What this PC left out of its last pull keeps its saved copy, so
   * pushing never drops things the user only chose not to have here; so do things only picked by
   * themselves (chats). `unseen`: the saved copy is from another PC, so it may hold some.
   */
  async function planWhole(
    collected: Collected,
    { expectedRevision, unseen }: { expectedRevision: number; unseen: boolean },
    keys: PushKeys,
  ): Promise<PlannedUpload> {
    const { item, scopeKey, files, chosen } = collected;
    const rules = item.adapter.items;
    const whole = {
      adapter: item.adapter,
      setup: describe(item),
      scope: item.scope,
      scopeKey,
      expectedRevision,
      chosen,
    };
    const notes = item.adapter.inspector?.pushNotes?.(files) ?? [];
    const resolver = localPathResolver(deps.platform, deps.homedir);
    const leftOut = await deps.localState().leftOutOf(item.adapter.id, scopeKey);
    const mayHoldPicked =
      rules?.pickedOnly !== undefined &&
      (unseen || (await deps.localState().hasPicked(item.adapter.id, scopeKey)));
    if (rules !== undefined && (leftOut.length > 0 || mayHoldPicked) && expectedRevision > 0) {
      const compared = await compare(collected, rules, expectedRevision, keys);
      const selection = everythingBut(compared.listed, compared.leftOutBefore);
      if (selection.keep.size > 0) {
        const plan = planThings({
          ...compared,
          groups: groupsOf(rules),
          selection,
          os: sourceOsOf(deps.platform),
        });
        const kept = compared.listed.filter(({ item: thing }) => selection.keep.has(thing.id));
        const labels = (picked: boolean) =>
          kept
            .filter(({ item: thing }) => (thing.pickedOnly === true) === picked)
            .map(({ item: thing }) => printableLine(thing.label));
        const say = (why: string, names: readonly string[]) => {
          if (names.length === 0) return;
          reporter.info(
            `${describe(item)}: Kept as saved, because ${why}: ${someNames(names)}. To change them, choose single things or use --only.`,
          );
        };
        say('this PC left them out when it last pulled', labels(false));
        say('they only change when you pick them', labels(true));
        return {
          ...whole,
          bundle: bundleOf(item, portableBundleFiles(plan.files), plan.sourceOs),
          notes,
          groups: groupLines(groupsOf(rules), splitSetup(rules, plan.files).items),
          note: {
            leftOut: plan.leftOut,
            partial: false,
            picked: holdsPicked(rules, plan.files),
          },
        };
      }
    }
    return {
      ...whole,
      bundle: bundleOf(item, toBundleFiles(files, resolver)),
      notes,
      ...(rules !== undefined && {
        groups: groupLines(groupsOf(rules), splitSetup(rules, files).items),
      }),
    };
  }

  /** A setup over the bundle's file limit is not done, before anything is encoded (BUG-01). */
  function tooManyFiles(setup: string, count: number): SetupOutcome {
    const files = `${count.toLocaleString('en-US')} files`;
    const limit = MAX_BUNDLE_FILES.toLocaleString('en-US');
    reporter.error(
      `The ${setup} has ${files}; the limit is ${limit}. Leave some out (e.g. old memory or unused skills) and try again.`,
    );
    return { setup, result: 'not-done', reason: `${files}, over the ${limit} limit` };
  }

  return {
    async plan(options: PushOptions, keys: PushKeys): Promise<PushPlan> {
      const agents = await chooseAgents(options);
      if (agents.length === 0) {
        reporter.info('No supported agent is installed on this PC, so there is nothing to push.');
        return { uploads: [], outcomes: [] };
      }
      const items = await chooseItems(agents, options);
      const listsThings = items.some((item) => item.adapter.items !== undefined);
      const how: HowToChoose = listsThings
        ? await askHow('push', deps.prompter, {
            only: options.only,
            remove: options.remove,
            answered: options.yes || options.memory !== undefined,
          })
        : { kind: 'all' };
      const contents =
        how.kind === 'all'
          ? await chooseContents(agents, items, options)
          : await allContents(items);
      await showNotices(
        agents.map(({ adapter }) => adapter),
        'push',
        reporter,
      );

      const outcomes: SetupOutcome[] = [];
      const collected: Collected[] = [];
      const things = (item: PushItem) =>
        how.kind !== 'all' && item.adapter.items !== undefined ? how : null;
      for (const item of items) {
        const found = await collectItem(item, contents, options, things(item));
        if (found === null) outcomes.push({ setup: describe(item), result: 'done' });
        else if (things(item) === null && found.files.length > MAX_BUNDLE_FILES)
          outcomes.push(tooManyFiles(describe(item), found.files.length));
        else {
          const scopeKey = scopeKeyFor(keys.crypto, keys.dataKey, item.scope);
          collected.push({ item, scopeKey, ...found });
        }
      }
      if (collected.length === 0) return { uploads: [], outcomes };

      const saved = await withSession(keys.secrets, () => listSavedRevisions(deps.api()));
      const uploads: PlannedUpload[] = [];
      const compared = new Map<Collected, Compared>();
      if (how.kind !== 'all') {
        for (const each of collected) {
          const rules = each.item.adapter.items;
          if (rules === undefined) continue;
          const onServer = saved.get(`${each.item.adapter.id}/${each.scopeKey}`) ?? null;
          compared.set(each, await compare(each, rules, onServer, keys));
        }
      }
      if (how.kind === 'named') checkNames(how, [...compared.values()]);
      for (const each of collected) {
        const parts = compared.get(each);
        if (how.kind !== 'all' && parts !== undefined) {
          const planned = await planChosen(parts, how);
          if ('result' in planned) outcomes.push(planned);
          else if (planned.bundle.files.length > MAX_BUNDLE_FILES)
            outcomes.push(tooManyFiles(planned.setup, planned.bundle.files.length));
          else uploads.push(planned);
          continue;
        }
        const decision = await decide(each.item, each.scopeKey, saved, options);
        if ('result' in decision) outcomes.push(decision);
        else uploads.push(await planWhole(each, decision, keys));
      }
      return { uploads, outcomes };
    },
  };
}

/**
 * Push's apply step (T59): encrypts each planned setup for the revision it will become (T38)
 * and uploads it. It has no prompter, so it never asks; a setup over the size limit, or one
 * another PC replaced while this push ran, is not done.
 */
export function createPushApplier(deps: UploadDeps) {
  const { reporter } = deps;

  async function uploadOne(planned: PlannedUpload, keys: PushKeys): Promise<SetupOutcome> {
    const { crypto, dataKey } = keys;
    const { setup, bundle, scopeKey, expectedRevision } = planned;
    const spinner = reporter.spinner();
    spinner.start(`Encrypting and uploading the ${setup}…`);
    let result:
      | { kind: 'saved'; revision: number; size: number }
      | { kind: 'too-large'; size: number }
      | { kind: 'conflict' };
    try {
      const ciphertext = sealBundle(
        crypto,
        await deps.codec.encode({ ...bundle, revision: expectedRevision + 1 }),
        dataKey,
        { formatVersion: BUNDLE_FORMAT_VERSION, agent: bundle.agent, scopeKey },
      );
      const size = ciphertext.byteLength;
      if (size > MAX_BUNDLE_BYTES) {
        result = { kind: 'too-large', size };
      } else {
        const nameEnc =
          planned.scope.kind === 'project'
            ? toBase64(
                encryptProjectName(crypto, dataKey, planned.scope.name, {
                  agent: bundle.agent,
                  scopeKey,
                }),
              )
            : undefined;
        try {
          const { revision } = await withSession(keys.secrets, () =>
            deps.api().bundles.put(
              { agent: planned.adapter.id, scopeKey },
              {
                ciphertext,
                expectedRevision,
                contentSha256: toHex(crypto.sha256(ciphertext)),
                formatVersion: BUNDLE_FORMAT_VERSION,
                ...(nameEnc !== undefined && { nameEnc }),
              },
            ),
          );
          if (planned.fromElsewhere !== true) {
            await deps
              .localState()
              .setRevision(planned.adapter.id, scopeKey, revision, planned.note);
            if (planned.scope.kind === 'project')
              await deps.localState().rememberProject(deps.cwd, planned.scope.name);
          }
          result = { kind: 'saved', revision, size };
        } catch (error) {
          // Another PC saved it after the plan compared revisions: never replaced unasked.
          if (!(error instanceof ApiError && error.code === 'revision_conflict')) throw error;
          result = { kind: 'conflict' };
        }
      }
    } finally {
      spinner.stop();
    }

    if (result.kind === 'too-large') {
      reporter.error(
        `The ${setup} is ${formatSizeOver(result.size, MAX_BUNDLE_BYTES)} after compression and encryption; the limit is ${formatSize(MAX_BUNDLE_BYTES)}. Remove large files (e.g. images in skills) and try again.`,
      );
      return {
        setup,
        result: 'not-done',
        reason: `${formatSizeOver(result.size, MAX_BUNDLE_BYTES)}, over the ${formatSize(MAX_BUNDLE_BYTES)} limit`,
      };
    }
    if (result.kind === 'conflict') {
      reporter.warn(
        `Skipped the ${setup}: a newer copy was saved from another PC while this push ran. Run \`agentnomad pull\` first to keep its changes.`,
      );
      return { setup, result: 'not-done', reason: 'a newer copy exists' };
    }
    const count = bundle.files.length;
    reporter.success(
      [
        `Saved the ${setup}: ${String(count)} file${count === 1 ? '' : 's'}, ${formatSize(result.size)} (revision ${String(result.revision)}).`,
        ...planned.notes.map((note) => `  ${printableLine(note)}`),
      ].join('\n'),
    );
    return { setup, result: 'done' };
  }

  return {
    async apply(plan: PushPlan, keys: PushKeys): Promise<SetupOutcome[]> {
      const outcomes: SetupOutcome[] = [];
      for (const planned of plan.uploads) outcomes.push(await uploadOne(planned, keys));
      return outcomes;
    },
  };
}

/**
 * `agentnomad push` (T33): choose agents and scopes, collect, make paths portable, stamp,
 * compress, encrypt on this PC and upload. The server only ever receives ciphertext and a
 * keyed hash of each project name. Plan, then apply (T59); when the plan asked anything, push
 * shows what it will save and asks once more first (T115). Exits with code 1 when a setup was
 * not saved (BUG-03).
 */
export function createPushCommand(deps: PushDeps): Pick<CommandHandlers, 'push'> {
  const questions = countingPrompter(deps.prompter);
  const planner = createPushPlanner({ ...deps, prompter: questions.prompter });
  const applier = createPushApplier(deps);

  /** The summary and its one question; `false`: the user said no, nothing is uploaded. */
  async function confirmPlan(plan: PushPlan, options: PushOptions, asked: number) {
    if (options.yes || plan.uploads.length === 0 || questions.asked() === asked) return true;
    deps.reporter.info(pushSummary(plan.uploads));
    return deps.prompter.confirm(uploadQuestion(plan.uploads.length), true);
  }

  return {
    async push(options) {
      const secrets = await deps.secrets();
      const dataKey = await readDataKey(secrets, NOT_LOGGED_IN_ON_THIS_PC);
      // Wiped on every path from here on, also when a question is cancelled (BP-01).
      try {
        const keys: PushKeys = { secrets, crypto: await deps.crypto(), dataKey };
        const asked = questions.asked();
        const plan = await planner.plan(options, keys);
        if (!(await confirmPlan(plan, options, asked))) {
          deps.reporter.info('Nothing was saved.');
          return;
        }
        const applied = await applier.apply(plan, keys);
        finishSetups('push', [...plan.outcomes, ...applied]);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
