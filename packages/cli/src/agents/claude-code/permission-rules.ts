import type { ScopeTarget } from '../adapter.ts';
import type { Action, PortableRule } from '../portable.ts';
import { TOOLS, TOOLS_OF } from './claude-code-translation.data.ts';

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

/** The tools an action is here, as a subagent lists them. */
export const toolsOf = (action: Action): readonly string[] =>
  typeof action === 'object'
    ? [`mcp__${action.server}${action.tool === null ? '' : `__${action.tool}`}`]
    : TOOLS_OF[action];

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

export function readRule(
  text: string,
  effect: PortableRule['effect'],
  scope: ScopeTarget['kind'],
): PortableRule | null {
  const [, tool = '', about] = /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(text.trim()) ?? [];
  const action = actionOf(tool);
  if (action === null) return null;
  if (about === undefined || about === '*') return { effect, action, on: null };
  if (typeof action === 'object') return null;
  const on = ((): string | null => {
    switch (action) {
      case 'shell': {
        // `git push:*` is the older way to write `git push *`.
        const command = about.replace(/:\*$/, ' *');
        return /^\w+\s*:\s*\S+$/.test(command) ? null : command;
      }
      case 'read':
        return pathFrom(about, effect, scope);
      case 'edit':
        // Only `Edit(path)` is ever matched against a path.
        return tool === 'Edit' ? pathFrom(about, effect, scope) : null;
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

/** The shared form as Claude Code writes it; an action may be several of its tools. */
export function writeRule({ action, on }: PortableRule, scope: ScopeTarget['kind']): string[] {
  if (on === null || typeof action === 'object') return [...toolsOf(action)];
  const tool = toolsOf(action)[0] ?? '';
  if (action === 'web-fetch') return [`${tool}(domain:${on})`];
  if (action !== 'read' && action !== 'edit') return [`${tool}(${on})`];
  if (on.startsWith('/')) return [`${tool}(/${on})`];
  const anchored = scope === 'project' && !/^(~|\*\*)\//.test(on);
  return [`${tool}(${anchored ? '/' : ''}${on})`];
}
