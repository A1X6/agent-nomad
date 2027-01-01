import type {
  AgentAdapter,
  CollectedFile,
  ScopeTarget,
  SetupItem,
  SetupItems,
} from '../agents/adapter.ts';
import type { NamedPart, PortablePart, SetupTranslator } from '../agents/portable.ts';
import { ENV_BUNDLE_PATH, envSectionFile, parseEnvSection } from '../env/env-section.ts';
import { scanEnvReferences } from '../env/env-references.ts';
import { sameContent, splitSetup, type ListedItem, type SplitSetup } from '../items/setup-items.ts';
import { isJsonObject, canonicalJson, settingsObject } from '../system/json.ts';

/*
 * One saved setup as another agent's, thing by thing, through the shared form each adapter
 * reads and writes. Pure: no questions, no files, no network.
 */

/** An agent that can be converted from and to. */
export type Convertible = AgentAdapter & {
  readonly items: SetupItems;
  readonly translator: SetupTranslator;
};

export const isConvertible = (adapter: AgentAdapter): adapter is Convertible =>
  adapter.items !== undefined && adapter.translator !== undefined;

/** Something that did not come along, whole or in part. */
export interface ConversionNote {
  readonly label: string;
  readonly reason: string;
}

export interface Translation {
  /** The setup as the other agent's files, in portable form. */
  readonly files: readonly CollectedFile[];
  /** Things that came along, but not all of them. */
  readonly partly: readonly ConversionNote[];
  /** Things, or single ones of several in it, that did not come along at all. */
  readonly stays: readonly ConversionNote[];
}

/** What two parts must not both be: the other agent has one place for it. */
function placeOf(part: PortablePart): string | null {
  switch (part.kind) {
    case 'instructions':
    case 'worktree-files':
      return part.kind;
    case 'document':
      return `${part.kind} ${part.from} ${part.path}`.toLowerCase();
    case 'permissions':
    case 'hooks':
      return null;
    default:
      return `${part.kind} ${part.name}`.toLowerCase();
  }
}

/** The first part of each name; a second one (an agent in two folders) is said in `partly`. */
function oncePerName(parts: readonly NamedPart[], partly: ConversionNote[]): NamedPart[] {
  const taken = new Set<string>();
  return parts.filter(({ label, part }) => {
    const place = placeOf(part);
    if (place === null || !taken.has(place)) {
      if (place !== null) taken.add(place);
      return true;
    }
    if (part.kind !== 'document') {
      partly.push({
        label,
        reason: 'there is another one with this name; only the first came along',
      });
    }
    return false;
  });
}

/**
 * `wanted`: which things to convert. Environment values follow the variables the written files
 * use; the others stay.
 */
export function translateSetup(input: {
  readonly from: Convertible;
  readonly to: Convertible;
  readonly scope: ScopeTarget['kind'];
  readonly source: SplitSetup;
  readonly wanted: (id: string) => boolean;
  /** What the other agent has saved already. */
  readonly saved: readonly CollectedFile[];
}): Translation {
  const { from, to, scope, source, wanted, saved } = input;
  const parts: NamedPart[] = [];
  const partly: ConversionNote[] = [];
  const stays: ConversionNote[] = [];
  const env = source.files.find((file) => file.path === ENV_BUNDLE_PATH);
  for (const item of source.items) {
    if (!wanted(item.id) || item.files.some((file) => file.path === ENV_BUNDLE_PATH)) continue;
    const { label } = item;
    const read = from.translator.read(item, scope, source.files);
    if ('reason' in read) {
      stays.push({ label, reason: read.reason });
      continue;
    }
    const lacking = (part: PortablePart) => to.translator.lacks?.[part.kind];
    const lacked = [...new Set(read.parts.flatMap((part) => lacking(part) ?? []))];
    const taken = read.parts.filter((part) => lacking(part) === undefined);
    if (lacked.length > 0 && taken.length === 0) {
      stays.push({ label, reason: lacked.join('; ') });
      continue;
    }
    parts.push(...taken.map((part) => ({ label, part })));
    partly.push(...[...read.lost, ...lacked].map((reason) => ({ label, reason })));
  }
  const written = to.translator.write(oncePerName(parts, partly), scope, saved);
  for (const { label, reason, whole } of written.lost) {
    (whole === true ? stays : partly).push({ label, reason });
  }

  const files = [...written.files];
  const values = env === undefined ? null : parseEnvSection(env.content);
  if (values !== null) {
    const used = new Set(
      scanEnvReferences(files, to.envReferences).variables.map(({ name }) => name),
    );
    const variables = Object.fromEntries(
      Object.entries(values.variables).filter(([name]) => used.has(name)),
    );
    if (Object.keys(variables).length > 0) files.push(envSectionFile({ variables }));
  }
  return { files, partly, stays };
}

/** Whether `more` holds all that `less` says: every key, and every entry of a list. */
function holds(more: unknown, less: unknown): boolean {
  if (Array.isArray(more) && Array.isArray(less)) {
    const known = new Set(more.map((each) => canonicalJson(each)));
    return less.every((each) => known.has(canonicalJson(each)));
  }
  if (isJsonObject(more) && isJsonObject(less)) {
    return Object.entries(less).every(([key, value]) => key in more && holds(more[key], value));
  }
  return canonicalJson(more) === canonicalJson(less);
}

/**
 * Whether the converted thing only adds to the saved one (an instruction file, a permission, a
 * denial in an agent), so taking it loses nothing and needs no question.
 */
export function onlyAdds(to: Convertible, entry: ListedItem, saved: SplitSetup): boolean {
  const before = saved.items.find((item) => item.id === entry.item.id);
  return (
    before?.files.every((file) => {
      const now = entry.item.files.find((each) => each.path === file.path);
      if (now === undefined) return false;
      if (sameContent(now, file) || to.translator.onlyStricter?.(now, file) === true) return true;
      const [more, less] = [now, file].map((each) => settingsObject(each.content, each.path));
      return more != null && less != null && holds(more, less);
    }) ?? false
  );
}

/** A thing in the shared form, as text, with what that form cannot say; `null` when it has none. */
function meaningOf(
  { translator }: Convertible,
  item: SetupItem,
  scope: ScopeTarget['kind'],
  all: readonly CollectedFile[],
): { readonly parts: string; readonly more: readonly string[] } | null {
  const read = translator.read(item, scope, all);
  if ('reason' in read) return null;
  const parts = JSON.stringify(read.parts, (_key, value: unknown) =>
    value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value,
  );
  return { parts, more: [...read.lost, ...(read.limits ?? [])] };
}

/**
 * Whether the converted thing and the saved one say the same in other words (spaces, quotes,
 * settings only the saved one has): then the saved one stays, without a question. What only the
 * converted one says, as a new denial, is a difference.
 */
export function sameMeaning(
  to: Convertible,
  entry: ListedItem,
  scope: ScopeTarget['kind'],
  here: SplitSetup,
  saved: SplitSetup,
): boolean {
  const before = saved.items.find((item) => item.id === entry.item.id);
  if (before === undefined) return false;
  // Beside all that is saved: a rule may name a server only the saved setup has.
  const now = meaningOf(to, entry.item, scope, [...here.files, ...saved.files]);
  const was = meaningOf(to, before, scope, saved.files);
  return (
    now !== null &&
    was !== null &&
    now.parts === was.parts &&
    now.more.every((each) => was.more.includes(each))
  );
}

/** The converted setup split into the other agent's things. */
export const splitTranslation = (to: Convertible, { files }: Translation): SplitSetup =>
  splitSetup(to.items, files);
