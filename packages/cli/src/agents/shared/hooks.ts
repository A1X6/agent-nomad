import { canonicalJson, isJsonObject } from '../../system/json.ts';
import type { CollectedFile } from '../adapter.ts';
import type { HookCommand, PortableHook, PortablePart } from '../portable.ts';
import { segments } from './translation.ts';

/*
 * Hooks as Claude Code and Codex both write them: `{ Stop: [{ matcher, hooks: [{ type, command }] }] }`.
 * The tables look the same, but not every event, tool name and field is in both, so a hook that
 * would not do the same there is named and left out, never copied as if it did.
 */

/** Events both have, with what their `matcher` may name; `null`: it is not used. */
const EVENTS: Readonly<Record<string, 'tool' | 'any' | readonly string[] | null>> = {
  PreToolUse: 'tool',
  PermissionRequest: 'tool',
  PostToolUse: 'tool',
  PreCompact: ['manual', 'auto'],
  PostCompact: ['manual', 'auto'],
  SessionStart: ['startup', 'resume', 'clear', 'compact', 'fork'],
  SessionEnd: [],
  UserPromptSubmit: null,
  SubagentStart: 'any',
  SubagentStop: 'any',
  Stop: null,
};

/** Tool names a matcher may use in both; Codex's own name for a change of files is both of these. */
const SHARED_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Edit', 'Write']);
const FILE_CHANGE = 'apply_patch';
const POWERSHELL = 'PowerShell';

/** A matcher as Claude Code needs it: one for `Bash` alone never sees what PowerShell runs. */
export const withPowerShell = (matcher: string | null): string | null =>
  matcher === null
    ? null
    : matcher
        .split('|')
        .flatMap((name) => (name === 'Bash' ? [name, POWERSHELL] : [name]))
        .join('|');

/** Fields of a command hook that mean the same in both, or only change how it looks. */
const FIELDS: ReadonlySet<string> = new Set([
  'type',
  'command',
  'timeout',
  'statusMessage',
  'async',
  'commandWindows',
  'command_windows',
  'additionalContextLimit',
]);

/**
 * The tools of an MCP server a matcher names, so that both read it the same: a plain name is that one
 * tool, anything else a pattern. `^mcp__db__` without its `^` would be a plain name that matches
 * nothing. `hyphens`: whether a name with a hyphen is a pattern where it comes from.
 */
function serverTools(written: string, hyphens: boolean): string {
  const name = written.replace(/^\^|\$$/g, '');
  const isPattern = /[^\w-]/.test(name) || (hyphens && name.includes('-'));
  const isOpen = (written.startsWith('^') || isPattern) && !written.endsWith('$');
  return isOpen && !name.endsWith('*') ? `${name}.*` : name;
}

/** A matcher both understand, and the names in it that only one has; `null`: none is left. */
function sharedMatcher(
  event: string,
  matcher: string,
  hyphens: boolean,
): { readonly matcher: string | null; readonly dropped: readonly string[] } | null {
  const known = EVENTS[event];
  if (['', '*', '.*'].includes(matcher) || known === null || known === undefined) {
    return { matcher: null, dropped: [] };
  }
  // Claude Code takes a comma between names as well.
  const names = matcher.split(hyphens ? '|' : /[|,]/).map((name) => {
    const written = name.trim();
    return /^\^?mcp__/.test(written)
      ? serverTools(written, hyphens)
      : written.replace(/^\^|\$$/g, '');
  });
  // Anything but a list of names (`(a|b)c`) is not taken apart.
  if (names.some((name) => !/^[\w.*-]+$/.test(name))) return null;
  const kept = names.flatMap((name) => {
    if (known === 'any') return [name];
    if (known !== 'tool') return known.includes(name) ? [name] : [];
    if (name === FILE_CHANGE) return ['Edit', 'Write'];
    // Claude Code's other shell; Codex has one name for all.
    if (name === POWERSHELL) return ['Bash'];
    return SHARED_TOOLS.has(name) || name.startsWith('mcp__') ? [name] : [];
  });
  if (kept.length === 0) return null;
  const dropped = names.filter(
    (name) => !kept.includes(name) && name !== FILE_CHANGE && name !== POWERSHELL,
  );
  return { matcher: [...new Set(kept)].join('|'), dropped };
}

/** How an agent writes its own folder in a hook's command. */
export interface HookFolder {
  /** Finds it at the start of a path, up to and with its `hooks/` when that is there. */
  readonly pattern: RegExp;
  /** The folder's name anywhere: what `pattern` did not find is named. */
  readonly name: RegExp;
  /** Variables only this agent sets; a command that still has one works nowhere else. */
  readonly ownVariables: RegExp;
  /** Whether a matcher with a hyphen in it is a pattern for this agent, not a plain name. */
  readonly hyphenIsPattern?: boolean;
}

const FILE_CHANGES =
  'for changed files Claude Code gives a hook the path (file_path) and Codex the patch as text (command): check that your script reads what it gets';

