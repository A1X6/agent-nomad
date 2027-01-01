import { canonicalJson, isJsonObject, settingsObject, strings } from '../../system/json.ts';
import type { CollectedFile, ScopeTarget, SetupItem } from '../adapter.ts';
import type {
  Action,
  NamedPart,
  PortablePart,
  PortableRule,
  Reading,
  SetupTranslator,
  SkillFile,
  ToolAccess,
  VariableText,
  WritingNote,
} from '../portable.ts';
import { jsonFile } from '../shared/file-gathering.ts';
import {
  addHooks,
  commandText,
  ownVariablesIn,
  readHooks,
  scriptFiles,
  withPowerShell,
  type HookFolder,
} from '../shared/hooks.ts';
import { readMarkdown, writeMarkdown } from '../shared/frontmatter.ts';
import {
  hasShellBlock,
  isOn,
  isPlainName,
  leftOutSettings,
  NOT_BY_ITSELF,
  readWorktreeFiles,
  segments,
  startedByUser,
  textFile,
  textOf,
  withSavedOf,
  WORKTREE_FILES,
} from '../shared/translation.ts';
import { CLAUDE_CODE_ITEMS } from './setup-items.ts';
import {
  BUILT_IN_AGENTS,
  COLORS,
  SHARED_SKILL_SETTINGS,
  STAYS,
  STAYS_OTHERWISE,
} from './claude-code-translation.data.ts';
import {
  ACCOUNT_SKILLS_PREFIX,
  CLAUDE_JSON_BUNDLE_PATH,
  CLAUDE_JSON_MCP_KEY,
  HOME_SCRIPTS_PREFIX,
} from './global-paths.ts';
import {
  actionOf,
  everyToolOf,
  isPartAlone,
  readRule,
  toolsOf,
  writeRule,
} from './permission-rules.ts';
import { readPrompt, writePrompt } from './prompt-arguments.ts';

/*
 * Claude Code's half of a conversion: its things in the shared form, and the shared form as its
 * files. What Claude Code alone has is said, never dropped in silence.
 */

type Scope = ScopeTarget['kind'];
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;
const reading = (part: PortablePart, lost: readonly string[] = []): Reading => ({
  parts: [part],
  lost,
});
/** A comma-separated text or a list, as frontmatter takes both; commas in `(…)` stay. */
const listOf = (value: unknown): string[] =>
  typeof value === 'string'
    ? value
        .split(/,(?![^(]*\))/)
        .map((each) => each.trim())
        .filter((each) => each !== '')
    : strings(value);

/** Where a project's own files are, against the base folder of a global setup. */
const own = (scope: Scope) => (scope === 'project' ? '.claude/' : '');

/** Why a thing stays with Claude Code. */
function whyItStays({ id, group }: SetupItem): string {
  return (
    STAYS.ids[id] ??
    STAYS.prefixes.find(([start]) => id.startsWith(start))?.[1] ??
    STAYS.groups[group] ??
    STAYS_OTHERWISE
  );
}

/** `${NAME}` and `${NAME:-other}` in an MCP server. */
const variables = (value: string): VariableText =>
  segments(value, /\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (match) => ({
    variable: match[1] ?? '',
    ...(match[2] !== undefined && { fallback: match[2] }),
  }));
const withVariables = (value: VariableText): string =>
  value
    .map((piece) =>
      typeof piece === 'string'
        ? piece
        : `\${${piece.variable}${piece.fallback === undefined ? '' : `:-${piece.fallback}`}}`,
    )
    .join('');
const eachVariable = (value: unknown): Record<string, VariableText> =>
  Object.fromEntries(
    Object.entries(isJsonObject(value) ? value : {}).map(([name, each]) => [
      name,
      variables(String(each)),
    ]),
  );
const eachText = (value: Readonly<Record<string, VariableText>>) =>
  Object.fromEntries(Object.entries(value).map(([name, each]) => [name, withVariables(each)]));

/** Whether a memory file does nothing but import others. */
const onlyImports = (body: string) => /^(\s*@\S+\s*)+$/.test(body);

