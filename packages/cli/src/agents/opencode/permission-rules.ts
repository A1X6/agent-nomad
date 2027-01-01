import { canonicalJson, isJsonObject } from '../../system/json.ts';
import type { Action, PortableRule } from '../portable.ts';
import { ACTIONS, OLD_ACTIONS, OWN_ACTIONS } from './opencode-translation.data.ts';

/*
 * OpenCode's permissions in the shared form and back, by its permissions docs (2.7.0): a list
 * where the last rule that matches wins, `*` matches through folders, and what no rule names
 * is allowed. A rule whose meaning is not certain is never guessed: `null`.
 */

export interface OpencodeRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: PortableRule['effect'];
}

const EFFECTS: ReadonlySet<unknown> = new Set(['allow', 'ask', 'deny']);
const isEffect = (value: unknown): value is PortableRule['effect'] => EFFECTS.has(value);

/** The name version 2 has for an action of version 1 (its migration page). */
const newName = (action: string): string => {
  const known = Object.hasOwn(OLD_ACTIONS, action) ? OLD_ACTIONS[action] : undefined;
  return known === undefined ? action : ACTIONS[known];
};

/**
 * All rules of a settings file or an agent, in the order they count: version 1's `tools`
 * (`{ bash: false }`) and `permission`, then the list of version 2.
 */
export function rulesOf(from: Readonly<Record<string, unknown>>): OpencodeRule[] {
  const { tools, permission, permissions } = from;
  return [
    ...Object.entries(isJsonObject(tools) ? tools : {}).flatMap(([name, isOn]) =>
      typeof isOn === 'boolean'
        ? [{ action: newName(name), resource: '*', effect: isOn ? 'allow' : 'deny' } as const]
        : [],
    ),
    ...rulesIn(permission),
    ...rulesIn(permissions),
  ];
}

/** The rules of a `permissions` list, or of version 1's `permission` (`{ bash: { "*": "ask" } }`). */
function rulesIn(value: unknown): OpencodeRule[] {
  // Version 1: one word for everything.
  if (isEffect(value)) return [{ action: '*', resource: '*', effect: value }];
  if (Array.isArray(value)) {
    return (value as unknown[]).flatMap((rule) =>
      isJsonObject(rule) &&
      typeof rule['action'] === 'string' &&
      typeof rule['resource'] === 'string' &&
      isEffect(rule['effect'])
        ? [{ action: rule['action'], resource: rule['resource'], effect: rule['effect'] }]
        : [],
    );
  }
  return Object.entries(isJsonObject(value) ? value : {}).flatMap(([name, rule]) => {
    const action = newName(name);
    return isEffect(rule)
      ? [{ action, resource: '*', effect: rule }]
      : Object.entries(isJsonObject(rule) ? rule : {}).flatMap(([resource, effect]) =>
          isEffect(effect) ? [{ action, resource, effect }] : [],
        );
  });
}

const FROM_HERE = new Map(
  Object.entries(ACTIONS).map(([action, name]) => [name, action as Exclude<Action, object>]),
);

/** A part of an MCP tool's name, as OpenCode writes it. */
const plain = (name: string) => name.replace(/[^\w-]/g, '_');

/** `servers`: the names of the setup's servers, as `<server>_<tool>` alone does not tell them. */
function actionOf(name: string, servers: readonly string[]): Action | null {
  const known = FROM_HERE.get(name) ?? OLD_ACTIONS[name];
  if (known !== undefined) return known;
  if (OWN_ACTIONS.has(name)) return null;
  const server = servers
    .filter((each) => name.startsWith(`${plain(each)}_`))
    .sort((a, b) => b.length - a.length)[0];
  if (server === undefined) return null;
  const tool = name.slice(plain(server).length + 1);
  if (tool === '*') return { server, tool: null };
  return tool.includes('*') ? null : { server, tool };
}

export const actionName = (action: Action): string =>
  typeof action === 'object'
    ? `${plain(action.server)}_${action.tool === null ? '*' : plain(action.tool)}`
    : ACTIONS[action];

