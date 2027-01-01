import { isJsonObject, strings } from '../../system/json.ts';
import { isUnclearFrontmatter, readMarkdown } from '../shared/frontmatter.ts';
import { slashes, stable } from '../shared/review.ts';
import type { CollectedFile } from '../adapter.ts';
import { describeServer, hookItems, hookText } from './settings-commands.ts';

/** The folders whose Markdown files Claude Code takes settings from. */
const MARKDOWN_FOLDERS = /^(\.claude\/)?(skills|commands|agents|scheduled-tasks)\//;

export const isSkillText = ({ path }: Pick<CollectedFile, 'path'>): boolean =>
  MARKDOWN_FOLDERS.test(path) && path.toLowerCase().endsWith('.md');

/** Tools that only look, or ask the user: a skill that may use them without asking says nothing. */
const LOOKING_TOOLS: ReadonlySet<string> = new Set([
  'AskUserQuestion',
  'EnterPlanMode',
  'Glob',
  'Grep',
  'ListMcpResourcesTool',
  'LS',
  'LSP',
  'NotebookRead',
  'Read',
  'Skill',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'TodoRead',
  'TodoWrite',
  'ToolSearch',
]);

/** Permission modes in which a subagent acts without asking. */
const ACTING_MODES: ReadonlySet<string> = new Set(['acceptEdits', 'auto', 'bypassPermissions']);

/** A list as frontmatter takes one: by spaces or commas outside `(…)`, or as YAML. */
const toolsIn = (value: unknown): string[] =>
  typeof value === 'string' ? (value.match(/[^\s,(]+(?:\([^)]*\))?/g) ?? []) : strings(value);

/** Each hook of a `hooks` block, as the review shows it. */
export function commandHookLines(hooks: unknown): string[] {
  return hookItems(hooks).flatMap((item) => {
    if (!('hook' in item)) {
      return [item.event === null ? 'hooks (unreadable)' : `hook ${item.event} (unreadable)`];
    }
    const shown = hookText(item.hook);
    return shown === null ? [] : [`hook ${item.event}${shown.how}: ${shown.text}`];
  });
}
function hookLines(hooks: unknown): string[] {
  const lines = commandHookLines(hooks);
  return hooks === undefined || lines.length > 0 ? lines : ['hooks in its frontmatter'];
}

