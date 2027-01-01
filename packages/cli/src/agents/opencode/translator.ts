import { canonicalJson, isJsonObject, strings } from '../../system/json.ts';
import type { CollectedFile, ScopeTarget, SetupItem } from '../adapter.ts';
import type {
  Action,
  NamedPart,
  PortablePart,
  PortableRule,
  PromptText,
  Reading,
  SetupTranslator,
  SkillFile,
  ToolAccess,
  VariableText,
  WritingNote,
} from '../portable.ts';
import { HOME_PREFIX } from '../shared/bundle-paths.ts';
import { jsonFile } from '../shared/file-gathering.ts';
import { readMarkdown, writeMarkdown } from '../shared/frontmatter.ts';
import {
  fallbacksIn,
  hasShellBlock,
  isOn,
  isPlainName,
  leftOutSettings,
  NOT_BY_ITSELF,
  segments,
  startedByUser,
  textFile,
  textOf,
  sharedCopy,
  withSavedOf,
} from '../shared/translation.ts';
import { OPENCODE_ITEMS } from './setup-items.ts';
import { CONFIG_PATHS, configIn, mcpServersIn } from './opencode-config.ts';
import { OPENCODE_PATHS } from './opencode-paths.data.ts';
import {
  BUILT_IN_AGENTS,
  OWN_ACTIONS,
  STAYS,
  STAYS_OTHERWISE,
} from './opencode-translation.data.ts';
import {
  actionName,
  isBeyondPatterns,
  isOfOneFolder,
  onlyStricter,
  readRule,
  rulesOf,
  sharedAction,
  writeRule,
  type OpencodeRule,
} from './permission-rules.ts';
import { isDocument } from './restore-rules.ts';

/*
 * OpenCode's half of a conversion: its things in the shared form, and the shared form as its
 * files. What OpenCode alone has is said, never dropped in silence.
 */

type Scope = ScopeTarget['kind'];
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;
const own = (scope: Scope) => (scope === 'project' ? '.opencode/' : '');
const SHARED_SKILLS = `${OPENCODE_PATHS.sharedSkills}/`;

function whyItStays({ id, group }: SetupItem): string {
  return (
    STAYS.ids[id] ??
    STAYS.prefixes.find(([start]) => id.startsWith(start))?.[1] ??
    STAYS.groups[group] ??
    STAYS_OTHERWISE
  );
}

/**
 * The files in the order OpenCode puts their settings together: those of a project's `.opencode/` after
 * those in its root (its config page), which is not their order in a saved copy.
 */
const inLoadOrder = (files: readonly CollectedFile[]): readonly CollectedFile[] => {
  const isLater = (file: CollectedFile) => file.path.startsWith('.opencode/');
  return [...files.filter((file) => !isLater(file)), ...files.filter(isLater)];
};

/** The settings in a thing's files, each file's part on its own. */
const configsIn = (files: readonly CollectedFile[]) =>
  inLoadOrder(files).flatMap((file) => {
    const config = configIn(file);
    return config === null ? [] : [config];
  });

/** `{env:NAME}` in an MCP server. */
const variables = (value: string): VariableText =>
  segments(value, /\{env:([A-Za-z_]\w*)\}/g, (match) => ({ variable: match[1] ?? '' }));
const withVariables = (value: VariableText): string =>
  value.map((piece) => (typeof piece === 'string' ? piece : `{env:${piece.variable}}`)).join('');
const eachVariable = (value: unknown): Record<string, VariableText> =>
  Object.fromEntries(
    Object.entries(isJsonObject(value) ? value : {}).map(([name, each]) => [
      name,
      variables(String(each)),
    ]),
  );
const eachText = (value: Readonly<Record<string, VariableText>>) =>
  Object.fromEntries(Object.entries(value).map(([name, each]) => [name, withVariables(each)]));

/** `$ARGUMENTS` and `$1`, counted from 1. */
const readPrompt = (body: string): PromptText =>
  segments<string | { argument: 'all' | number }>(body, /\$ARGUMENTS\b|\$([1-9]\d*)/g, (match) => ({
    argument: match[1] === undefined ? 'all' : Number(match[1]),
  }));
const writePrompt = (prompt: PromptText): string =>
  prompt
    .map((piece) =>
      typeof piece === 'string'
        ? piece
        : piece.argument === 'all'
          ? '$ARGUMENTS'
          : `$${String(piece.argument)}`,
    )
    .join('');

/** A prompt with the texts its `{file:}` references load, which the thing's own files hold. */
function withFiles(prompt: string, files: readonly CollectedFile[]): string | null {
  const missing: string[] = [];
  const whole = prompt.replace(/\{file:([^}]+)\}/g, (_reference, path: string) => {
    const end = path.replaceAll('\\', '/').replace(/^(~|\.{1,2})\//, '');
    const file = files.find((each) => each.path === end || each.path.endsWith(`/${end}`));
    if (file === undefined) missing.push(path);
    return file === undefined ? '' : textOf(file).trimEnd();
  });
  return missing.length > 0 ? null : whole;
}

