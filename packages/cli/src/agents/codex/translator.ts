import { isMap, parseDocument } from 'yaml';

import { canonicalJson, isJsonObject, settingsObject, strings } from '../../system/json.ts';
import type { CollectedFile, ScopeTarget, SetupItem } from '../adapter.ts';
import type {
  NamedPart,
  PortablePart,
  PortableRule,
  PromptText,
  Reading,
  SetupTranslator,
  SkillFile,
  VariableText,
  WritingNote,
} from '../portable.ts';
import { foldedName, HOME_PREFIX } from '../shared/bundle-paths.ts';
import { jsonFile, settingsFile } from '../shared/file-gathering.ts';
import { readMarkdown, writeMarkdown } from '../shared/frontmatter.ts';
import {
  addHooks,
  commandText,
  ownVariablesIn,
  readHooks,
  scriptFiles,
  type HookFolder,
} from '../shared/hooks.ts';
import {
  fallbacksIn,
  isPlainName,
  leftOutSettings,
  NOT_BY_ITSELF,
  readWorktreeFiles,
  segments,
  sharedCopy,
  startedByUser,
  textFile,
  textOf,
  WORKTREE_FILES,
} from '../shared/translation.ts';
import { configIn, HOOKS_PATHS, hooksOf, mcpServersIn } from './codex-config.ts';
import { CODEX_PATHS } from './codex-paths.data.ts';
import {
  BUILT_IN_AGENTS,
  INSTRUCTION_BYTES,
  STAYS,
  STAYS_OTHERWISE,
} from './codex-translation.data.ts';
import { prefixOf, readRules, ruleText } from './command-rules.ts';

/*
 * Codex's half of a conversion: its things in the shared form, and the shared form as its files.
 * What Codex alone has is said, never dropped in silence.
 */

type Scope = ScopeTarget['kind'];
type Settings = Record<string, unknown>;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;
const own = (scope: Scope) => (scope === 'project' ? '.codex/' : '');
const SHARED_SKILLS = `${CODEX_PATHS.sharedSkills}/`;

function whyItStays({ id, group }: SetupItem): string {
  return (
    STAYS.ids[id] ??
    STAYS.prefixes.find(([start]) => id.startsWith(start))?.[1] ??
    STAYS.groups[group] ??
    STAYS_OTHERWISE
  );
}

const configsIn = (files: readonly CollectedFile[]): Settings[] =>
  files.flatMap((file) => {
    const config = configIn(file);
    return config === null ? [] : [config];
  });

// --- skills, and the commands that are skills here ---

/** Where a skill says that only the user starts it. */
const SKILL_POLICY = 'agents/openai.yaml';
const ONLY_WHEN_ASKED = 'policy:\n  allow_implicit_invocation: false\n';
/** In the metadata of a skill that was a command: its name there. */
const FROM_COMMAND = 'from-command';
/** What stands for all that is typed after a command's name; a skill gets it as a message. */
const TYPED_TEXT = '(the text given with this skill)';

const isOnlyWhenAsked = (yaml: string): boolean => {
  const document = parseDocument(yaml, { prettyErrors: false });
  return document.getIn(['policy', 'allow_implicit_invocation']) === false;
};

/** The policy file with the skill started only by the user; `null`: it cannot be changed. */
function onlyWhenAsked(before: string | undefined): string | null {
  if (before === undefined || before.trim() === '') return ONLY_WHEN_ASKED;
  const document = parseDocument(before, { prettyErrors: false });
  if (document.errors.length > 0 || !isMap(document.contents)) return null;
  document.setIn(['policy', 'allow_implicit_invocation'], false);
  return document.toString({ lineWidth: 0 });
}

function readSkill(item: SetupItem, root: string): Reading {
  const name = item.id.slice(item.id.indexOf('/') + 1);
  const start = `${root}${name}/`;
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
  const { metadata } = settings ?? {};
  const command = isJsonObject(metadata) ? metadata[FROM_COMMAND] : undefined;
  if (typeof command === 'string' && isPlainName(command)) {
    const prompt: PromptText = segments(body, new RegExp(escaped(TYPED_TEXT), 'g'), () => ({
      argument: 'all' as const,
    }));
    const description = text(settings?.['description']);
    return {
      parts: [
        {
          kind: 'command',
          name: command,
          prompt,
          ...(description !== undefined &&
            description !== commandDescription(command) && { description }),
        },
      ],
      lost: [],
    };
  }
  const policy = files.find((file) => file.path === SKILL_POLICY);
  if (policy === undefined || !isOnlyWhenAsked(textOf(policy))) {
    return { parts: [{ kind: 'skill', name, files }], lost: [] };
  }
  // The same in the way most agents write it, in the skill's own file.
  const said = settings?.[NOT_BY_ITSELF] === true;
  const flagged = said ? main.content : startedByUser(main.content);
  return {
    parts: [
      {
        kind: 'skill',
        name,
        files: files
          .filter((file) => file !== policy || textOf(file) !== ONLY_WHEN_ASKED)
          .map((file) => (file === main ? { ...file, content: flagged } : file)),
      },
    ],
    lost: [],
  };
}