function readInstructions(item: SetupItem, scope: Scope, all: readonly CollectedFile[]): Reading {
  if (item.id === 'instructions/imports') {
    return {
      parts: item.files.map((file) =>
        file.path.startsWith(HOME_SCRIPTS_PREFIX)
          ? {
              kind: 'document',
              from: 'home',
              path: file.path.slice(HOME_SCRIPTS_PREFIX.length),
              text: textOf(file),
            }
          : {
              kind: 'document',
              from: scope === 'project' ? 'project' : 'setup',
              path: file.path,
              text: textOf(file),
            },
      ),
      lost: [],
    };
  }
  const [file] = item.files;
  if (file === undefined) return { reason: whyItStays(item) };
  const body = textOf(file);
  // The project's main file, as other agents read only one: AGENTS.md, else a CLAUDE.md.
  const main = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', '.claude/AGENTS.md'].find((path) =>
    all.some((each) => each.path === path),
  );
  // Claude Code reads `AGENTS.md` only where there is no `CLAUDE.md`, unless that one imports it.
  const ofClaude = all.filter((each) => /(^|\/)CLAUDE(\.local)?\.md$/.test(each.path));
  const isUnread =
    scope === 'project' &&
    /(^|\/)AGENTS\.md$/.test(file.path) &&
    ofClaude.length > 0 &&
    !ofClaude.some((each) => /@\S*AGENTS\.md/.test(textOf(each)));
  const unread = isUnread
    ? ['Claude Code does not read it beside a CLAUDE.md; there it counts']
    : [];
  if (scope === 'global' || file.path === main) {
    return reading({ kind: 'instructions', text: body }, unread);
  }
  return onlyImports(body)
    ? { parts: [], lost: [] }
    : reading({ kind: 'document', from: 'project', path: file.path, text: body }, unread);
}

function readRules(item: SetupItem, scope: Scope): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  for (const file of item.files) {
    const { settings, body } = readMarkdown(file.content);
    if (onlyImports(body)) continue;
    if (settings?.['paths'] !== undefined) {
      lost.push('it is only for some files; there it counts everywhere');
    }
    const path = file.path.slice(own(scope).length);
    parts.push({ kind: 'document', from: 'setup', path, text: `${body}\n` });
  }
  return { parts, lost };
}

/** What in a skill or command only Claude Code acts on, beside its settings. */
const ownPlaceholders = (body: string): string[] =>
  /\$\{CLAUDE_\w+\}/.test(body) ? ['its ${CLAUDE_…} names stay as they are written'] : [];

function readSkill(item: SetupItem, prefix: string): Reading {
  const name = item.id.slice(item.id.indexOf('/') + 1);
  const start = `${prefix}${name}/`;
  const files: SkillFile[] = item.files
    .filter((file) => file.path.startsWith(start))
    .map(({ path, content, executable }) => ({
      path: path.slice(start.length),
      content,
      executable,
    }));
  const main = files.find((file) => file.path === 'SKILL.md');
  if (main === undefined) return { reason: 'it has no SKILL.md' };
  const { settings, body } = readMarkdown(main.content);
  const others = Object.keys(settings ?? {}).filter((key) => !SHARED_SKILL_SETTINGS.has(key));
  // `yes` and `on` count here too, not everywhere.
  const shared = isOn(settings?.[NOT_BY_ITSELF])
    ? files.map((file) =>
        file === main && settings?.[NOT_BY_ITSELF] !== true
          ? { ...file, content: startedByUser(file.content) }
          : file,
      )
    : files;
  return reading({ kind: 'skill', name, files: shared }, [
    ...(others.length === 0 ? [] : [`its settings ${others.join(', ')} do nothing there`]),
    ...(/(^|\s)!`[^`]+`|^\s*```!|\$ARGUMENTS|\$\d/m.test(body)
      ? ['its !`commands` and $arguments are plain text there']
      : []),
    ...ownPlaceholders(body),
  ]);
}

/** Whether the setup has a subagent of its own by this name. */
const hasAgent = (all: readonly CollectedFile[], scope: Scope, name: string): boolean =>
  all.some(
    (file) =>
      file.path.startsWith(`${own(scope)}agents/`) &&
      readMarkdown(file.content).settings?.['name'] === name,
  );