function readInstructions(item: SetupItem, scope: Scope): Reading {
  const parts: PortablePart[] = item.files
    .filter((file) => !CONFIG_PATHS.has(file.path))
    .map((file) => {
      const home = file.path.startsWith(HOME_PREFIX);
      const inside = scope === 'project' && file.path.startsWith(own(scope));
      return {
        kind: 'document',
        from: home ? 'home' : scope === 'global' || inside ? 'setup' : 'project',
        path: home
          ? file.path.slice(HOME_PREFIX.length)
          : inside
            ? file.path.slice(own(scope).length)
            : file.path,
        text: textOf(file),
      };
    });
  const addresses = configsIn(item.files)
    .flatMap((config) => strings(config['instructions']))
    .filter((entry) => /^https?:/i.test(entry));
  return {
    parts,
    lost: addresses.length === 0 ? [] : [`not from the web: ${addresses.join(', ')}`],
  };
}

/**
 * Every skill among `files`: a folder with a `SKILL.md`, or one Markdown file, right in `root`
 * when one is given.
 */
function readSkills(files: readonly CollectedFile[], root: string | null): Reading {
  // OpenCode keeps such a skill out of the model's list, and one without a description too.
  const inOwnWords = (content: Uint8Array): Uint8Array => {
    const { settings } = readMarkdown(content);
    if (settings === null) return content;
    const { metadata, description } = settings;
    const autoinvoke = isJsonObject(metadata) ? metadata['opencode/autoinvoke'] : undefined;
    const isHidden = autoinvoke === undefined ? isOn(settings[NOT_BY_ITSELF]) : !isOn(autoinvoke);
    return (isHidden || text(description) === undefined) && settings[NOT_BY_ITSELF] !== true
      ? startedByUser(content)
      : content;
  };
  const mains = files.filter((file) => file.path.endsWith('/SKILL.md'));
  const folders = mains.map((file) => file.path.slice(0, -'SKILL.md'.length));
  const parts: PortablePart[] = folders.map((folder) => ({
    kind: 'skill',
    name: folder.split('/').at(-2) ?? '',
    files: files
      .filter((file) => file.path.startsWith(folder))
      .map(({ path, content, executable }): SkillFile => ({
        path: path.slice(folder.length),
        content: path === `${folder}SKILL.md` ? inOwnWords(content) : content,
        executable,
      })),
  }));
  for (const file of files) {
    if (folders.some((folder) => file.path.startsWith(folder))) continue;
    if (root !== null && !file.path.startsWith(root)) continue;
    const inside =
      root === null ? (file.path.split('/').at(-1) ?? '') : file.path.slice(root.length);
    const single = /^([^/]+)\.md$/.exec(inside)?.[1];
    if (single === undefined) continue;
    parts.push({
      kind: 'skill',
      name: single,
      files: [{ path: 'SKILL.md', content: inOwnWords(file.content), executable: false }],
    });
  }
  return parts.length === 0 ? { reason: 'it has no SKILL.md' } : { parts, lost: [] };
}

interface Definition {
  readonly name: string;
  readonly settings: Readonly<Record<string, unknown>> | null;
  readonly text: string;
  /** In a file of its own, which counts after the settings of the same name. */
  readonly isFile: boolean;
}

/** The Markdown files and settings that define agents or commands, by name. */
function definitionsIn(
  item: Pick<SetupItem, 'files'>,
  folder: RegExp,
  keys: readonly string[],
  body: string,
): Definition[] {
  return [
    ...item.files
      .filter((file) => folder.test(file.path) && /\.md$/i.test(file.path))
      .map((file) => {
        const read = readMarkdown(file.content);
        return {
          name: file.path.replace(folder, '').replace(/\.md$/i, ''),
          settings: read.settings === null ? null : { ...read.settings },
          text: read.body,
          isFile: true,
        };
      }),
    ...configsIn(item.files).flatMap((config) =>
      keys.flatMap((key) =>
        Object.entries(isJsonObject(config[key]) ? config[key] : {}).flatMap(([name, value]) => {
          if (!isJsonObject(value)) return [];
          const { [body]: prompt, ...settings } = value;
          return [
            { name, settings, text: typeof prompt === 'string' ? prompt : '', isFile: false },
          ];
        }),
      ),
    ),
  ];
}