/** `*` through folders as `**`; `null` where the shared form cannot say the same. */
function pathFrom(resource: string, effect: PortableRule['effect']): string | null {
  const parts = resource
    .replaceAll('\\', '/')
    .replace(/^\$HOME(?=\/)/, '~')
    .replace(/^([A-Za-z]):(?=\/)/, (_drive, letter: string) => `/${letter.toLowerCase()}`)
    .replace(/^\.\//, '')
    .split('/');
  const last = parts.length - 1;
  const read = parts.flatMap((part, index): (string | null)[] => {
    if (part === '*') return ['**'];
    if (!/[*?]/.test(part)) return [part];
    // `*.env` is a file with that ending in any folder.
    return index === last && /^\*[^*?]+$/.test(part) ? ['**', part] : [null];
  });
  if (read.includes(null)) return null;
  const path = read.filter((part, index) => part !== '**' || read[index - 1] !== '**').join('/');
  // A `*` at the start goes through every folder of the disk, not only those of the project.
  return effect !== 'allow' && path.startsWith('**/') ? `/${path}` : path;
}

/** The host an address pattern is for; one that allows less than the whole host is not one. */
function webHost(resource: string, effect: PortableRule['effect']): string | null {
  const [, host, rest = ''] =
    /^(?:https?|http\*|\*):\/\/((?:\*\.)?[\w.-]+)(\/\*|\?\*|:\*)?$/.exec(resource) ?? [];
  return host === undefined || (effect === 'allow' && rest !== '/*') ? null : host;
}

export function readRule(rule: OpencodeRule, servers: readonly string[]): PortableRule | null {
  const action = actionOf(rule.action, servers);
  if (action === null) return null;
  const { effect, resource } = rule;
  if (resource === '*') return { effect, action, on: null };
  if (typeof action === 'object') return null;
  const on = ((): string | null => {
    switch (action) {
      case 'shell':
        return resource.includes('?') ? null : resource;
      case 'read':
      case 'edit':
        return pathFrom(resource, effect);
      case 'web-fetch':
        return webHost(resource, effect);
      case 'agent':
      case 'skill':
        return /[*?]/.test(resource) ? null : resource;
      default:
        return null;
    }
  })();
  return on === null ? null : { effect, action, on };
}

/** Every way a path pattern can match here, where `*` goes through folders. */
function pathsTo(on: string): string[] {
  const zeroOrMore = /(^|\/)\*\*\//;
  if (zeroOrMore.test(on)) {
    return [
      ...pathsTo(on.replace(zeroOrMore, '$1')),
      ...pathsTo(on.replace(zeroOrMore, '$1\u0000/')),
    ].map((path) => path.replaceAll('\u0000', '*'));
  }
  const path = on.replaceAll('**', '*').replace(/\/$/, '');
  // A name may be a folder's, and stands for all that is in it.
  return path.endsWith('*') ? [path] : [path, `${path}/*`];
}

/** Any folder of the disk, of a drive or of the home folder. */
const ANYWHERE = /^(?:~|\/[A-Za-z])?\/\*\*\/(.+)$/;

/** Whether a rule is for one folder that is not in the project, unless it is the open one. */
export const isOfOneFolder = ({ action, on }: PortableRule): boolean =>
  (action === 'read' || action === 'edit') && on !== null && /^~?\//.test(on) && !ANYWHERE.test(on);

/**
 * The same for a rule from the disk or the home folder: a file in the open project is matched by its
 * path from there, so one for any folder is written from there as well; and `/c/…` is `C:/…`.
 */
function placesTo(on: string): string[] {
  const anywhere = ANYWHERE.exec(on)?.[1];
  const drive = /^\/([A-Za-z])\/(.+)$/.exec(on);
  return [
    ...(anywhere === undefined ? [] : pathsTo(`**/${anywhere}`)),
    ...pathsTo(on),
    ...(drive?.[1] === undefined ? [] : pathsTo(`${drive[1].toUpperCase()}:/${drive[2] ?? ''}`)),
  ];
}

/** Whether a path pattern uses a form OpenCode reads as plain text (`[Ss]ecret`). */
export const isBeyondPatterns = ({ action, on }: PortableRule): boolean =>
  (action === 'read' || action === 'edit') && on !== null && /[[\]{}]/.test(on);

/** `*` and `?` in the name of an action or a resource, as OpenCode matches them. */
const matchesName = (pattern: string, name: string): boolean =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.')}$`,
    's',
  ).test(name);

/** Whether two names with `*` in them (`gh_*`, `*_create`) may both match one. */
function mayOverlap(a: string, b: string): boolean {
  if (!a.includes('*') || !b.includes('*')) return false;
  const [starts, ends] = [
    [a, b].map((name) => name.slice(0, name.indexOf('*'))),
    [a, b].map((name) => name.slice(name.lastIndexOf('*') + 1)),
  ];
  const [startA = '', startB = ''] = starts;
  const [endA = '', endB = ''] = ends;
  return (
    (startA.startsWith(startB) || startB.startsWith(startA)) &&
    (endA.endsWith(endB) || endB.endsWith(endA))
  );
}

/** What two action names share, or `b` where that has no name of its own; `null`: nothing. */
export const sharedAction = (a: string, b: string): string | null =>
  matchesName(a, b) ? b : matchesName(b, a) ? a : mayOverlap(a, b) ? b : null;

/** Whether `now` is `before` with rules that forbid or ask put in, none of which undoes a denial. */
export function onlyStricter(
  now: readonly OpencodeRule[],
  before: readonly OpencodeRule[],
): boolean {
  let next = 0;
  for (const [index, rule] of now.entries()) {
    const old = before[next];
    if (old !== undefined && canonicalJson(old) === canonicalJson(rule)) {
      next += 1;
      continue;
    }
    if (rule.effect === 'allow') return false;
    if (rule.effect === 'deny') continue;
    for (const earlier of now.slice(0, index).reverse()) {
      if (sharedAction(earlier.action, rule.action) === null) continue;
      if (earlier.effect === 'deny') return false;
      // All before this one counts no more.
      if (earlier.resource === '*' && matchesName(earlier.action, rule.action)) break;
    }
  }
  return next === before.length;
}

export function writeRule({ effect, action, on }: PortableRule): OpencodeRule[] {
  const resources =
    on === null
      ? ['*']
      : action === 'read' || action === 'edit'
        ? placesTo(on)
        : action === 'web-fetch'
          ? // `?` is any one character, so a port or a question after the host counts too.
            [`*://${on}`, `*://${on}${effect === 'allow' ? '/' : '?'}*`]
          : [on];
  return resources.map((resource) => ({ action: actionName(action), resource, effect }));
}