/** The hooks of a table that mean the same elsewhere, and what cannot come along. */
export function readHooks(
  table: unknown,
  folder: HookFolder,
): { readonly hooks: readonly PortableHook[]; readonly lost: readonly string[] } {
  const hooks: PortableHook[] = [];
  const lost = new Set<string>();
  for (const [event, groups] of Object.entries(isJsonObject(table) ? table : {})) {
    const leave = (why: string) => lost.add(`a ${event} hook stays: ${why}`);
    if (!(event in EVENTS)) {
      leave('only one of the agents has this event');
      continue;
    }
    for (const group of Array.isArray(groups) ? (groups as unknown[]) : [groups]) {
      const handlers = isJsonObject(group) ? group['hooks'] : undefined;
      if (!isJsonObject(group) || !Array.isArray(handlers)) {
        leave('it cannot be read');
        continue;
      }
      const written = typeof group['matcher'] === 'string' ? group['matcher'] : '';
      const matched = sharedMatcher(event, written, folder.hyphenIsPattern === true);
      if (matched === null || Object.keys(group).some((k) => k !== 'matcher' && k !== 'hooks')) {
        leave(`"${written}" matches nothing there`);
        continue;
      }
      for (const handler of handlers as unknown[]) {
        const { type = 'command', command } = isJsonObject(handler) ? handler : {};
        if (!isJsonObject(handler) || type !== 'command' || typeof command !== 'string') {
          leave('it is no plain command');
          continue;
        }
        // `async: false` and the like say what is so without them.
        const others = Object.entries(handler)
          .filter(([key, value]) => !FIELDS.has(key) && value !== false)
          .map(([key]) => key);
        if (others.length > 0) {
          leave(`its setting ${others.join(', ')} is not in both`);
          continue;
        }
        const pieces: HookCommand = segments(command, folder.pattern, (match) => ({
          scripts: match[0].includes('"') ? ('quoted' as const) : ('plain' as const),
        }));
        if (pieces.some((piece) => typeof piece === 'string' && folder.ownVariables.test(piece))) {
          leave('its command uses a variable only this agent sets');
          continue;
        }
        if (pieces.some((piece) => typeof piece === 'string' && folder.name.test(piece))) {
          lost.add(`the path in the command of a ${event} hook stays as it is; change it there`);
        }
        const { timeout, statusMessage, async: background } = handler;
        const only = ['commandWindows', 'command_windows', 'additionalContextLimit'].filter(
          (key) => handler[key] !== undefined,
        );
        if (only.length > 0) lost.add(`a ${event} hook loses its ${only.join(', ')}`);
        hooks.push({
          event,
          matcher: matched.matcher,
          command: pieces,
          ...(typeof timeout === 'number' && { timeout }),
          ...(typeof statusMessage === 'string' && { message: statusMessage }),
          ...(background === true && { background }),
        });
        if (matched.dropped.length > 0) {
          lost.add(`a ${event} hook does not see ${matched.dropped.join(', ')} there`);
        }
        const forFiles = matched.matcher === null || /\b(Edit|Write)\b/.test(matched.matcher);
        if (EVENTS[event] === 'tool' && forFiles) lost.add(FILE_CHANGES);
      }
    }
  }
  return { hooks, lost: [...lost] };
}

/** Scripts that read variables only their own agent sets, as what is said of them. */
export const ownVariablesIn = (
  scripts: readonly Pick<CollectedFile, 'path' | 'content'>[],
  variables: RegExp,
): string[] =>
  scripts
    .filter((file) => variables.test(new TextDecoder().decode(file.content)))
    .map((file) => `${file.path} uses variables only this agent sets; change it there`);

/** A command with the agent's own folder where the scripts are. */
export const commandText = (
  command: HookCommand,
  scripts: (form: 'plain' | 'quoted') => string,
): string =>
  command.map((piece) => (typeof piece === 'string' ? piece : scripts(piece.scripts))).join('');

/** What a hook does, however its path is quoted and however long it may take. */
const hookId = ({ event, matcher, command }: PortableHook): string =>
  canonicalJson({
    event,
    matcher,
    command: commandText(command, () => '\u0000').replaceAll('"', ''),
  });

/** `saved`, a table of hooks (its own folder as `folder` says), with each of `hooks` it does not have. */
export function addHooks(
  saved: unknown,
  hooks: readonly PortableHook[],
  folder: HookFolder,
  handlerOf: (hook: PortableHook) => Record<string, unknown>,
): Record<string, unknown> {
  const idsIn = (hooksTable: unknown) => readHooks(hooksTable, folder).hooks.map(hookId);
  const known = new Set(idsIn(saved));
  const table = new Map<string, unknown[]>(
    Object.entries(isJsonObject(saved) ? saved : {}).map(([event, groups]) => [
      event,
      Array.isArray(groups) ? [...(groups as unknown[])] : [groups],
    ]),
  );
  for (const hook of hooks) {
    const group = {
      ...(hook.matcher !== null && { matcher: hook.matcher }),
      hooks: [
        {
          type: 'command',
          ...handlerOf(hook),
          ...(hook.timeout !== undefined && { timeout: hook.timeout }),
          ...(hook.message !== undefined && { statusMessage: hook.message }),
          ...(hook.background === true && { async: true }),
        },
      ],
    };
    const groups = table.get(hook.event) ?? [];
    // As this agent reads it back: its folder may be written in the command in another way.
    const [id = canonicalJson(group)] = idsIn({ [hook.event]: [group] });
    if (known.has(id) || groups.some((each) => canonicalJson(each) === canonicalJson(group))) {
      continue;
    }
    known.add(id);
    table.set(hook.event, [...groups, group]);
  }
  return Object.fromEntries(table);
}

/** The scripts of a hooks part as files of an agent whose hooks are in `folder`. */
export const scriptFiles = (
  part: Extract<PortablePart, { kind: 'hooks' }>,
  folder: string,
): CollectedFile[] => part.scripts.map((file) => ({ ...file, path: `${folder}${file.path}` }));