/** What came of a thing's files; when nothing did, why. */
const readingOf = (parts: readonly PortablePart[], lost: readonly string[]): Reading => {
  const said = [...new Set(lost)];
  return parts.length === 0 && said.length > 0
    ? { reason: said.join('; ') }
    : { parts, lost: said };
};

function readCommands(item: SetupItem, scope: Scope, all: readonly CollectedFile[]): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  for (const file of item.files) {
    const name = file.path.slice(`${own(scope)}commands/`.length).replace(/\.md$/i, '');
    const { settings, body } = readMarkdown(file.content);
    if (settings === null || !/\.md$/i.test(file.path)) {
      lost.push(`${name} cannot be read`);
      continue;
    }
    const { description, agent, context, arguments: names, ...others } = settings;
    // A one-line block is the same as the short form, which other agents have too.
    const prompt = body.replace(/^```!\r?\n([^\n`]+)\r?\n```$/gm, '!`$1`');
    const isBuiltIn = BUILT_IN_AGENTS.has(String(agent)) && !hasAgent(all, scope, String(agent));
    parts.push({
      kind: 'command',
      name,
      prompt: readPrompt(prompt, listOf(typeof names === 'string' ? names.split(/\s+/) : names)),
      ...(text(description) !== undefined && { description: String(description) }),
      ...(text(agent) !== undefined &&
        context === 'fork' &&
        !isBuiltIn && { agent: String(agent) }),
      ...(context === 'fork' && { separate: true }),
    });
    lost.push(
      ...leftOutSettings([
        ...Object.keys(others),
        ...(isBuiltIn ? [`agent ${String(agent)}`] : []),
      ]),
      ...(/^\s*```!/m.test(prompt) ? ['its ```! block is plain text there'] : []),
      ...(/(^|\s)@(?:[\w~-]*[./][\w./~-]*[\w/]|[\w~.-]+\/)/.test(prompt)
        ? ['the files it names with @ are plain text there']
        : []),
      ...ownPlaceholders(body),
    );
  }
  return readingOf(parts, lost);
}