const commandsIn = (files: readonly CollectedFile[]) =>
  definitionsIn({ files }, /^(\.opencode\/)?commands?\//, ['commands', 'command'], 'template');

function readCommands(item: SetupItem, all: readonly CollectedFile[]): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  for (const { name, settings, text: body, isFile } of commandsIn(item.files)) {
    if (!isFile && commandsIn(all).some((each) => each.isFile && each.name === name)) {
      lost.push('the file of this name takes its place');
      continue;
    }
    const prompt = withFiles(body, item.files);
    if (settings === null || prompt === null || !isPlainName(name)) {
      lost.push(`${name} cannot be read`);
      continue;
    }
    const { description, agent, subagent, subtask, ...others } = settings;
    parts.push({
      kind: 'command',
      name,
      prompt: readPrompt(prompt),
      ...(text(description) !== undefined && { description: String(description) }),
      ...(text(agent) !== undefined &&
        !BUILT_IN_AGENTS.has(String(agent)) && { agent: String(agent) }),
      ...((subagent ?? subtask) === true && { separate: true }),
    });
    lost.push(
      ...(/\$[1-9]/.test(prompt)
        ? ['in OpenCode its last $1, $2, … takes all that is left; there it is one word']
        : []),
      ...leftOutSettings([
        ...Object.keys(others),
        ...(BUILT_IN_AGENTS.has(String(agent)) ? [`agent ${String(agent)}`] : []),
      ]),
    );
  }
  return parts.length === 0 ? { reason: lost[0] ?? 'it cannot be read' } : { parts, lost };
}

/** A subagent's rules as the tools it has; what a list of tools cannot say is `lost`. */
function accessOf(
  rules: readonly OpencodeRule[],
  servers: readonly string[],
  setup: ReadonlySet<string>,
): { readonly access?: ToolAccess; readonly lost: readonly string[] } {
  // The last rule that denies everything starts anew: what stands before it counts no more.
  const start = rules.findLastIndex((rule) => rule.action === '*' && rule.resource === '*');
  const only = rules[start]?.effect === 'deny';
  const wanted = only ? 'allow' : 'deny';
  const actions = new Map<string, Action>();
  const except = new Map<string, Action>();
  const lost: string[] = [];
  for (const rule of only ? rules.slice(start + 1) : rules) {
    const read = readRule(rule, servers);
    const { action } = read ?? {};
    if (read !== null && read.on === null && rule.effect === wanted) {
      actions.set(JSON.stringify(read.action), read.action);
    } else if (
      only &&
      read?.on === null &&
      rule.effect === 'deny' &&
      typeof action === 'object' &&
      action.tool !== null &&
      actions.has(JSON.stringify({ server: action.server, tool: null }))
    ) {
      // One tool less of a server it has.
      except.set(JSON.stringify(action), action);
      // What `permissionsFor` writes beside a list of tools is no loss.
    } else if (
      !setup.has(canonicalJson(rule)) &&
      !(
        only &&
        (rule.action === 'execute' ||
          (rule.action === 'read' &&
            rule.effect === 'ask' &&
            ['*.env', '*.env.*'].includes(rule.resource)))
      )
    ) {
      lost.push(`${rule.effect} ${rule.action} ${rule.resource}`);
    }
  }
  return {
    ...((only || actions.size > 0) && {
      access: only
        ? {
            kind: 'only',
            actions: [...actions.values()],
            ...(except.size > 0 && { except: [...except.values()] }),
          }
        : { kind: 'without', actions: [...actions.values()] },
    }),
    lost: lost.length === 0 ? [] : [`its permissions "${lost.join('", "')}"`],
  };
}

/** Read on their own: the name and the rules. */
const READ_APART: ReadonlySet<string> = new Set(['name', 'permissions', 'permission', 'tools']);
const leftOf = (settings: Readonly<Record<string, unknown>>, keys: ReadonlySet<string>) =>
  Object.fromEntries(Object.entries(settings).filter(([key]) => !keys.has(key)));

/** One setting of version 2 makes the whole agent one of version 2 (its migration page). */
const isVersion2 = (settings: Readonly<Record<string, unknown>>): boolean =>
  ['permissions', 'request', 'system', 'disabled'].some((key) => settings[key] !== undefined);

function agentRulesIn({ settings }: Definition): OpencodeRule[] {
  const { permissions, permission, tools } = settings ?? {};
  return rulesOf(isVersion2(settings ?? {}) ? { permissions } : { tools, permission });
}

const AGENT_KEYS = ['agents', 'agent', 'mode'] as const;
const agentsIn = (files: readonly CollectedFile[]) =>
  definitionsIn({ files }, AGENT_FOLDER, AGENT_KEYS, 'system').map((each) => ({
    ...each,
    name: text(each.settings?.['name']) ?? each.name,
  }));