const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const commandDescription = (name: string) => `The /${name} command`;

/** An old prompt (`prompts/x.md`): `$1` to `$9`, `$ARGUMENTS`, and `$$` for a dollar sign. */
function readPrompts(item: SetupItem): Reading {
  const [file] = item.files;
  const { settings, body } = readMarkdown(file?.content ?? '');
  const name = item.id.slice('prompts/'.length);
  if (file === undefined || settings === null || !isPlainName(name)) {
    return { reason: 'it cannot be read' };
  }
  const named = [...body.matchAll(/(?<!\$)\$([A-Z][A-Z0-9_]*)\b/g)]
    .map((match) => match[1] ?? '')
    .filter((each) => each !== 'ARGUMENTS');
  if (named.length > 0) {
    return { reason: `it takes arguments by name (${named.join(', ')}), which only Codex did` };
  }
  const { description, ...others } = settings;
  return {
    parts: [
      {
        kind: 'command',
        name,
        prompt: segments<string | { argument: 'all' | number }>(
          body,
          /\$\$|\$ARGUMENTS\b|\$([1-9])(?!\d)/g,
          (match) =>
            match[0] === '$$'
              ? '$'
              : { argument: match[1] === undefined ? 'all' : Number(match[1]) },
        ),
        ...(text(description) !== undefined && { description: String(description) }),
      },
    ],
    lost: leftOutSettings(Object.keys(others)),
  };
}

// --- agents ---

function readAgent(item: SetupItem): Reading {
  const file = item.files.find((each) => /(^|\/)agents\/.+\.toml$/.test(each.path));
  const settings = file === undefined ? null : settingsObject(file.content, file.path);
  if (file === undefined || settings === null) {
    return { reason: 'it is defined in config.toml; only agents with a file of their own convert' };
  }
  const { name: given, description, developer_instructions, features, ...others } = settings;
  const name = text(given) ?? item.id.slice('agents/'.length);
  const prompt = text(developer_instructions);
  if (BUILT_IN_AGENTS.has(name)) return { reason: "it changes one of Codex's own agents" };
  if (prompt === undefined || !isPlainName(name)) return { reason: 'it cannot be read' };
  const { shell_tool: shell, ...switches } = isJsonObject(features) ? features : {};
  return {
    parts: [
      {
        kind: 'agent',
        name,
        prompt: prompt.trim(),
        ...(text(description) !== undefined && { description: String(description) }),
        ...(shell === false && { access: { kind: 'without', actions: ['shell'] } }),
      },
    ],
    lost: leftOutSettings([
      ...Object.keys(others),
      ...Object.keys(switches).map((key) => `features.${key}`),
    ]),
  };
}

/** An agent's file, its instructions as people write them: over several lines. */
function agentFile(path: string, settings: Settings, instructions: string): CollectedFile {
  const whole = { ...settings, developer_instructions: `${instructions.trim()}\n` };
  const { features, ...top } = settings;
  const lines = settingsFile(path, top);
  const block = `${textOf(lines)}developer_instructions = '''\n${instructions.trim()}\n'''\n${
    features === undefined ? '' : `\n${textOf(settingsFile(path, { features }))}`
  }`;
  const read = settingsObject(block, path);
  return read !== null && canonicalJson(read) === canonicalJson(whole)
    ? textFile(path, block)
    : settingsFile(path, whole);
}

// --- MCP servers ---

/** What a server's own settings take from it or ask about, as rules others have too. */
function toolLimits(
  server: string,
  from: { readonly disabled_tools: unknown; readonly tools: unknown; readonly approval: unknown },
): { readonly part: PortablePart[]; readonly unsaid: Settings } {
  const tools = Object.entries(isJsonObject(from.tools) ? from.tools : {});
  const asks = (value: unknown) => isJsonObject(value) && value['approval_mode'] === 'prompt';
  // `writes` asks for tools that are not marked as only reading, which no other agent can tell.
  const asksForAll = from.approval === 'prompt' || from.approval === 'writes';
  const rules: PortableRule[] = [
    ...(asksForAll ? [{ effect: 'ask', action: { server, tool: null }, on: null } as const] : []),
    ...tools
      .filter(([, value]) => asks(value))
      .map(([tool]) => ({ effect: 'ask', action: { server, tool }, on: null }) as const),
    ...strings(from.disabled_tools).map(
      (tool) => ({ effect: 'deny', action: { server, tool }, on: null }) as const,
    ),
  ];
  return {
    part: rules.length === 0 ? [] : [{ kind: 'permissions', rules }],
    unsaid: {
      ...(!asksForAll &&
        from.approval !== undefined && { default_tools_approval_mode: from.approval }),
      ...(tools.some(
        ([, value]) => !asks(value) || Object.keys(isJsonObject(value) ? value : {}).length > 1,
      ) && { tools: from.tools }),
    },
  };
}

