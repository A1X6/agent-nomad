import type { ScopeTarget } from '../adapter.ts';
import type { Action, PortableRule } from '../portable.ts';
import { MORE_TOOLS_OF, TOOLS, TOOLS_OF } from './claude-code-translation.data.ts';

/*
 * Claude Code's permission rules (`Bash(git push *)`) in the shared form and back, by its
 * permissions docs (2.1.358). A rule whose meaning is not certain is never guessed: `null`.
 */

const MCP_TOOL = /^mcp__(.+?)(?:__(.+))?$/;

/** `Bash` → `shell`, `mcp__github__search` → that server's tool; `null`: no action others have. */
export function actionOf(tool: string): Action | null {
  const mcp = MCP_TOOL.exec(tool);
  if (mcp?.[1] !== undefined) {
    const name = mcp[2] === undefined || mcp[2] === '*' ? null : mcp[2];
    return mcp[1].includes('*') || name?.includes('*') === true
      ? null
      : { server: mcp[1], tool: name };
  }
  return TOOLS[tool] ?? null;
}

/** A server or tool in a tool's name: anything but letters, digits, `_` and `-` is `_` there. */
const plain = (name: string) => name.replace(/[^\w-]/g, '_');

/** The tools an action is here, as a subagent lists them. */
export const toolsOf = (action: Action): readonly string[] =>
  typeof action === 'object'
    ? [`mcp__${plain(action.server)}${action.tool === null ? '' : `__${plain(action.tool)}`}`]
    : TOOLS_OF[action];

/** Every tool to name when the action is taken away or asked about. */
export const everyToolOf = (action: Action): readonly string[] => [
  ...toolsOf(action),
  ...(typeof action === 'object' ? [] : (MORE_TOOLS_OF[action] ?? [])),
];

/** Tools that are only a part of an action: a rule for all of one is no rule for the action. */
const PARTS: ReadonlySet<string> = new Set(Object.values(MORE_TOOLS_OF).flat());

/** Whether `tool` is only a part of an action that none of `names` has the main tools of. */
export function isPartAlone(tool: string, names: ReadonlySet<string>): boolean {
  const action = TOOLS[tool];
  return (
    PARTS.has(tool) && action !== undefined && !TOOLS_OF[action].some((main) => names.has(main))
  );
}

/** A path rule from where it starts (`//` the disk, `/` the settings' folder) to the shared form. */
function pathFrom(
  path: string,
  effect: PortableRule['effect'],
  scope: ScopeTarget['kind'],
): string {
  if (path.startsWith('//')) return path.slice(1);
  if (path.startsWith('~/')) return path;
  if (path.startsWith('/')) return scope === 'project' ? path.slice(1) : `~/.claude${path}`;
  const relative = path.replace(/^\.\//, '');
  // A relative one that asks or denies counts at any depth; one that allows does not.
  return effect === 'allow' || relative.startsWith('**/') ? relative : `**/${relative}`;
}

/** Not an exception to other rules (`!x`), and no Windows path, which is written `//c/x` here. */
const isPathRule = (about: string) => !/^(!|[A-Za-z]:[\\/])/.test(about);

export function readRule(
  text: string,
  effect: PortableRule['effect'],
  scope: ScopeTarget['kind'],
): PortableRule | null {
  const [, tool = '', about] = /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(text.trim()) ?? [];
  const action = actionOf(tool);
  if (action === null) return null;
  if (about === undefined || about === '*') {
    return PARTS.has(tool) ? null : { effect, action, on: null };
  }
  if (typeof action === 'object') return null;
  const on = ((): string | null => {
    switch (action) {
      case 'shell': {
        // `git push:*` is the older way to write `git push *`.
        const command = about.replace(/:\*$/, ' *');
        return /^\w+\s*:\s*\S+$/.test(command) ? null : command;
      }
      case 'read':
        return isPathRule(about) ? pathFrom(about, effect, scope) : null;
      case 'edit':
        // Only `Edit(path)` is ever matched against a path.
        return tool === 'Edit' && isPathRule(about) ? pathFrom(about, effect, scope) : null;
      case 'web-fetch':
        return /^domain:\s*(\S+)$/.exec(about)?.[1] ?? null;
      case 'agent':
      case 'skill':
        return /^[\w./-]+$/.test(about) ? about : null;
      default:
        return null;
    }
  })();
  return on === null ? null : { effect, action, on };
}

/**
 * The shared form as Claude Code writes it; an action may be several of its tools. `powershell`:
 * whether a rule for some commands is written for PowerShell too. A denial for Bash turns that tool
 * off, unless there is such a rule for it (tools reference, 2.1.358), so one could make it looser.
 */
export function writeRule(
  { action, on, effect }: PortableRule,
  scope: ScopeTarget['kind'],
  powershell: boolean,
): string[] {
  if (on === null || typeof action === 'object') {
    // A subagent's list is where `Monitor` counts; as a command it follows the rules for Bash.
    return (effect === 'allow' ? toolsOf(action) : everyToolOf(action)).filter(
      (tool) => tool !== 'Monitor',
    );
  }
  const tool = toolsOf(action)[0] ?? '';
  if (action === 'web-fetch') return [`${tool}(domain:${on})`];
  if (action === 'shell') {
    // A last `:*` would mean ` *` here.
    const command = on.replace(/:\*$/, '*');
    // With one `*` a last ` *` may be nothing at all; with more it must be something.
    const commands =
      effect !== 'allow' && /\*.* \*$/.test(command)
        ? [command, command.replace(/ \*$/, '')]
        : [command];
    // On Windows Claude Code has a tool for PowerShell, which has rules of its own.
    return effect === 'allow' || !powershell
      ? commands.map((each) => `Bash(${each})`)
      : commands.flatMap((each) => [`Bash(${each})`, `PowerShell(${each})`]);
  }
  if (action !== 'read' && action !== 'edit') return [`${tool}(${on})`];
  // `C:/x` is `//c/x` here.
  const drive = /^([A-Za-z]):\/(.*)$/s.exec(on);
  if (drive !== null) {
    return [`${tool}(//${(drive[1] ?? '').toLowerCase()}/${drive[2] ?? ''})`];
  }
  if (on.startsWith('/')) return [`${tool}(/${on})`];
  const anchored = scope === 'project' && !/^(~|\*\*)\//.test(on);
  return [`${tool}(${anchored ? '/' : ''}${on})`];
}