function readAgents(
  item: SetupItem,
  all: readonly CollectedFile[],
  servers: readonly string[],
  setup: ReadonlySet<string>,
): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  const limits: string[] = [];
  const mine = agentsIn(item.files);
  for (const name of new Set(mine.map((each) => each.name))) {
    // All of one name are one agent: settings in the order they count, then the file.
    const same = agentsIn(all).filter((each) => each.name === name);
    const layers = [...same.filter((each) => !each.isFile), ...same.filter((each) => each.isFile)];
    // It is read with the file when there is one.
    if (layers.at(-1)?.isFile === true && !mine.some((each) => each.name === name && each.isFile)) {
      return { parts: [], lost: [] };
    }
    if (layers.some((each) => each.settings === null)) return { reason: 'it cannot be read' };
    const settings: Record<string, unknown> = Object.assign(
      {},
      ...layers.map((each) => each.settings),
    ) as Record<string, unknown>;
    const isNew = isVersion2(settings);
    const { description, mode, color, disabled, disable, ...rest } = settings;
    const { steps: newSteps, maxSteps, ...more } = leftOf(rest, READ_APART);
    const { prompt: oldPrompt, model, hidden, ...others } = more;
    const steps = newSteps ?? (isNew ? undefined : maxSteps);
    if (BUILT_IN_AGENTS.has(name)) return { reason: "it changes one of OpenCode's own agents" };
    if (disabled === true || (disable === true && !isNew)) return { reason: 'it is turned off' };
    const words = layers.map((each) => each.text).findLast((each) => each !== '');
    const prompt = withFiles(words ?? text(oldPrompt) ?? '', all);
    if (prompt === null || !isPlainName(name)) return { reason: 'it cannot be read' };
    const given_ = layers.flatMap(agentRulesIn);
    const unsaid = given_.filter(
      (rule) =>
        rule.effect === 'deny' &&
        rule.resource === '*' &&
        rule.action !== '*' &&
        !OWN_ACTIONS.has(rule.action) &&
        !setup.has(canonicalJson(rule)) &&
        readRule(rule, servers) === null,
    );
    // No other agent can keep one from tools by such a pattern.
    if (unsaid.length > 0) {
      const names = unsaid.map((rule) => rule.action).join(', ');
      return { reason: `it may not use ${names}, which cannot be said there` };
    }
    const { access, lost: rules } = accessOf(given_, servers, setup);
    limits.push(
      ...given_.filter((rule) => rule.effect !== 'allow').map((rule) => canonicalJson(rule)),
    );
    parts.push({
      kind: 'agent',
      name,
      prompt,
      ...(text(description) !== undefined && { description: String(description) }),
      ...(access !== undefined && { access }),
      ...(typeof steps === 'number' && { maxSteps: steps }),
      ...(typeof color === 'string' && { color }),
    });
    lost.push(
      ...rules,
      // One that says nothing is a main one (its agents page).
      ...(mode === 'subagent' ? [] : ['there it is a subagent, not a main one']),
      ...leftOutSettings([
        ...(model === undefined ? [] : ['model']),
        ...(hidden === undefined ? [] : ['hidden']),
        ...Object.keys(others),
      ]),
    );
  }
  return parts.length === 0 ? { reason: 'it cannot be read' } : { parts, lost, limits };
}

function readServer(item: SetupItem): Reading {
  const name = item.id.slice('mcp/'.length);
  const server = configsIn(item.files)
    .flatMap(mcpServersIn)
    // Of several files the last one counts.
    .findLast((each) => each.name === name)?.server;
  if (!isJsonObject(server)) return { reason: 'its settings cannot be read' };
  if (JSON.stringify(server).includes('{file:')) {
    return { reason: 'it reads a file with {file:…}, which only OpenCode does' };
  }
  const { type, command, environment, url, headers, oauth, disabled, enabled, ...others } = server;
  if (disabled === true || enabled === false) return { reason: 'it is turned off' };
  const notes = [
    // OpenCode passes `${X}` on as it is; Claude Code would fill it in.
    ...(JSON.stringify([command, environment, url, headers] satisfies unknown[]).includes('${')
      ? ['a ${NAME} in it is plain text in OpenCode, but may be filled in there']
      : []),
    ...(oauth === false ? ['left out: oauth = false'] : []),
  ];
  if (type === 'local' && strings(command).length > 0) {
    return {
      parts: [
        {
          kind: 'server',
          name,
          run: {
            kind: 'local',
            command: strings(command).map(variables),
            environment: eachVariable(environment),
          },
        },
      ],
      lost: [...notes, ...leftOutSettings(Object.keys(others))],
    };
  }
  if (type !== 'remote' || typeof url !== 'string') return { reason: 'it cannot be read' };
  const { client_id, callback_port, scope, ...rest } = isJsonObject(oauth) ? oauth : {};
  const signIn = {
    ...(typeof client_id === 'string' && { clientId: client_id }),
    ...(typeof callback_port === 'number' && { callbackPort: callback_port }),
    ...(typeof scope === 'string' && { scopes: scope }),
  };
  return {
    parts: [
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
    ],
    lost: [
      ...notes,
      ...leftOutSettings([
        ...Object.keys(others),
        ...Object.keys(rest).map((key) => `oauth.${key}`),
      ]),
    ],
  };
}