const plain = (value: string): VariableText => [value];
const variable = (name: string): VariableText => [{ variable: name }];

function readServer(item: SetupItem): Reading {
  const name = item.id.slice('mcp/'.length);
  const server = configsIn(item.files)
    .flatMap(mcpServersIn)
    .find(([each]) => each === name)?.[1];
  if (!isJsonObject(server)) return { reason: 'its settings cannot be read' };
  const { command, args, env, env_vars, url, http_headers, env_http_headers, ...more } = server;
  const { bearer_token_env_var: token, oauth, scopes, enabled, ...rules } = more;
  const { disabled_tools, tools, default_tools_approval_mode: approval, ...others } = rules;
  const limits = toolLimits(name, { disabled_tools, tools, approval });
  Object.assign(others, limits.unsaid);
  if (enabled === false) return { reason: 'it is turned off' };
  const table = (value: unknown) => Object.entries(isJsonObject(value) ? value : {});
  const passed = (Array.isArray(env_vars) ? (env_vars as unknown[]) : []).flatMap((each) =>
    typeof each === 'string'
      ? [each]
      : isJsonObject(each) && each['source'] !== 'remote'
        ? strings([each['name']])
        : [],
  );
  const remote = (Array.isArray(env_vars) ? (env_vars as unknown[]) : []).flatMap((each) =>
    isJsonObject(each) && each['source'] === 'remote' ? strings([each['name']]) : [],
  );
  const lost = [
    ...leftOutSettings(Object.keys(others)),
    ...(remote.length > 0 ? [`set ${remote.join(', ')} yourself: it is from another machine`] : []),
  ];
  // Codex passes `${X}` on as it is; most agents would fill it in.
  if (JSON.stringify([command, args, env, url, http_headers] satisfies unknown[]).includes('${')) {
    lost.push('a ${NAME} in it is plain text in Codex, but is filled in there');
  }
  if (typeof command === 'string') {
    return {
      parts: [
        ...limits.part,
        {
          kind: 'server',
          name,
          run: {
            kind: 'local',
            command: [command, ...strings(args)].map(plain),
            environment: Object.fromEntries([
              ...table(env).map(([key, value]) => [key, plain(String(value))] as const),
              ...passed.map((key) => [key, variable(key)] as const),
            ]),
          },
        },
      ],
      lost,
    };
  }
  if (typeof url !== 'string') return { reason: 'it cannot be read' };
  const { client_id, callback_port, ...rest } = isJsonObject(oauth) ? oauth : {};
  const signIn = {
    ...(typeof client_id === 'string' && { clientId: client_id }),
    ...(typeof callback_port === 'number' && { callbackPort: callback_port }),
    ...(strings(scopes).length > 0 && { scopes: strings(scopes).join(' ') }),
  };
  return {
    parts: [
      ...limits.part,
      {
        kind: 'server',
        name,
        run: {
          kind: 'remote',
          url: plain(url),
          headers: Object.fromEntries([
            ...table(http_headers).map(([key, value]) => [key, plain(String(value))] as const),
            ...table(env_http_headers).flatMap(([key, value]) =>
              typeof value === 'string' ? [[key, variable(value)] as const] : [],
            ),
            ...(typeof token === 'string'
              ? [['Authorization', ['Bearer ', { variable: token }]] as const]
              : []),
          ]),
          ...(Object.keys(signIn).length > 0 && { signIn }),
        },
      },
    ],
    lost: [...lost, ...leftOutSettings(Object.keys(rest).map((key) => `oauth.${key}`))],
  };
}

const onlyText = (value: VariableText): string | null =>
  value.every((piece) => typeof piece === 'string') ? value.join('') : null;
/** The one variable a value is, with nothing around it. */
const onlyVariable = (value: VariableText): string | null => {
  const [piece, ...more] = value.filter((each) => each !== '');
  return typeof piece === 'object' && more.length === 0 ? piece.variable : null;
};
const namesIn = (value: VariableText) =>
  value.flatMap((piece) => (typeof piece === 'string' ? [] : [piece.variable]));