/** What the settings at the top of the file let it run, start or do without a question. */
function inFrontmatter(settings: Readonly<Record<string, unknown>>): string[] {
  const { hooks, mcpServers, permissionMode } = settings;
  const given = toolsIn(settings['allowed-tools']).filter(
    (tool) => !LOOKING_TOOLS.has(tool.replace(/\(.*$/s, '')),
  );
  // A name alone is a server that is set up already; an object holds one of its own.
  const servers = (Array.isArray(mcpServers) ? (mcpServers as unknown[]) : [mcpServers]).flatMap(
    (each) => (isJsonObject(each) ? Object.entries(each) : []),
  );
  return [
    ...hookLines(hooks),
    ...servers.map(
      ([name, server]) =>
        `MCP server ${name}: ${isJsonObject(server) ? describeServer(server) : JSON.stringify(server)}`,
    ),
    ...(given.length === 0 ? [] : [`may use without asking: ${given.join(', ')}`]),
    ...(typeof permissionMode === 'string' && ACTING_MODES.has(permissionMode)
      ? [`acts without asking (permissionMode: ${permissionMode})`]
      : []),
  ];
}

/** Keys that matter in a frontmatter, and forms in which one could be hidden from a reader. */
const MAY_MATTER =
  /^\s*(?:["']?(?:hooks|mcpServers|allowed-tools|permissionMode)["']?\s*:|<<\s*:|\{|\?(?:\s|$)|"[^"\n]*\\[uUx])/m;

/** What is said of a frontmatter that cannot be read; its text is what is compared then. */
const UNCLEAR = 'frontmatter the review cannot read, which may hold hooks';

/**
 * What in a skill, command or subagent file Claude Code runs by itself or without asking (T44),
 * per its skills, subagents and hooks docs: what its frontmatter gives it (`inFrontmatter`), a `` !`command` `` placeholder at the start of a line or after whitespace,
 * a ` ```! ` block (a frontmatter it cannot read is shown too). These run without Claude choosing to (the placeholders before Claude even sees the
 * skill). Commands written as instructions (plain text or code blocks without the `!` forms)
 * never run by themselves and are not reported.
 */
export function runnableInMarkdown(text: string): string[] {
  const { settings } = readMarkdown(text);
  const found = settings === null ? [] : inFrontmatter(settings);
  const end = text.indexOf('\n---', 3);
  if (isUnclearFrontmatter(text) && MAY_MATTER.test(end === -1 ? text : text.slice(0, end))) {
    found.push(UNCLEAR);
  }
  // The open code block and its fence: as in CommonMark, only a fence of the same character,
  // at least as long and with nothing after it, closes it (SEC-02). `outer`: the plain block
  // a command block was opened inside, open again once the command block closes.
  type Open = { readonly kind: 'plain' | 'command'; readonly fence: string; readonly outer?: Open };
  let open: Open | null = null;
  const block: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    // At any indentation: a fence inside a list item is indented with the item, and the
    // review must fail toward showing a block, never toward hiding one.
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    const marks = fence?.[1] ?? '';
    const after = (fence?.[2] ?? '').trim();
    if (open === null && fence) {
      open = { kind: after === '!' ? 'command' : 'plain', fence: marks };
      continue;
    }
    // The docs do not say whether Claude Code skips a ` ```! ` block inside another block, so
    // it opens a command block there too, as placeholders inside a block count (below): an
    // indented fence that CommonMark reads as code must not hide the block after it.
    if (open?.kind === 'plain' && fence && after === '!') {
      open = { kind: 'command', fence: marks, outer: open };
      continue;
    }
    if (
      open !== null &&
      after === '' &&
      marks.startsWith(open.fence[0] ?? '') &&
      marks.length >= open.fence.length
    ) {
      if (open.kind === 'command') found.push(`! block: ${block.join('; ')}`);
      block.length = 0;
      open = open.outer ?? null;
      continue;
    }
    if (open?.kind === 'command') {
      if (line.trim() !== '') block.push(line.trim());
      continue;
    }
    // The docs exempt no part of the file, so a placeholder inside an ordinary code block
    // counts too.
    for (const match of line.matchAll(/(?:^|\s)!`([^`\n]+)`/g)) {
      found.push(`!\`${match[1] ?? ''}\``);
    }
  }
  if (open?.kind === 'command' && block.length > 0) found.push(`! block: ${block.join('; ')}`);
  return found;
}

/** What is compared of such a file: all its hooks and servers say, not only what is shown. */
export function markdownIdentity(text: string, found: readonly string[]): string {
  const { settings } = readMarkdown(text);
  const whole = stable([found, settings?.['hooks'] ?? null, settings?.['mcpServers'] ?? null]);
  return slashes(found.includes(UNCLEAR) ? whole + text : whole);
}

/** A skill's own folder, in its commands. */
export const SKILL_FOLDER = /\$\{?CLAUDE_SKILL_DIR\}?/g;
export const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

/** The hooks in a file's frontmatter as a settings file says them, for the scripts they run; `null`: none. */
export function hooksJsonIn(file: Pick<CollectedFile, 'path' | 'content'>): string | null {
  const { path, content } = file;
  if (!isSkillText(file)) return null;
  const hooks = readMarkdown(content).settings?.['hooks'];
  if (hooks === undefined) return null;
  const root = path.startsWith('.claude/') ? '${CLAUDE_PROJECT_DIR}' : '${CLAUDE_CONFIG_DIR}';
  const folder = `${root}/${folderOf(path)}`.replace(/\/$/, '');
  return JSON.stringify({ hooks }).replace(SKILL_FOLDER, () => folder);
}