/**
 * The rules of a setup. The last one that matches wins here, which not every agent does, so
 * rules with an exception after them are named and left to the user, never made looser.
 */
function readPermissions(item: SetupItem, servers: readonly string[]): Reading {
  const all = configsIn(item.files).flatMap((config) => rulesOf(config));
  const rules: PortableRule[] = [];
  const lost: string[] = [];
  const covers = (rule: OpencodeRule, action: string) =>
    rule.action === action || rule.action === '*' || action === '*';
  /** Whether a later rule allows some of what this one asks about or denies. */
  const isUndone = (rule: OpencodeRule) =>
    rule.effect !== 'allow' &&
    all
      .slice(all.indexOf(rule) + 1)
      .some((later) => later.effect === 'allow' && covers(later, rule.action));
  const mixed = new Set(all.filter(isUndone).map((rule) => rule.action));
  // `x` beside `x/*` is a folder with all in it, which one rule says elsewhere.
  const ids = new Set(all.map((rule) => canonicalJson(rule)));
  const isInside = (rule: OpencodeRule) =>
    rule.resource.endsWith('/*') &&
    ['read', 'edit'].includes(rule.action) &&
    ids.has(canonicalJson({ ...rule, resource: rule.resource.slice(0, -2) }));
  for (const rule of all.filter((each) => !isInside(each))) {
    // What nothing allows after it holds whatever stands before it.
    const isUnclear =
      rule.effect === 'allow' ? [...mixed].some((action) => covers(rule, action)) : isUndone(rule);
    const whole = isUnclear ? null : readRule(rule, servers);
    // `x` beside `*/x` is how one for any folder of the project is written here.
    // (With `x/*` and `*/x/*` for a folder, unless it ends in `*`: without those a person wrote it.)
    const has = (resource: string) => ids.has(canonicalJson({ ...rule, resource }));
    const inside = rule.resource.slice(2);
    const isOfProject =
      rule.resource.startsWith('*/') &&
      has(inside) &&
      (inside.endsWith('*') || (has(`${inside}/*`) && has(`*/${inside}/*`)));
    const read =
      whole !== null && isOfProject && whole.on?.startsWith('/**/') === true
        ? { ...whole, on: whole.on.slice(1) }
        : whole;
    const everything = read !== null && read.on === null && read.effect === 'allow';
    if (read !== null && !everything) {
      const id = canonicalJson(read);
      if (!rules.some((each) => canonicalJson(each) === id)) rules.push(read);
    } else lost.push(`set "${rule.effect} ${rule.action} ${rule.resource}" yourself there`);
  }
  return {
    parts: rules.length === 0 ? [] : [{ kind: 'permissions', rules }],
    lost,
  };
}

/**
 * Rules put together where the last one that matches wins: what asks goes before the saved ones, so
 * it never undoes one that denies, and what denies goes after them. Of the same rule the last
 * counts.
 */
function inOrder(
  asks: readonly OpencodeRule[],
  saved: readonly OpencodeRule[],
  denials: readonly OpencodeRule[],
): OpencodeRule[] {
  const all = [...asks, ...saved, ...denials].map((rule) => ({ rule, id: canonicalJson(rule) }));
  const last = new Map(all.map(({ id }, index) => [id, index]));
  return all.filter(({ id }, index) => last.get(id) === index).map(({ rule }) => rule);
}

/**
 * What a subagent with these tools may do. Its own rules count after the setup's, and the last
 * one that matches wins, so what the setup denies or asks about (`strict`) comes again at the
 * end: a list of tools never allows more than the setup does.
 */
function permissionsFor(access: ToolAccess, strict: readonly OpencodeRule[]): OpencodeRule[] {
  const all = (effect: OpencodeRule['effect']) => (action: Action) => ({
    action: actionName(action),
    resource: '*',
    effect,
  });
  if (access.kind === 'without') return access.actions.map(all('deny'));
  const has = (action: Action) => access.actions.includes(action);
  const names = access.actions.map(actionName);
  return [
    { action: '*', resource: '*', effect: 'deny' },
    ...access.actions.map(all('allow')),
    // OpenCode asks before it reads a key file, whatever the setup says.
    ...(has('read')
      ? (['*.env', '*.env.*'] as const).map((resource) => ({
          action: 'read',
          resource,
          effect: 'ask' as const,
        }))
      : []),
    // Web pages are fetched from inside Code Mode, which is an action of its own (2.7.0).
    ...(has('web-fetch') ? [{ action: 'execute', resource: '*', effect: 'allow' as const }] : []),
    // One that asks counts only for the tools it has: for another it would undo the first rule.
    ...strict.flatMap((rule) =>
      rule.effect === 'deny'
        ? [rule]
        : names.flatMap((name) => {
            const action = sharedAction(rule.action, name);
            return action === null ? [] : [{ ...rule, action }];
          }),
    ),
    ...(access.except ?? []).map(all('deny')),
  ];
}