type ServerPart = Extract<PortablePart, { kind: 'server' }>;

/** What a server may be called (codex-mcp at 0.180.0). */
const SERVER_NAME = /^[a-zA-Z0-9_:@/.-]+$/;
/** Seconds a hook at the end of a session gets at most (its hooks page). */
const LAST_HOOK_SECONDS = 3;

/** A server as Codex takes it, or why it cannot be; `notes`: what the user has to set. */
function serverFor({
  run,
}: ServerPart): { settings: Settings; notes: string[] } | { readonly reason: string } {
  const notes: string[] = [];
  const texts =
    run.kind === 'local'
      ? [...run.command, ...Object.values(run.environment)]
      : [run.url, ...Object.values(run.headers)];
  const fallbacks = fallbacksIn(texts);
  if (fallbacks.length > 0) {
    notes.push(`set ${fallbacks.join(', ')} yourself: Codex has no default for a variable`);
  }
  if (run.kind === 'local') {
    const command = run.command.map(onlyText);
    if (command.includes(null)) {
      const names = run.command.flatMap(namesIn).join(', ');
      return { reason: `Codex cannot fill in ${names} in a command; put it in the environment` };
    }
    const env: Record<string, string> = {};
    const passed: string[] = [];
    for (const [name, value] of Object.entries(run.environment)) {
      const written = onlyText(value);
      if (written !== null) env[name] = written;
      else {
        passed.push(name);
        if (onlyVariable(value) !== name) {
          notes.push(
            `set ${name} yourself: Codex cannot make it from ${namesIn(value).join(', ')}`,
          );
        }
      }
    }
    const [program = '', ...args] = command as string[];
    return {
      settings: {
        command: program,
        ...(args.length > 0 && { args }),
        ...(passed.length > 0 && { env_vars: passed }),
        ...(Object.keys(env).length > 0 && { env }),
      },
      notes,
    };
  }
  const url = onlyText(run.url);
  if (url === null) {
    return { reason: `Codex cannot fill in ${namesIn(run.url).join(', ')} in an address` };
  }
  const settings: Settings = { url };
  const headers: Record<string, string> = {};
  const named: Record<string, string> = {};
  for (const [name, value] of Object.entries(run.headers)) {
    const written = onlyText(value);
    const whole = onlyVariable(value);
    const [start, token, ...more] = value;
    if (written !== null) headers[name] = written;
    else if (whole !== null) named[name] = whole;
    else if (
      /^authorization$/i.test(name) &&
      start === 'Bearer ' &&
      typeof token === 'object' &&
      more.length === 0
    ) {
      settings['bearer_token_env_var'] = token.variable;
    } else {
      notes.push(`its header ${name} is left out: Codex cannot make it from a variable and text`);
    }
  }
  if (Object.keys(headers).length > 0) settings['http_headers'] = headers;
  if (Object.keys(named).length > 0) settings['env_http_headers'] = named;
  const { clientId, callbackPort, scopes } = run.signIn ?? {};
  if (scopes !== undefined) settings['scopes'] = scopes.split(/\s+/).filter((each) => each !== '');
  if (clientId !== undefined || callbackPort !== undefined) {
    settings['oauth'] = {
      ...(clientId !== undefined && { client_id: clientId }),
      ...(callbackPort !== undefined && { callback_port: callbackPort }),
    };
  }
  return { settings, notes };
}

// --- permissions ---

function readRuleFile(item: SetupItem): Reading {
  const read = item.files.map((file) => readRules(textOf(file)));
  const rules = read.flatMap((each) => each.rules);
  const lost = read.flatMap((each) => each.lost);
  return { parts: rules.length === 0 ? [] : [{ kind: 'permissions', rules }], lost };
}

/** Settings that are a limit of their own, said as rules that are never looser. */
function readLimit(item: SetupItem): Reading | null {
  const [config = {}] = configsIn(item.files);
  if (item.id === 'settings/web_search' && config['web_search'] === 'disabled') {
    return {
      parts: [{ kind: 'permissions', rules: [{ effect: 'deny', action: 'web-search', on: null }] }],
      lost: [],
    };
  }
  if (item.id === 'settings/sandbox_mode' && config['sandbox_mode'] === 'read-only') {
    return {
      parts: [
        {
          kind: 'permissions',
          rules: [
            { effect: 'deny', action: 'edit', on: null },
            { effect: 'ask', action: 'shell', on: null },
          ],
        },
      ],
      lost: [
        'only Codex has a sandbox: there, changing files is denied and every command is asked about',
      ],
    };
  }
  return null;
}

