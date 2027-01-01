import { BUNDLE_FORMAT_VERSION, MAX_BUNDLE_FILES, type BundleScope } from '@agentnomad/contracts';
import { scopeKeyFor } from '@agentnomad/core';

import type { AgentRegistry } from '../agents/adapter.ts';
import type { ApiClient } from '../api/api-client.ts';
import { readDataKey, withSession } from '../auth/local-session.ts';
import type { CommandHandlers, ConvertOptions } from '../cli/commands.ts';
import { CONVERT_QUESTIONS } from '../cli/help-text.ts';
import { finishSetups, setupLabel, type SetupOutcome } from '../cli/setup-outcomes.ts';
import {
  compareSetups,
  groupsOf,
  idsNamed,
  portableBundleFiles,
  sameFiles,
  splitSetup,
  unmatchedNames,
  withComments,
  UnknownItemsError,
  type ListedItem,
} from '../items/setup-items.ts';
import { downloadSetup, listSavedSetups, type SavedSetup } from '../pull/saved-setups.ts';
import { rawFiles } from '../push/bundle-files.ts';
import {
  createPushApplier,
  type PlannedUpload,
  type PushKeys,
  type UploadDeps,
} from '../push/push-command.ts';
import { changeLines } from '../push/push-summary.ts';
import { planThings, type SavedCopy } from '../push/push-things.ts';
import { printableLine } from '../ui/printable.ts';
import type { Prompter } from '../ui/prompter.ts';
import {
  isConvertible,
  onlyAdds,
  sameMeaning,
  splitTranslation,
  translateSetup,
  type ConversionNote,
  type Convertible,
} from './translate.ts';

export interface ConvertDeps extends UploadDeps {
  readonly prompter: Prompter;
  readonly registry: () => AgentRegistry;
  readonly api: () => ApiClient;
}

/** One setup's conversion, decided and ready to upload. */
interface PlannedConversion {
  readonly upload: PlannedUpload;
  readonly summary: string;
}

const labelOf = ({ item }: ListedItem) => printableLine(item.label);

/** Notes with the same reason on one line: `Hooks, Theme: every agent has its own`. */
function noteLines(notes: readonly ConversionNote[]): string[] {
  const byReason = new Map<string, string[]>();
  for (const { label, reason } of notes) {
    const labels = byReason.get(reason) ?? [];
    if (!labels.includes(label)) labels.push(label);
    byReason.set(reason, labels);
  }
  return [...byReason].map(
    ([reason, labels]) => `    - ${labels.map(printableLine).join(', ')}: ${printableLine(reason)}`,
  );
}

/**
 * `agentnomad convert`: another agent's saved setup from one that is saved. It works on the saved
 * copies only: they are opened and translated on this PC, in memory, and the result is encrypted
 * and uploaded; no file of any setup here is read or written. What only the other agent has saved
 * stays, what differs is asked about, and what cannot be converted is named.
 */