function write(
  parts: readonly NamedPart[],
  scope: Scope,
  saved: readonly CollectedFile[],
): ReturnType<SetupTranslator['write']> {
  const files: CollectedFile[] = [];
  const lost: WritingNote[] = [];
  const base = own(scope);
  const configs = inLoadOrder(saved).flatMap((file) => {
    const config = CONFIG_PATHS.has(file.path) ? configIn(file) : null;
    return config === null ? [] : [{ path: file.path, config }];
  });
  /** Settings to write, by file: beside what the saved copy has of the same kind. */
  const written = new Map<string, Record<string, unknown>>();
  const settingsAt = (path: string) => {
    // With its schema line, as the saved one has it: then only what is added differs.
    const schema = configs.find((each) => each.path === path)?.config['$schema'];
    const settings = written.get(path) ?? (schema === undefined ? {} : { $schema: schema });
    written.set(path, settings);
    return settings;
  };
  const mainPath = configs[0]?.path ?? 'opencode.json';
  const fileFor = (holds: (config: Record<string, unknown>) => boolean) =>
    settingsAt(configs.findLast(({ config }) => holds(config))?.path ?? mainPath);
  const entries: string[] = [];
  /** Whether the saved settings define one of this name, which a file would change or replace. */
  const isInSettings = (keys: readonly string[], name: string) =>
    configs.some(({ config }) =>
      keys.some((key) => isJsonObject(config[key]) && Object.hasOwn(config[key], name)),
    );
  const newRules = (effect: PortableRule['effect']) =>
    parts.flatMap(({ part }) =>
      part.kind === 'permissions'
        ? part.rules
            .filter((rule) => rule.effect === effect && !isBeyondPatterns(rule))
            .flatMap(writeRule)
        : [],
    );
  const savedRules = configs.flatMap(({ config }) => rulesOf(config));
  /** The last rule that matches wins: see `inOrder`. */
  const strict = inOrder(newRules('ask'), savedRules, newRules('deny')).filter(
    (rule) => rule.effect !== 'allow',
  );

  for (const { label, part } of parts) {
    const lose = (reason: string) => lost.push({ label, reason });
    const refuse = (reason: string) => lost.push({ label, reason, whole: true });
    switch (part.kind) {
      case 'instructions':
        files.push(textFile('AGENTS.md', part.text));
        break;
      case 'document': {
        const { from } = part;
        const path = from === 'setup' ? base + part.path : part.path;
        if (!isDocument(path)) {
          refuse('OpenCode reads only text files here');
          break;
        }
        files.push(textFile(from === 'home' ? HOME_PREFIX + path : path, part.text));
        entries.push(
          from === 'home' ? `~/${path}` : scope === 'global' ? `~/.config/opencode/${path}` : path,
        );
        break;
      }
      case 'skill':
        if (sharedCopy(saved, SHARED_SKILLS, part) !== 'none') {
          if (sharedCopy(saved, SHARED_SKILLS, part) === 'other') {
            refuse(
              `your saved setup has another skill ${part.name} in ~/${SHARED_SKILLS}, which stays`,
            );
          }
          break;
        }
        for (const file of part.files) {
          files.push({ ...file, path: `${base}skills/${part.name}/${file.path}` });
        }
        break;
      case 'command': {
        if (isInSettings(['commands', 'command'], part.name)) {
          refuse('your saved settings have a command of this name, which stays');
          break;
        }
        if (
          part.prompt.some((piece) => typeof piece === 'string' && /\$(\d|ARGUMENTS)/.test(piece))
        )
          lose('a plain $1 or $ARGUMENTS in its text counts as an argument there');
        if (part.prompt.some((piece) => typeof piece === 'object' && piece.argument !== 'all')) {
          lose('the last of its $1, $2, … takes all that is left there');
        }
        if (hasShellBlock(part.prompt)) {
          lose('its !`commands` run there without asking, whatever your permissions say');
        }
        files.push(
          textFile(
            `${base}commands/${part.name}.md`,
            writeMarkdown(
              {
                description: part.description,
                agent: part.agent,
                subagent: part.separate === true ? true : undefined,
              },
              writePrompt(part.prompt),
            ),
          ),
        );
        break;
      }
      case 'agent':
        if (BUILT_IN_AGENTS.has(part.name)) {
          refuse(`OpenCode has an agent called ${part.name} of its own; give yours another name`);
          break;
        }
        if (
          isInSettings(AGENT_KEYS, part.name) &&
          !saved.some((file) => isAgentFile(file.path) && agentNameOf(file) === part.name)
        ) {
          refuse('your saved settings have an agent of this name, which stays');
          break;
        }
        files.push(
          textFile(
            // The file that has an agent of this name already, so there are not two.
            saved.find((file) => isAgentFile(file.path) && agentNameOf(file) === part.name)?.path ??
              `${base}agents/${part.name}.md`,
            writeMarkdown(
              {
                description: part.description,
                mode: 'subagent',
                color: part.color,
                steps: part.maxSteps,
                permissions:
                  part.access === undefined ? undefined : permissionsFor(part.access, strict),
              },
              part.prompt,
            ),
          ),
        );
        break;
      case 'server': {
        const { run, name } = part;
        const texts =
          run.kind === 'local'
            ? [...run.command, ...Object.values(run.environment)]
            : [run.url, ...Object.values(run.headers)];
        const fallbacks = fallbacksIn(texts);
        if (fallbacks.length > 0) {
          lose(`set ${fallbacks.join(', ')} yourself: OpenCode has no default for a variable`);
        }
        const settings = fileFor((config) =>
          mcpServersIn(config).some((server) => server.name === name),
        );
        const mcp = isJsonObject(settings['mcp']) ? settings['mcp'] : {};
        settings['mcp'] = {
          servers: {
            ...(isJsonObject(mcp['servers']) ? mcp['servers'] : {}),
            [name]:
              run.kind === 'local'
                ? {
                    type: 'local',
                    command: run.command.map(withVariables),
                    ...(Object.keys(run.environment).length > 0 && {
                      environment: eachText(run.environment),
                    }),
                  }
                : {
                    type: 'remote',
                    url: withVariables(run.url),
                    ...(Object.keys(run.headers).length > 0 && { headers: eachText(run.headers) }),
                    ...(run.signIn !== undefined && {
                      oauth: {
                        ...(run.signIn.clientId !== undefined && {
                          client_id: run.signIn.clientId,
                        }),
                        ...(run.signIn.callbackPort !== undefined && {
                          callback_port: run.signIn.callbackPort,
                        }),
                        ...(run.signIn.scopes !== undefined && { scope: run.signIn.scopes }),
                      },
                    }),
                  },
          },
        };
        break;
      }
      case 'hooks':
      case 'worktree-files':
        // Named by `lacks`.
        break;
      case 'permissions': {
        if (part.rules.some((rule) => rule.effect === 'allow')) {
          lose(
            'its "allow" rules are not needed: OpenCode allows what no rule asks about or denies',
          );
        }
        const limits = part.rules.filter((rule) => rule.effect !== 'allow');
        for (const rule of limits.filter(isBeyondPatterns)) {
          lose(`set "${rule.effect} ${actionName(rule.action)} ${rule.on ?? '*'}" yourself there`);
        }
        if (limits.some(isOfOneFolder)) {
          lose(
            'OpenCode checks a file of the open project by its path inside it: a rule for a folder (~/x) does not count while that folder is the open one',
          );
        }
        if (part.rules.some((rule) => rule.effect !== 'allow' && rule.action === 'read')) {
          lose('searching (grep) and commands can still show what is in files it may not read');
        }
        break;
      }
    }
  }

  /** Adds to a list the saved copy may have, in its file, so nothing of it is lost. */
  const addTo = (key: string, added: readonly unknown[]) => {
    const list = configs.flatMap(({ config }) =>
      Array.isArray(config[key]) ? (config[key] as unknown[]) : [],
    );
    const known = new Set(list.map((each) => canonicalJson(each)));
    const isNew = (each: unknown) => {
      const id = canonicalJson(each);
      if (known.has(id)) return false;
      known.add(id);
      return true;
    };
    if (added.length === 0) return;
    // The lists of all files are one thing, so those of the others are written again as they are.
    const holders = configs.filter(({ config }) => Array.isArray(config[key]));
    for (const { path, config } of holders) settingsAt(path)[key] = config[key];
    const settings = settingsAt(holders[0]?.path ?? mainPath);
    const mine = Array.isArray(settings[key]) ? (settings[key] as unknown[]) : [];
    settings[key] = [...mine, ...added.filter(isNew)];
  };
  addTo('instructions', entries);
  const permissionsLabel =
    parts.find(({ part }) => part.kind === 'permissions')?.label ?? 'permissions';
  const [asks, denials] = [newRules('ask'), newRules('deny')];
  if (asks.length + denials.length > 0) {
    // The rules of all files are one list: what asks goes into the first, what denies into the last.
    const holders = configs.filter(
      ({ config }) => config['permissions'] !== undefined || rulesOf(config).length > 0,
    );
    const first = holders[0]?.path ?? mainPath;
    const last = holders.at(-1)?.path ?? first;
    for (const { path, config } of holders) {
      if (Array.isArray(config['permissions'])) {
        settingsAt(path)['permissions'] = config['permissions'];
      }
    }
    for (const path of new Set([first, last])) {
      const config = configs.find((each) => each.path === path)?.config ?? {};
      settingsAt(path)['permissions'] = inOrder(
        path === first ? asks : [],
        rulesOf(config),
        path === last ? denials : [],
      );
    }
  }
  if (
    savedRules.some(
      (rule) =>
        rule.effect === 'allow' &&
        asks.some((ask) => sharedAction(rule.action, ask.action) !== null),
    )
  ) {
    lost.push({
      label: permissionsLabel,
      reason:
        'the saved OpenCode permissions allow some of what it asks about, and stay as they are',
    });
  }
  // Agents with rules of their own count after the setup's, so new ones must be in them as well.
  const isBehind = (agent: Definition): boolean => {
    const mine = agentRulesIn(agent);
    const ids = new Set(mine.map((rule) => canonicalJson(rule)));
    const isWeaker = (each: OpencodeRule, rule: OpencodeRule) =>
      each.effect === 'allow' || (each.effect === 'ask' && rule.effect === 'deny');
    return [...asks, ...denials].some(
      (rule) =>
        !ids.has(canonicalJson(rule)) &&
        mine.some(
          (each) => isWeaker(each, rule) && sharedAction(each.action, rule.action) !== null,
        ),
    );
  };
  const stay = saved.filter((file) => !files.some((each) => each.path === file.path));
  const behind = [
    ...new Set(
      agentsIn(stay)
        .filter(isBehind)
        .map(({ name }) => name),
    ),
  ];
  if (behind.length > 0) {
    lost.push({
      label: permissionsLabel,
      reason: `the saved agents ${behind.join(', ')} have permissions of their own, which count first: convert them too, or add these there`,
    });
  }

  for (const [path, settings] of written) files.push(jsonFile(path, settings));
  return { files: withSavedOf(OPENCODE_ITEMS, ['settings/instructions'], files, saved), lost };
}

