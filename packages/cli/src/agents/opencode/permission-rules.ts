import { isJsonObject } from '../../system/json.ts';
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

/** The rules of a `permissions` list, or of version 1's `permission` (`{ bash: { "*": "ask" } }`). */
export function rulesIn(value: unknown): OpencodeRule[] {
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
  return Object.entries(isJsonObject(value) ? value : {}).flatMap(([action, rule]) =>
    isEffect(rule)
      ? [{ action, resource: '*', effect: rule }]
      : Object.entries(isJsonObject(rule) ? rule : {}).flatMap(([resource, effect]) =>
          isEffect(effect) ? [{ action, resource, effect }] : [],
        ),
  );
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
function pathFrom(resource: string): string | null {
  const parts = resource
    .replace(/^\$HOME(?=\/)/, '~')
    .replace(/^\.\//, '')
    .split('/');
  const last = parts.length - 1;
  const read = parts.flatMap((part, index): (string | null)[] => {
    if (part === '*') return ['**'];
    if (!/[*?]/.test(part)) return [part];
    // `*.env` is a file with that ending in any folder.
    return index === last && /^\*[^*?]+$/.test(part) ? ['**', part] : [null];
  });
  return read.includes(null)
    ? null
    : read.filter((part, index) => part !== '**' || read[index - 1] !== '**').join('/');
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
        return pathFrom(resource);
      case 'web-fetch':
        return /^(?:https?|http\*|\*):\/\/((?:\*\.)?[\w.-]+)\/\*$/.exec(resource)?.[1] ?? null;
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
  const path = on.replaceAll('**', '*');
  // A folder's name stands for all that is in it.
  return /(^|\/)[^/.*]+$/.test(path) ? [path, `${path}/*`] : [path];
}

export function writeRule({ effect, action, on }: PortableRule): OpencodeRule[] {
  const resources =
    on === null
      ? ['*']
      : action === 'read' || action === 'edit'
        ? pathsTo(on)
        : action === 'web-fetch'
          ? [`*://${on}`, `*://${on}/*`]
          : [on];
  return resources.map((resource) => ({ action: actionName(action), resource, effect }));
}