export function createConvertCommand(deps: ConvertDeps): Pick<CommandHandlers, 'convert'> {
  const { prompter, reporter } = deps;
  const applier = createPushApplier(deps);

  /** The two agents, asked for when flags do not say. */
  async function chooseAgents(
    options: ConvertOptions,
    saved: readonly SavedSetup[],
  ): Promise<{ from: Convertible; to: Convertible }> {
    const all = deps.registry().list().filter(isConvertible);
    const named = (id: string) => {
      const found = all.find((adapter) => adapter.id === id);
      if (found === undefined) {
        throw new Error(
          `"${id}" cannot be converted. Use one of: ${all.map((adapter) => adapter.id).join(', ')}.`,
        );
      }
      return found;
    };
    const ask = async (message: string, among: readonly Convertible[]) => {
      const [only] = among;
      if (only !== undefined && among.length === 1) return only;
      return named(
        await prompter.select(
          message,
          among.map((adapter) => ({ value: adapter.id, label: adapter.displayName })),
        ),
      );
    };
    const to = options.to === undefined ? undefined : named(options.to);
    let from = options.from === undefined ? undefined : named(options.from);
    if (from === undefined) {
      const having = all.filter(
        (adapter) => adapter.id !== to?.id && saved.some((setup) => setup.agent === adapter.id),
      );
      if (having.length === 0) {
        throw new Error('No saved setup to convert. Run `agentnomad push` first.');
      }
      from = await ask(CONVERT_QUESTIONS.from, having);
    }
    const source = from;
    const target =
      to ??
      (await ask(
        CONVERT_QUESTIONS.to,
        all.filter(({ id }) => id !== source.id),
      ));
    if (target.id === source.id) {
      throw new Error('Choose two different agents for --from and --to.');
    }
    return { from: source, to: target };
  }

  async function chooseSetups(
    from: Convertible,
    saved: readonly SavedSetup[],
    options: ConvertOptions,
  ): Promise<readonly SavedSetup[]> {
    // The global setup first, then projects by name, as `agentnomad list` shows them.
    const mine = saved
      .filter((setup) => setup.agent === from.id)
      .sort((a, b) => (a.projectName ?? '').localeCompare(b.projectName ?? ''));
    const nothing = (what: string) =>
      new Error(
        `No saved ${from.displayName} ${what}. Run \`agentnomad list\` to see what is saved.`,
      );
    if (options.global || options.project !== undefined) {
      const chosen = [
        ...(options.global ? [null] : []),
        ...(options.project === undefined ? [] : [options.project]),
      ].map((name) => {
        const setup = mine.find(({ projectName }) => projectName === name);
        if (setup === undefined)
          throw nothing(name === null ? 'global setup' : `project "${name}"`);
        return setup;
      });
      return chosen;
    }
    if (mine.length === 0) throw nothing('setup');
    const [only] = mine;
    if (only !== undefined && mine.length === 1) return [only];
    if (options.yes) {
      const global = mine.find(({ projectName }) => projectName === null);
      if (global === undefined) throw nothing('global setup');
      return [global];
    }
    const keys = await prompter.multiselect(
      CONVERT_QUESTIONS.setups(from.displayName),
      mine.map((setup) => ({
        value: setup.scopeKey,
        label: setupLabel(null, setup.projectName),
      })),
      { required: true, initial: mine.map(({ scopeKey }) => scopeKey) },
    );
    return mine.filter(({ scopeKey }) => keys.includes(scopeKey));
  }

  const download = (
    setup: Pick<SavedSetup, 'agent' | 'scopeKey' | 'projectName'>,
    keys: PushKeys,
  ) =>
    withSession(keys.secrets, () =>
      downloadSetup(setup, {
        api: deps.api(),
        crypto: keys.crypto,
        codec: deps.codec,
        dataKey: keys.dataKey,
      }),
    );

  /** Which things that differ from the saved ones to replace. */
  async function chooseToReplace(
    differing: readonly ListedItem[],
    setup: string,
    options: ConvertOptions,
  ): Promise<ReadonlySet<string>> {
    const all = new Set(differing.map(({ item }) => item.id));
    if (differing.length === 0 || options.conflict === 'overwrite') return all;
    if (options.conflict === 'skip' || options.yes) return new Set();
    return new Set(
      await prompter.multiselect(
        CONVERT_QUESTIONS.replace(setup),
        differing.map((entry) => ({ value: entry.item.id, label: labelOf(entry) })),
        { required: false, initial: [] },
      ),
    );
  }

  async function planOne(
    from: Convertible,
    to: Convertible,
    setup: SavedSetup,
    saved: readonly SavedSetup[],
    options: ConvertOptions,
    keys: PushKeys,
  ): Promise<PlannedConversion | SetupOutcome> {
    const scope: BundleScope =
      setup.projectName === null
        ? { kind: 'global' }
        : { kind: 'project', name: setup.projectName };
    const scopeKey = scopeKeyFor(keys.crypto, keys.dataKey, scope);
    const label = setupLabel(to.displayName, setup.projectName);
    const sourceLabel = setupLabel(from.displayName, setup.projectName);
    const onServer = saved.find((each) => each.agent === to.id && each.scopeKey === scopeKey);

    const spinner = reporter.spinner();
    spinner.start(`Reading the saved ${sourceLabel}…`);
    let source: Awaited<ReturnType<typeof download>>;
    let target: Awaited<ReturnType<typeof download>> | null;
    try {
      source = await download(setup, keys);
      target = onServer === undefined ? null : await download(onServer, keys);
    } finally {
      spinner.stop();
    }

    const split = splitSetup(from.items, rawFiles(source.bundle.files));
    const listedSource = split.items.map((item): ListedItem => ({ item, state: 'only-saved' }));
    const only = options.only === undefined ? null : idsNamed(options.only, listedSource);
    if (options.only !== undefined) {
      const unknown = unmatchedNames(options.only, listedSource);
      if (unknown.length > 0) {
        throw new UnknownItemsError(
          '--only',
          unknown,
          split.items.map(({ id }) => id),
        );
      }
    }
    const savedCopy: SavedCopy | null =
      target === null
        ? null
        : {
            ...splitSetup(to.items, rawFiles(target.bundle.files)),
            sourceOs: target.bundle.sourceOs,
          };
    const translation = translateSetup({
      from,
      to,
      scope: scope.kind,
      source: split,
      // A chat is only ever named by itself, so its reason is said only then.
      wanted: (id) =>
        only === null
          ? split.items.find((item) => item.id === id)?.pickedOnly !== true
          : only.has(id),
      saved: savedCopy?.files ?? [],
    });

    const here = splitTranslation(to, translation);
    const groups = groupsOf(to.items);
    const listed = compareSetups(groups, here, savedCopy ?? { files: [], items: [] }).map(
      (entry): ListedItem =>
        entry.state === 'changed' &&
        savedCopy !== null &&
        sameMeaning(to, entry, scope.kind, here, savedCopy)
          ? { ...entry, state: 'same' }
          : entry,
    );
    const differing = listed.filter(
      (entry) =>
        entry.state === 'changed' && !(savedCopy !== null && onlyAdds(to, entry, savedCopy)),
    );
    const replace = await chooseToReplace(differing, label, options);
    const kept = new Set(differing.map(({ item }) => item.id).filter((id) => !replace.has(id)));
    const take = new Set(
      listed
        .filter(
          ({ item, state }) => (state === 'only-here' || state === 'changed') && !kept.has(item.id),
        )
        .map(({ item }) => item.id),
    );
    const plan = planThings({
      groups,
      here,
      saved: savedCopy,
      listed,
      selection: {
        take,
        keep: new Set(
          listed
            .filter(({ item, state }) => state !== 'only-here' && !take.has(item.id))
            .map(({ item }) => item.id),
        ),
        remove: new Set(),
      },
      leftOutBefore: new Set(),
      os: source.bundle.sourceOs,
    });

    const notes = [
      ...(kept.size === 0
        ? []
        : [
            '  Different, left as they are saved (--overwrite replaces them):',
            `    - ${differing
              .filter(({ item }) => kept.has(item.id))
              .map(labelOf)
              .join(', ')}`,
          ]),
      ...(translation.partly.length === 0
        ? []
        : ['  Converted, with something to know:', ...noteLines(translation.partly)]),
      ...(translation.stays.length === 0
        ? []
        : ['  Not converted:', ...noteLines(translation.stays)]),
    ];
    const nothingNew =
      plan.files.length === 0 ||
      (savedCopy !== null && sameFiles(plan.files, savedCopy.files, savedCopy.orderCounts));
    if (nothingNew) {
      reporter.info(
        [
          here.items.length === 0
            ? `Nothing in the ${sourceLabel} can be converted to ${to.displayName}.`
            : `The saved ${label} already has all of it; nothing to upload.`,
          ...notes,
        ].join('\n'),
      );
      return { setup: label, result: 'done' };
    }
    if (plan.files.length > MAX_BUNDLE_FILES) {
      return { setup: label, result: 'not-done', reason: 'it would hold too many files' };
    }
    return {
      upload: {
        adapter: to,
        setup: label,
        scope,
        scopeKey,
        bundle: {
          formatVersion: BUNDLE_FORMAT_VERSION,
          agent: to.id,
          scope,
          sourceOs: plan.sourceOs,
          agentVersion: target?.bundle.agentVersion ?? null,
          files: portableBundleFiles(withComments(plan.files, savedCopy?.files ?? [])),
        },
        expectedRevision: target?.revision ?? 0,
        notes: changeLines(plan.changes),
        chosen: [],
        // This PC does not have the new copy, so it must not count as known here.
        fromElsewhere: true,
      },
      summary: [
        `${sourceLabel} → ${label}`,
        ...changeLines(plan.changes).map((line) => `  ${line}`),
        ...notes,
      ].join('\n'),
    };
  }

  return {
    async convert(options) {
      const secrets = await deps.secrets();
      const dataKey = await readDataKey(secrets);
      try {
        const keys: PushKeys = { secrets, crypto: await deps.crypto(), dataKey };
        const saved = await withSession(secrets, () =>
          listSavedSetups(deps.api(), keys.crypto, dataKey),
        );
        const { from, to } = await chooseAgents(options, saved);
        const setups = await chooseSetups(from, saved, options);
        const outcomes: SetupOutcome[] = [];
        const planned: PlannedConversion[] = [];
        for (const setup of setups) {
          const one = await planOne(from, to, setup, saved, options, keys);
          if ('result' in one) outcomes.push(one);
          else planned.push(one);
        }
        if (planned.length > 0) {
          reporter.info(planned.map(({ summary }) => summary).join('\n\n'));
          if (to.translator.note !== undefined) reporter.warn(to.translator.note);
          if (!options.yes && !(await prompter.confirm(CONVERT_QUESTIONS.confirm, true))) {
            reporter.info('Nothing was saved.');
            return;
          }
          const uploads = planned.map(({ upload }) => ({ ...upload, notes: [] }));
          outcomes.push(...(await applier.apply({ uploads, outcomes: [] }, keys)));
          reporter.info(CONVERT_QUESTIONS.next(to.displayName, to.id));
        }
        finishSetups('push', outcomes);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