const AGENT_FOLDER = /^(\.opencode\/)?(agents?|modes?)\//;
const isAgentFile = (path: string) => AGENT_FOLDER.test(path) && /\.md$/i.test(path);
const agentNameOf = (file: CollectedFile): string =>
  text(readMarkdown(file.content).settings?.['name']) ??
  file.path.replace(AGENT_FOLDER, '').replace(/\.md$/i, '');

/** Whether an agent's file only got more rules that forbid or ask. */
function isStricterAgent(now: CollectedFile, saved: CollectedFile): boolean {
  if (!/\.md$/i.test(now.path)) return false;
  const [mine, before] = [now, saved].map((file) => readMarkdown(file.content));
  if (mine?.settings == null || before?.settings == null || mine.body !== before.body) return false;
  const { permissions: rules, ...settings } = mine.settings;
  const { permissions: old, ...oldSettings } = before.settings;
  return (
    canonicalJson(settings) === canonicalJson(oldSettings) &&
    onlyStricter(rulesOf({ permissions: rules }), rulesOf({ permissions: old }))
  );
}

export const OPENCODE_TRANSLATOR: SetupTranslator = {
  onlyStricter: isStricterAgent,
  lacks: {
    hooks: 'in OpenCode a hook is a plugin, which is a program of its own',
    'worktree-files': 'OpenCode has no list of files for a new worktree',
  },
  note: 'OpenCode runs commands and changes files without asking, unless a permission of yours says otherwise.',
  read(item, scope, all) {
    const { id } = item;
    const servers = configsIn(all).flatMap((config) =>
      mcpServersIn(config).map(({ name }) => name),
    );
    if (id === 'instructions/AGENTS.md') {
      const [file] = item.files;
      return file === undefined
        ? { reason: 'it cannot be read' }
        : { parts: [{ kind: 'instructions', text: textOf(file) }], lost: [] };
    }
    if (id === 'settings/instructions') return readInstructions(item, scope);
    if (['settings/permissions', 'settings/permission', 'settings/tools'].includes(id)) {
      return readPermissions(item, servers);
    }
    if (id === 'settings/skills') return readSkills(item.files, null);
    if (id.startsWith('skills/')) {
      const singular = item.files.some((file) => /^(\.opencode\/)?skill\//.test(file.path));
      return readSkills(item.files, `${own(scope)}${singular ? 'skill' : 'skills'}/`);
    }
    if (id.startsWith('shared-skills/')) {
      return readSkills(
        item.files,
        scope === 'global' ? HOME_PREFIX + SHARED_SKILLS : SHARED_SKILLS,
      );
    }
    if (id.startsWith('commands/')) return readCommands(item, all);
    if (id.startsWith('agents/') || id.startsWith('modes/')) {
      const setup = configsIn(all).flatMap((config) => rulesOf(config));
      return readAgents(item, all, servers, new Set(setup.map((rule) => canonicalJson(rule))));
    }
    if (id.startsWith('mcp/')) return readServer(item);
    return { reason: whyItStays(item) };
  },
  write,
};