// --- hooks ---

/** Codex's folder as a hook's command writes it, and a project's `.codex/`. */
const HOOK_FOLDER: Readonly<Record<Scope, HookFolder>> = {
  global: hookFolder(
    /(?:(?:\{\{HOME\}\}|~|\$\{?HOME\}?|%USERPROFILE%)[\\/]\.codex|\$\{?CODEX_HOME\}?|%CODEX_HOME%)[\\/](?:hooks[\\/])?/g,
  ),
  project: hookFolder(
    /(?:(?<![\w/\\.~}'-])(?:\.[\\/])?\.codex(?=[\\/]hooks[\\/])|(?:"\$\(git rev-parse --show-toplevel\)"|\$\(git rev-parse --show-toplevel\))[\\/]\.codex)[\\/](?:hooks[\\/])?/g,
  ),
};
function hookFolder(pattern: RegExp): HookFolder {
  return {
    pattern,
    name: /\.codex[\\/]/,
    ownVariables: /CODEX_|PLUGIN_ROOT/,
    hyphenIsPattern: true,
  };
}
const PROJECT_HOOKS = '/.codex/hooks/';
const projectHooks = (form: 'plain' | 'quoted') =>
  form === 'quoted'
    ? `"$(git rev-parse --show-toplevel)"${PROJECT_HOOKS}`
    : `$(git rev-parse --show-toplevel)${PROJECT_HOOKS}`;

function readHookItem(item: SetupItem, scope: Scope): Reading {
  const read = item.files.map((file) => readHooks(hooksOf(file), HOOK_FOLDER[scope]));
  const hooks = read.flatMap((each) => each.hooks);
  const lost = [...new Set(read.flatMap((each) => each.lost))];
  if (hooks.length === 0) return { reason: lost.join('; ') || 'there is no hook in it' };
  const folder = `${own(scope)}hooks/`;
  const scripts = item.files.filter((file) => file.path.startsWith(folder));
  return {
    parts: [
      {
        kind: 'hooks',
        hooks,
        scripts: scripts.map((file) => ({ ...file, path: file.path.slice(folder.length) })),
      },
    ],
    lost: [...lost, ...ownVariablesIn(scripts, /CODEX_[A-Z]+|PLUGIN_ROOT/)],
  };
}

// --- instructions ---

const INSTRUCTIONS = ['AGENTS.override.md', 'AGENTS.md'] as const;
/** The file Codex reads: the override, unless it is empty. */
const instructionsIn = (files: readonly CollectedFile[]) =>
  INSTRUCTIONS.map((path) => files.find((file) => file.path === path)).find(
    (file) => file !== undefined && textOf(file).trim() !== '',
  );

function readInstructions(item: SetupItem, all: readonly CollectedFile[]): Reading {
  const [file] = item.files;
  if (file === undefined) return { reason: 'it cannot be read' };
  const used = instructionsIn(all);
  return used === undefined || used.path === file.path
    ? { parts: [{ kind: 'instructions', text: textOf(file) }], lost: [] }
    : { reason: `Codex reads ${used.path} instead of it` };
}

// --- writing ---

function write(
  parts: readonly NamedPart[],
  scope: Scope,
  saved: readonly CollectedFile[],
): ReturnType<SetupTranslator['write']> {
  const files: CollectedFile[] = [];
  const lost: WritingNote[] = [];
  const base = own(scope);
  const configPath = `${base}config.toml`;
  const here = saved.find((file) => file.path === configPath);
  const savedConfig = (here === undefined ? null : configIn(here)) ?? {};
  /** Settings to write; what the saved copy has beside them stays its own. */
  const settings: Settings = {};
  const servers = new Map<string, Settings>();
  /** Those that are saved already with other settings, which may stay. */
  const differing = new Set<string>();
  const documents: { label: string; text: string }[] = [];
  let instructions: { label: string; text: string } | null = null;
  const denied: { label: string; rule: PortableRule }[] = [];

  // Skills and commands are in one place here; where both have a name, the skill counts.
  const skillNames = new Set(
    parts.flatMap(({ part }) => (part.kind === 'skill' ? [foldedName(part.name)] : [])),
  );
  const skill = (name: string, content: readonly SkillFile[]) => {
    for (const file of content) files.push({ ...file, path: `${base}skills/${name}/${file.path}` });
  };

  for (const { label, part } of parts) {
    const lose = (reason: string) => lost.push({ label, reason });
    const refuse = (reason: string) => lost.push({ label, reason, whole: true });
    switch (part.kind) {
      case 'instructions':
        instructions = { label, text: part.text };
        break;
      case 'document':
        documents.push({ label, text: part.text });
        break;
      case 'skill': {
        const main = part.files.find((file) => file.path === 'SKILL.md');
        const read = main === undefined ? null : readMarkdown(main.content);
        if (main === undefined || read?.settings == null) {
          refuse('Codex cannot read its SKILL.md');
          break;
        }
        const shared = sharedCopy(saved, SHARED_SKILLS, part);
        if (shared === 'other') {
          refuse(
            `your saved setup has another skill ${part.name} in ~/${SHARED_SKILLS}, which stays`,
          );
        }
        if (shared !== 'none') break;
        let content = [...part.files];
        const replace = (path: string, body: string) => {
          content = [
            ...content.filter((file) => file.path !== path),
            { path, content: new TextEncoder().encode(body), executable: false },
          ];
        };
        if (text(read.settings['description']) === undefined) {
          // Codex does not load a skill without one; the first line is what others show.
          const [line = ''] = read.body.replace(/^#+\s*/, '').split('\n');
          const description = line.trim().slice(0, 200) || `The ${part.name} skill`;
          replace('SKILL.md', writeMarkdown({ ...read.settings, description }, read.body));
        }
        if (read.settings[NOT_BY_ITSELF] === true) {
          const policy = part.files.find((file) => file.path === SKILL_POLICY);
          const changed = onlyWhenAsked(policy === undefined ? undefined : textOf(policy));
          if (changed === null)
            lose('Codex may start it by itself: its agents/openai.yaml is damaged');
          else if (policy === undefined || !isOnlyWhenAsked(textOf(policy))) {
            replace(SKILL_POLICY, changed);
          }
        }
        skill(part.name, content);
        break;
      }
      case 'command': {
        const numbers = part.prompt.filter(
          (piece) => typeof piece === 'object' && piece.argument !== 'all',
        );
        if (numbers.length > 0) {
          refuse('it takes single arguments ($1), which a Codex skill does not have');
          break;
        }
        const body = part.prompt
          .map((piece) => (typeof piece === 'string' ? piece : TYPED_TEXT))
          .join('');
        if (/!`[^`]+`/.test(body)) lose('its !`commands` are plain text there');
        if (part.agent !== undefined) lose(`it does not run as the agent ${part.agent} there`);
        const name = part.name.replaceAll('/', '-');
        if (skillNames.has(foldedName(name))) {
          refuse(`there is another skill or command called ${name}`);
          break;
        }
        skillNames.add(foldedName(name));
        lose(`it is a skill there: start it with $${name}`);
        skill(name, [
          {
            path: 'SKILL.md',
            content: new TextEncoder().encode(
              writeMarkdown(
                {
                  name,
                  description: part.description ?? commandDescription(part.name),
                  metadata: { [FROM_COMMAND]: part.name },
                },
                body,
              ),
            ),
            executable: false,
          },
          {
            path: SKILL_POLICY,
            content: new TextEncoder().encode(ONLY_WHEN_ASKED),
            executable: false,
          },
        ]);
        break;
      }
      case 'agent': {
        const { access } = part;
        const noShell =
          access?.kind === 'without' &&
          access.actions.length === 1 &&
          access.actions[0] === 'shell';
        if (access !== undefined && access.kind === 'without' && access.actions.length === 0) {
          // Nothing is taken from it.
        } else if (access !== undefined && !noShell) {
          refuse('Codex cannot limit an agent to some tools, so it could do more there');
          break;
        }
        if (BUILT_IN_AGENTS.has(part.name)) {
          refuse(`Codex has an agent called ${part.name} of its own; give yours another name`);
          break;
        }
        const left = [
          ...(part.maxSteps === undefined ? [] : ['its limit of steps']),
          ...(part.color === undefined ? [] : ['its color']),
        ];
        if (left.length > 0) lose(`left out: ${left.join(', ')}`);
        files.push(
          agentFile(
            // The file that has an agent of this name already, so there are not two.
            saved.find(
              (file) =>
                file.path.startsWith(`${base}agents/`) &&
                settingsObject(file.content, file.path)?.['name'] === part.name,
            )?.path ?? `${base}agents/${part.name}.toml`,
            {
              name: part.name,
              description: part.description ?? `The ${part.name} agent`,
              ...(noShell && { features: { shell_tool: false } }),
            },
            part.prompt.trim() === '' ? `You are the ${part.name} agent.` : part.prompt,
          ),
        );
        break;
      }
      case 'server': {
        if (!SERVER_NAME.test(part.name)) {
          refuse('Codex takes only letters, digits and _ - . : / @ in the name of a server');
          break;
        }
        const made = serverFor(part);
        if ('reason' in made) {
          refuse(made.reason);
          break;
        }
        for (const note of made.notes) lose(note);
        // The saved one when it only says more, so that what is denied below is added to it.
        const [, mine] = mcpServersIn(savedConfig).find(([name]) => name === part.name) ?? [];
        const saysAll =
          isJsonObject(mine) &&
          Object.entries(made.settings).every(
            ([key, value]) =>
              mine[key] !== undefined && canonicalJson(mine[key]) === canonicalJson(value),
          );
        if (mine !== undefined && !saysAll) differing.add(part.name);
        servers.set(part.name, saysAll ? { ...mine } : made.settings);
        break;
      }
      case 'worktree-files':
        files.push(textFile(WORKTREE_FILES, part.text));
        break;
      case 'permissions': {
        if (part.rules.some((rule) => rule.effect === 'allow')) {
          lose('its "allow" rules are left out: in Codex they also mean outside the sandbox');
        }
        for (const rule of part.rules) if (rule.effect !== 'allow') denied.push({ label, rule });
        break;
      }
      case 'hooks': {
        if (part.hooks.some(({ event }) => event === 'PreToolUse')) {
          lose(
            'in Codex a hook that answers "ask" lets the command go on: have it answer "deny" instead',
          );
        }
        if (
          part.hooks.some(
            ({ event, timeout = 0 }) => event === 'SessionEnd' && timeout > LAST_HOOK_SECONDS,
          )
        ) {
          lose(`Codex gives a SessionEnd hook at most ${String(LAST_HOOK_SECONDS)} seconds`);
        }
        const inConfig = savedConfig['hooks'] !== undefined;
        const file = saved.find((each) => HOOKS_PATHS.has(each.path));
        const before = inConfig ? savedConfig['hooks'] : file === undefined ? {} : hooksOf(file);
        const table = addHooks(before, part.hooks, HOOK_FOLDER[scope], ({ command }) =>
          scope === 'global'
            ? { command: commandText(command, () => '{{HOME}}/.codex/hooks/') }
            : {
                command: commandText(command, projectHooks),
                // `$(…)` is nothing to the Windows shell Codex uses.
                ...(command.some((piece) => typeof piece === 'object') && {
                  commandWindows: commandText(command, () => PROJECT_HOOKS.slice(1)),
                }),
              },
        );
        if (inConfig) settings['hooks'] = table;
        else {
          const whole = file === undefined ? {} : (settingsObject(file.content) ?? {});
          files.push(jsonFile(`${base}hooks.json`, { ...whole, hooks: table }));
        }
        const scripts = scriptFiles(part, `${base}hooks/`);
        const taken = new Set(scripts.map((each) => each.path));
        files.push(
          ...scripts,
          // The saved ones stay beside them, as the hooks they belong to do.
          ...saved.filter((each) => each.path.startsWith(`${base}hooks/`) && !taken.has(each.path)),
        );
        break;
      }
    }
  }

  // One file: Codex reads neither imports nor rule files.
  if (instructions !== null || documents.length > 0) {
    const used = instructionsIn(saved);
    let whole = (instructions?.text ?? (used === undefined ? '' : textOf(used))).trimEnd();
    for (const document of documents) {
      const added = document.text.trim();
      if (added !== '' && !whole.includes(added)) whole = `${whole}\n\n${added}`.trimStart();
    }
    const label = instructions?.label ?? documents[0]?.label ?? 'instructions';
    if (documents.length > 0) {
      lost.push({ label, reason: 'the other instruction files are written into this one' });
    }
    const limit = savedConfig['project_doc_max_bytes'];
    const most = typeof limit === 'number' ? limit : INSTRUCTION_BYTES;
    const size = new TextEncoder().encode(whole).byteLength;
    if (size > most) {
      lost.push({
        label,
        reason: `it is ${String(Math.ceil(size / 1024))} KB and Codex reads ${String(Math.floor(most / 1024))} KB of it: set project_doc_max_bytes in config.toml`,
      });
    }
    if (used?.path === 'AGENTS.override.md') {
      lost.push({ label, reason: 'your saved AGENTS.override.md is what Codex reads instead' });
    }
    files.push(textFile('AGENTS.md', `${whole}\n`));
  }

  // Rules for commands, in a file of their own beside the user's.
  const rulesPath = `${base}rules/converted.rules`;
  const lines = saved
    .filter((file) => file.path === rulesPath)
    .flatMap((file) => textOf(file).trimEnd().split('\n'));
  const idsIn = (files: readonly CollectedFile[]) =>
    files.flatMap((file) => readRules(textOf(file)).rules).map((rule) => canonicalJson(rule));
  const converted = new Set(idsIn(saved.filter((file) => file.path === rulesPath)));
  /** The ones the user's own rule files have already. */
  const known = new Set(
    idsIn(saved.filter((file) => file.path !== rulesPath && file.path.startsWith(`${base}rules/`))),
  );
  let hasRules = false;
  const serverOf = (name: string): Settings | null => {
    const made = servers.get(name);
    if (made !== undefined) return made;
    // Rules may name it as tools are named, with `_` for what is no letter or digit.
    const isIt = (each: string) => each === name || each.replace(/[^\w-]/g, '_') === name;
    const other = [...servers.keys()].find(isIt);
    if (other !== undefined) return servers.get(other) ?? null;
    const [its, mine] = mcpServersIn(savedConfig).find(([each]) => isIt(each)) ?? [];
    if (its === undefined || !isJsonObject(mine)) return null;
    const copy = { ...mine };
    servers.set(its, copy);
    return copy;
  };
  for (const { label, rule } of denied) {
    const { action, effect, on } = rule;
    // Said once, for reading.
    if (
      action === 'edit' &&
      on !== null &&
      denied.some(
        ({ rule: each }) => each.action === 'read' && each.effect === effect && each.on === on,
      )
    ) {
      continue;
    }
    const lose = () =>
      lost.push({
        label,
        reason: `Codex has no rule like "${effect} ${typeof action === 'object' ? `${action.server} ${action.tool ?? ''}`.trim() : action}${on === null ? '' : ` ${on}`}", so it does not hold there`,
      });
    if (typeof action === 'object') {
      const server = serverOf(action.server);
      if (differing.has(action.server)) {
        lost.push({
          label,
          reason: `"${effect} ${`${action.server} ${action.tool ?? ''}`.trim()}" is in the settings of that server, which differ from the saved ones: it holds only when they are replaced`,
        });
      }
      if (server === null) lose();
      else if (action.tool === null) {
        if (effect === 'deny') server['enabled'] = false;
        else server['default_tools_approval_mode'] = 'prompt';
      } else if (effect === 'deny') {
        server['disabled_tools'] = [
          ...new Set([...strings(server['disabled_tools']), action.tool]),
        ];
      } else {
        const tools = isJsonObject(server['tools']) ? server['tools'] : {};
        const tool = isJsonObject(tools[action.tool]) ? tools[action.tool] : {};
        server['tools'] = {
          ...tools,
          [action.tool]: { ...(tool as Settings), approval_mode: 'prompt' },
        };
      }
      continue;
    }
    if (action === 'web-search' && on === null && effect === 'deny') {
      settings['web_search'] = 'disabled';
      continue;
    }
    const prefix = action === 'shell' && on !== null ? prefixOf(on) : null;
    if (prefix === null) {
      lose();
      continue;
    }
    const id = canonicalJson({ effect, action, on: `${prefix.join(' ')} *` });
    if (known.has(id)) continue;
    hasRules = true;
    if (converted.has(id)) continue;
    converted.add(id);
    lines.push(ruleText(effect, prefix));
  }
  if (hasRules) {
    files.push(textFile(rulesPath, `${lines.join('\n')}\n`));
    const label = denied[0]?.label ?? 'permissions';
    lost.push({
      label,
      reason:
        'Codex follows its rules only for commands it can take apart: not one with >, $(…), a variable or a loop',
    });
  }

  if (servers.size > 0) settings['mcp_servers'] = Object.fromEntries(servers);
  if (Object.keys(settings).length > 0) files.push(settingsFile(configPath, settings));
  return { files, lost };
}

export const CODEX_TRANSLATOR: SetupTranslator = {
  note: 'Codex runs commands in its sandbox without asking, and asks before it leaves it. It uses new hooks only after you approve them with /hooks.',
  read(item, scope, all) {
    const { id } = item;
    if (id.startsWith('instructions/')) return readInstructions(item, all);
    if (id.startsWith('skills/')) return readSkill(item, `${own(scope)}skills/`);
    if (id.startsWith('shared-skills/')) {
      return readSkill(item, scope === 'global' ? HOME_PREFIX + SHARED_SKILLS : SHARED_SKILLS);
    }
    if (id.startsWith('prompts/')) return readPrompts(item);
    if (id.startsWith('agents/')) return readAgent(item);
    if (id.startsWith('mcp/')) return readServer(item);
    if (id.startsWith('rules/')) return readRuleFile(item);
    if (id === 'hooks') return readHookItem(item, scope);
    return readLimit(item) ?? readWorktreeFiles(item) ?? { reason: whyItStays(item) };
  },
  write,
};