/** A subagent's `tools` or `disallowedTools`, and those no other agent has. */
function toolList(value: unknown): {
  actions: Action[];
  unknown: string[];
  names: ReadonlySet<string>;
} {
  const unknown: string[] = [];
  const actions = new Map<string, Action>();
  const names = new Set(listOf(value).map((tool) => tool.replace(/\(.*$/s, '')));
  for (const tool of listOf(value)) {
    const name = tool.replace(/\(.*$/s, '');
    // Notebooks alone are no reason to let it change, or keep it from, every file.
    const action = isPartAlone(name, names) ? null : actionOf(name);
    if (action === null) unknown.push(tool);
    else actions.set(JSON.stringify(action), action);
  }
  return { actions: [...actions.values()], unknown, names };
}

function readAgents(item: SetupItem, scope: Scope): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  for (const file of item.files) {
    const path = file.path.slice(`${own(scope)}agents/`.length).replace(/\.md$/i, '');
    const { settings, body } = readMarkdown(file.content);
    if (settings === null) {
      lost.push(`${path} cannot be read`);
      continue;
    }
    const { name, description, tools, disallowedTools, maxTurns, color, model, ...others } =
      settings;
    if (text(name) === undefined) {
      lost.push(`${path} has no name, so it is no agent`);
      continue;
    }
    const only = tools === undefined ? null : toolList(tools);
    const without = disallowedTools === undefined ? null : toolList(disallowedTools);
    // No other agent can keep one from tools by such a pattern.
    const unsaid = (without?.unknown ?? []).filter((tool) => tool.startsWith('mcp__'));
    if (unsaid.length > 0) {
      lost.push(`${path} may not use ${unsaid.join(', ')}, which cannot be said there`);
      continue;
    }
    const taken = new Set(without?.actions.map((action) => JSON.stringify(action)));
    /** Whether the action is taken away, by itself or with its whole server. */
    const isTaken = (action: Action) =>
      taken.has(JSON.stringify(action)) ||
      (typeof action === 'object' &&
        taken.has(JSON.stringify({ server: action.server, tool: null })));
    const servers = new Set(
      only?.actions.flatMap((action) =>
        typeof action === 'object' && action.tool === null ? [action.server] : [],
      ),
    );
    const except = (without?.actions ?? []).filter(
      (action) => typeof action === 'object' && action.tool !== null && servers.has(action.server),
    );
    const access: ToolAccess | undefined =
      only !== null
        ? {
            kind: 'only',
            actions: only.actions.filter((action) => !isTaken(action)),
            ...(except.length > 0 && { except }),
          }
        : without !== null
          ? { kind: 'without', actions: without.actions }
          : undefined;
    const hex = typeof color === 'string' ? COLORS[color] : undefined;
    const given = text(name);
    parts.push({
      kind: 'agent',
      name: given !== undefined && isPlainName(given) ? given : path,
      prompt: body,
      ...(text(description) !== undefined && { description: String(description) }),
      ...(access !== undefined && { access }),
      ...(typeof maxTurns === 'number' && { maxSteps: maxTurns }),
      ...(hex !== undefined && { color: hex }),
    });
    const unknown = [...(only?.unknown ?? []), ...(without?.unknown ?? [])];
    const isPart = (list: typeof only) =>
      list?.actions.includes('edit') === true &&
      !(list.names.has('Edit') && list.names.has('Write'));
    lost.push(
      ...(unknown.length === 0 ? [] : [`no tools like ${unknown.join(', ')} there`]),
      ...(isPart(only) ? ['who may change files there may also create them'] : []),
      ...(isPart(without) ? ['there it may not change files in any way'] : []),
      ...(typeof color === 'string' && hex === undefined ? [`left out: color ${color}`] : []),
      ...leftOutSettings([
        ...(model === undefined || model === 'inherit' ? [] : ['model']),
        ...Object.keys(others),
      ]),
    );
  }
  return readingOf(parts, lost);
}

function readServer(item: SetupItem, all: readonly CollectedFile[]): Reading {
  const name = item.id.slice('mcp/'.length);
  const isOff = all.some((file) =>
    strings(settingsObject(file.content)?.['disabledMcpjsonServers']).includes(name),
  );
  if (isOff) return { reason: 'it is turned off' };
  const server = item.files
    .map((file) => settingsObject(file.content)?.[CLAUDE_JSON_MCP_KEY])
    .map((servers) => (isJsonObject(servers) ? servers[name] : undefined))
    .find(isJsonObject);
  if (server === undefined) return { reason: 'its settings cannot be read' };
  const { type, command, args, env, url, headers, oauth, ...others } = server;
  const kind = typeof type === 'string' ? type : 'stdio';
  if (kind === 'stdio' && typeof command === 'string') {
    return reading(
      {
        kind: 'server',
        name,
        run: {
          kind: 'local',
          command: [command, ...strings(args)].map(variables),
          environment: eachVariable(env),
        },
      },
      leftOutSettings(Object.keys(others)),
    );
  }
  if (!['http', 'streamable-http'].includes(kind) || typeof url !== 'string') {
    return { reason: `it uses the ${kind} connection, which not every agent has` };
  }
  const { clientId, callbackPort, scopes, ...rest } = isJsonObject(oauth) ? oauth : {};
  const signIn = {
    ...(typeof clientId === 'string' && { clientId }),
    ...(typeof callbackPort === 'number' && { callbackPort }),
    ...(typeof scopes === 'string' && { scopes }),
  };
  return reading(
    {
      kind: 'server',
      name,
      run: {
        kind: 'remote',
        url: variables(url),
        headers: eachVariable(headers),
        ...(Object.keys(signIn).length > 0 && { signIn }),
      },
    },
    leftOutSettings([...Object.keys(others), ...Object.keys(rest).map((key) => `oauth.${key}`)]),
  );
}

/**
 * `~/.claude/` as a hook's command writes it in the global setup, and `.claude/` in a project: each
 * only in its own, as a script of the other one is in another setup.
 */
const HOOK_FOLDER: Readonly<Record<Scope, HookFolder>> = {
  global: hookFolder(
    /(?:\{\{HOME\}\}|~|\$\{?HOME\}?|%USERPROFILE%)[\\/]\.claude[\\/](?:hooks[\\/])?/g,
  ),
  project: hookFolder(
    /(?:(?<![\w/\\.~}'-])(?:\.[\\/])?\.claude[\\/]hooks[\\/]|(?:"\$\{?CLAUDE_PROJECT_DIR\}?"|\$\{?CLAUDE_PROJECT_DIR\}?)[\\/]\.claude[\\/](?:hooks[\\/])?)/g,
  ),
};
function hookFolder(pattern: RegExp): HookFolder {
  return { pattern, name: /\.claude[\\/]/, ownVariables: /CLAUDE_/ };
}

function readHookItem(item: SetupItem, scope: Scope): Reading {
  const settings = item.files.flatMap((file) =>
    /settings(\.local)?\.json$/.test(file.path) ? [settingsObject(file.content) ?? {}] : [],
  );
  const read = settings.map((each) => readHooks(each['hooks'], HOOK_FOLDER[scope]));
  const hooks = read.flatMap((each) => each.hooks);
  const lost = read.flatMap((each) => each.lost);
  if (settings.some((each) => each['statusLine'] ?? each['subagentStatusLine'])) {
    lost.push('the status line is a program written for Claude Code');
  }
  if (hooks.length === 0) return { reason: [...new Set(lost)].join('; ') || whyItStays(item) };
  const base = own(scope);
  // A script only the status line runs has nothing to do there.
  const said = (keys: readonly string[]) =>
    JSON.stringify(settings.map((each) => keys.map((key) => each[key] ?? null)));
  const [byHooks, byStatusLine] = [said(['hooks']), said(['statusLine', 'subagentStatusLine'])];
  const isStatusLineOnly = ({ path }: CollectedFile) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return byStatusLine.includes(name) && !byHooks.includes(name);
  };
  const scripts = item.files.filter(
    (file) => !/settings(\.local)?\.json$/.test(file.path) && !isStatusLineOnly(file),
  );
  const inside = scripts.filter(
    (file) => file.path.startsWith(base) && !file.path.startsWith(HOME_SCRIPTS_PREFIX),
  );
  lost.push(...ownVariablesIn(inside, /CLAUDE_[A-Z]+/));
  if (inside.length < scripts.length) {
    lost.push('scripts elsewhere in your home folder stay where they are; have them on each PC');
  }
  return {
    parts: [
      {
        kind: 'hooks',
        hooks,
        scripts: inside.map((file) => ({
          ...file,
          path: file.path.slice(base.length).replace(/^hooks\//, ''),
        })),
      },
    ],
    lost: [...new Set(lost)],
  };
}

const EFFECTS = ['allow', 'ask', 'deny'] as const;

/** The rule for Bash or for files that one for PowerShell or notebooks repeats. */
const mainRule = (rule: string): string =>
  rule.replace(/^(PowerShell|Monitor)\b/, 'Bash').replace(/^NotebookEdit\b/, 'Edit');

/** All a rule says: a file Claude may not read it may not write either (permissions docs). */
function rulesOf(rule: string, effect: PortableRule['effect'], scope: Scope): PortableRule[] {
  const read = readRule(rule, effect, scope);
  if (read === null) return [];
  return effect === 'deny' && read.action === 'read' ? [read, { ...read, action: 'edit' }] : [read];
}
const meaningsOf = (rule: string, effect: PortableRule['effect'], scope: Scope): string[] =>
  rulesOf(rule, effect, scope).map((each) => canonicalJson(each));

function readPermissions(item: SetupItem, scope: Scope): Reading {
  const permissions = item.files
    .map((file) => settingsObject(file.content)?.['permissions'])
    .find(isJsonObject);
  if (permissions === undefined) return { reason: 'its settings cannot be read' };
  const rules: PortableRule[] = [];
  const lost: string[] = [];
  const known = new Set<string>();
  const add = (rule: PortableRule) => {
    const id = canonicalJson(rule);
    if (!known.has(id)) rules.push(rule);
    known.add(id);
  };
  for (const effect of EFFECTS) {
    const all = strings(permissions[effect]);
    for (const rule of all) {
      if (effect !== 'allow' && /^(Write|MultiEdit)$/.test(rule) && !all.includes('Edit')) {
        lost.push(`"${effect} ${rule}" counts there for every change of a file`);
      }
      // One for PowerShell or notebooks says nothing new beside the same one for Bash or files.
      const main = mainRule(rule);
      if (main !== rule && all.includes(main)) continue;
      const said = rulesOf(rule, effect, scope);
      if (said.length === 0) lost.push(`set "${effect} ${rule}" yourself there`);
      said.forEach(add);
    }
  }
  const others = Object.keys(permissions).filter((key) => !EFFECTS.some((each) => each === key));
  return {
    parts: rules.length === 0 ? [] : [{ kind: 'permissions', rules }],
    lost: [...lost, ...leftOutSettings(others)],
  };
}

/** Rule files by the name of the document, never two for one name. */
function ruleNames() {
  const taken = new Set<string>();
  return (path: string): string => {
    const parts = path.replace(/\.[^./]+$/, '').split('/');
    for (let from = parts.length - 1; ; from -= 1) {
      const name = parts.slice(Math.max(from, 0)).join('-');
      if (from <= 0 || !taken.has(name)) {
        taken.add(name);
        return name;
      }
    }
  };
}

/** The folder of a project's hook scripts, wherever in the project Claude Code runs them. */
const projectHooks = (form: 'plain' | 'quoted') =>
  `${form === 'quoted' ? '"$CLAUDE_PROJECT_DIR"' : '$CLAUDE_PROJECT_DIR'}/.claude/hooks/`;

function write(
  parts: readonly NamedPart[],
  scope: Scope,
  saved: readonly CollectedFile[],
): ReturnType<SetupTranslator['write']> {
  const files: CollectedFile[] = [];
  const lost: WritingNote[] = [];
  const servers: Record<string, unknown> = {};
  const rules: PortableRule[] = [];
  /** The thing that became a project's `AGENTS.md`. */
  let agentsFile: string | null = null;
  const base = own(scope);
  const nameRule = ruleNames();
  const settingsPath = `${base}settings.json`;
  const settings: Record<string, unknown> = {};
  const here = saved.find((file) => file.path === settingsPath);
  const before = (here === undefined ? null : settingsObject(here.content)) ?? {};

  /** What the memory files import, as they write it. */
  const imported = new Set(
    [
      ...saved.filter((file) => /^(\.claude\/)?CLAUDE(\.local)?\.md$/.test(file.path)).map(textOf),
      ...parts.flatMap(({ part }) => (part.kind === 'instructions' ? [part.text] : [])),
    ].flatMap((body) => body.match(/@(?:\\ |[^\s`])+/g) ?? []),
  );

  for (const { label, part } of parts) {
    const lose = (reason: string) => lost.push({ label, reason });
    const refuse = (reason: string) => lost.push({ label, reason, whole: true });
    switch (part.kind) {
      case 'instructions':
        files.push(textFile(scope === 'global' ? 'CLAUDE.md' : 'AGENTS.md', part.text));
        if (scope === 'project') agentsFile = label;
        break;
      case 'document': {
        const { from, path } = part;
        // Where a memory file imports it already, it only has to be there.
        const own = from === 'home' ? [`~/${path}`] : [path, `./${path}`];
        const places = from === 'setup' ? [...own, `~/.claude/${path}`, `.claude/${path}`] : own;
        if (places.some((place) => imported.has(`@${place.replaceAll(' ', '\\ ')}`))) {
          const to = from === 'home' ? HOME_SCRIPTS_PREFIX : from === 'setup' ? base : '';
          files.push(textFile(to + path, part.text));
          break;
        }
        if (from === 'setup' && path.startsWith('rules/') && path.endsWith('.md')) {
          files.push(textFile(base + path, part.text));
        } else if (from === 'setup') {
          files.push(textFile(`${base}rules/${nameRule(path)}.md`, part.text));
        } else if (from === 'project' && /^(\.claude\/)?(CLAUDE|AGENTS)\.md$/.test(path)) {
          files.push(textFile(path, part.text));
        } else {
          // One copy: the rule imports the document from where it is.
          const at = from === 'home' ? `~/${path}` : `../../${path}`;
          files.push(
            // An import ends at a space without a backslash before it.
            textFile(`${base}rules/${nameRule(path)}.md`, `@${at.replaceAll(' ', '\\ ')}\n`),
            textFile(from === 'home' ? HOME_SCRIPTS_PREFIX + path : path, part.text),
          );
        }
        break;
      }
      case 'skill':
        if (saved.some((file) => file.path === `${base}commands/${part.name}.md`)) {
          refuse('your saved setup has a command of this name, which it would hide');
          break;
        }
        for (const file of part.files) {
          files.push({ ...file, path: `${base}skills/${part.name}/${file.path}` });
        }
        break;
      case 'command':
        if (
          parts.some((each) => each.part.kind === 'skill' && each.part.name === part.name) ||
          saved.some((file) => file.path === `${base}skills/${part.name}/SKILL.md`)
        ) {
          refuse('a skill of this name hides it in Claude Code; give one another name');
          break;
        }
        files.push(
          textFile(
            `${base}commands/${part.name}.md`,
            writeMarkdown(
              {
                description: part.description,
                context: part.separate === true ? 'fork' : undefined,
                agent: part.separate === true ? part.agent : undefined,
              },
              writePrompt(part.prompt),
            ),
          ),
        );
        if (hasShellBlock(part.prompt)) {
          lose(
            'Claude Code runs its !`commands` only if you allow them, in permissions or allowed-tools',
          );
        }
        if (part.agent !== undefined && part.separate !== true) {
          lose(`it runs in the open session, not as the agent ${part.agent}`);
        }
        break;
      case 'agent': {
        const tools = part.access?.actions.flatMap(toolsOf).join(', ');
        const color = Object.entries(COLORS).find(([, hex]) => hex === part.color)?.[0];
        if (part.color !== undefined && color === undefined) lose(`left out: color ${part.color}`);
        const withheld =
          part.access?.kind === 'without'
            ? part.access.actions.flatMap(everyToolOf)
            : (part.access?.except ?? []).flatMap(toolsOf);
        if (part.access?.kind === 'only' && tools === '') {
          lost.push({
            label,
            reason: 'it has no tools, which Claude Code does not start',
            whole: true,
          });
          break;
        }
        files.push(
          textFile(
            // The file that has an agent of this name already: Claude Code loads only one.
            saved.find(
              (file) =>
                file.path.startsWith(`${base}agents/`) &&
                readMarkdown(file.content).settings?.['name'] === part.name.replaceAll('/', '-'),
            )?.path ?? `${base}agents/${part.name}.md`,
            writeMarkdown(
              {
                name: part.name.replaceAll('/', '-'),
                description: part.description ?? `The ${part.name} agent`,
                tools: part.access?.kind === 'only' ? tools : undefined,
                disallowedTools: withheld.length > 0 ? withheld.join(', ') : undefined,
                maxTurns: part.maxSteps,
                color,
              },
              part.prompt,
            ),
          ),
        );
        break;
      }
      case 'server': {
        const { run } = part;
        if (run.kind === 'local') {
          const [command = '', ...args] = run.command.map(withVariables);
          servers[part.name] = {
            type: 'stdio',
            command,
            ...(args.length > 0 && { args }),
            ...(Object.keys(run.environment).length > 0 && { env: eachText(run.environment) }),
          };
        } else {
          servers[part.name] = {
            type: 'http',
            url: withVariables(run.url),
            ...(Object.keys(run.headers).length > 0 && { headers: eachText(run.headers) }),
            ...(run.signIn !== undefined && { oauth: run.signIn }),
          };
        }
        break;
      }
      case 'worktree-files':
        files.push(textFile(WORKTREE_FILES, part.text));
        break;
      case 'permissions':
        for (const rule of part.rules) {
          // There is no way to write "starts with `x:`" here, and a wider one would allow more.
          if (rule.effect === 'allow' && rule.action === 'shell' && rule.on?.endsWith(':*')) {
            lose(`set "allow shell ${rule.on}" yourself there`);
          } else rules.push(rule);
        }
        break;
      case 'hooks': {
        const folder = scope === 'global' ? () => '{{HOME}}/.claude/hooks/' : projectHooks;
        settings['hooks'] = addHooks(
          settings['hooks'] ?? before['hooks'],
          part.hooks.map((hook) => ({ ...hook, matcher: withPowerShell(hook.matcher) })),
          HOOK_FOLDER[scope],
          (hook) => ({ command: commandText(hook.command, folder) }),
        );
        // The same thing as the hooks, so it is written along.
        for (const key of ['statusLine', 'subagentStatusLine']) {
          if (before[key] !== undefined) settings[key] = before[key];
        }
        files.push(...scriptFiles(part, `${base}hooks/`));
        break;
      }
    }
  }

  const claudeFile = [...files, ...saved].find((file) =>
    /^(\.claude\/)?CLAUDE(\.local)?\.md$/.test(file.path),
  );
  if (
    agentsFile !== null &&
    claudeFile !== undefined &&
    ![...files, ...saved].some(
      (file) =>
        /(^|\/)CLAUDE(\.local)?\.md$/.test(file.path) && /@\S*AGENTS\.md/.test(textOf(file)),
    )
  ) {
    lost.push({
      label: agentsFile,
      reason: `${claudeFile.path} is what Claude Code reads instead; import it there: @AGENTS.md`,
    });
  }

  if (Object.keys(servers).length > 0) {
    files.push(
      jsonFile(scope === 'global' ? CLAUDE_JSON_BUNDLE_PATH : '.mcp.json', {
        [CLAUDE_JSON_MCP_KEY]: servers,
      }),
    );
  }
  if (rules.length > 0) {
    const mine = before['permissions'];
    const permissions: Record<string, unknown> = { ...(isJsonObject(mine) ? mine : {}) };
    const env = isJsonObject(before['env']) ? before['env'] : {};
    const powershell =
      env['CLAUDE_CODE_USE_POWERSHELL_TOOL'] === '1' ||
      EFFECTS.some((effect) =>
        strings(permissions[effect]).some((rule) => rule.startsWith('PowerShell(')),
      ) ||
      !(
        rules.some(({ action, effect }) => action === 'shell' && effect === 'deny') ||
        strings(permissions['deny']).some((rule) => /^Bash\b/.test(rule))
      );
    for (const effect of EFFECTS) {
      const mine = strings(permissions[effect]);
      // What the saved ones say already, in other words (`Read(.env)`, `Read(**/.env)`) or along.
      const known = new Set(mine.flatMap((rule) => meaningsOf(rule, effect, scope)));
      const added = rules
        .filter((rule) => rule.effect === effect)
        .flatMap((rule) => writeRule(rule, scope, powershell))
        .filter(
          (rule) =>
            !meaningsOf(rule, effect, scope).every((meaning) => known.has(meaning)) ||
            (readRule(rule, effect, scope) === null && !mine.includes(mainRule(rule))),
        );
      const list = [...new Set([...mine, ...added])];
      if (list.length > 0) permissions[effect] = list;
    }
    settings['permissions'] = permissions;
  }
  if (Object.keys(settings).length > 0) files.push(jsonFile(settingsPath, settings));
  return {
    files: withSavedOf(CLAUDE_CODE_ITEMS, ['hooks', 'instructions/imports'], files, saved),
    lost,
  };
}

export const CLAUDE_CODE_TRANSLATOR: SetupTranslator = {
  note: 'Claude Code reads the files of a project without asking, .env files too, unless a permission of yours says otherwise.',
  read(item, scope, all) {
    const { id, group } = item;
    if (id === 'hooks') return readHookItem(item, scope);
    if (STAYS.ids[id] !== undefined) return { reason: whyItStays(item) };
    if (id.startsWith('instructions/')) return readInstructions(item, scope, all);
    if (id.startsWith('rules/')) return readRules(item, scope);
    if (group === 'skills') {
      if (id.startsWith('skills/')) return readSkill(item, `${own(scope)}skills/`);
      if (id.startsWith('account-skills/')) return readSkill(item, ACCOUNT_SKILLS_PREFIX);
      if (id.startsWith('commands/')) return readCommands(item, scope, all);
      if (id.startsWith('agents/')) return readAgents(item, scope);
    }
    if (id.startsWith('mcp/')) return readServer(item, all);
    if (id === 'settings/permissions') return readPermissions(item, scope);
    return readWorktreeFiles(item) ?? { reason: whyItStays(item) };
  },
  write,
};
