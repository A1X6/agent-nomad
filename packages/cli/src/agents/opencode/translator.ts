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
  isPlainName,
  leftOutSettings,
  segments,
  textFile,
  textOf,
} from '../shared/translation.ts';
import { CONFIG_PATHS, configIn, mcpServersIn } from './opencode-config.ts';
import { OPENCODE_PATHS } from './opencode-paths.data.ts';
import { BUILT_IN_AGENTS, STAYS, STAYS_OTHERWISE } from './opencode-translation.data.ts';
import { actionName, readRule, rulesIn, writeRule, type OpencodeRule } from './permission-rules.ts';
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

/** The settings in a thing's files, each file's part on its own. */
const configsIn = (files: readonly CollectedFile[]) =>
  files.flatMap((file) => {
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
  const mains = files.filter((file) => file.path.endsWith('/SKILL.md'));
  const folders = mains.map((file) => file.path.slice(0, -'SKILL.md'.length));
  const parts: PortablePart[] = folders.map((folder) => ({
    kind: 'skill',
    name: folder.split('/').at(-2) ?? '',
    files: files
      .filter((file) => file.path.startsWith(folder))
      .map(({ path, content, executable }): SkillFile => ({
        path: path.slice(folder.length),
        content,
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
      files: [{ path: 'SKILL.md', content: file.content, executable: false }],
    });
  }
  return parts.length === 0 ? { reason: 'it has no SKILL.md' } : { parts, lost: [] };
}

/** The Markdown files and settings that define agents or commands, by name. */
function definitionsIn(
  item: SetupItem,
  folder: RegExp,
  keys: readonly string[],
  body: string,
): { name: string; settings: Record<string, unknown> | null; text: string }[] {
  return [
    ...item.files
      .filter((file) => folder.test(file.path) && /\.md$/i.test(file.path))
      .map((file) => {
        const read = readMarkdown(file.content);
        return {
          name: file.path.replace(folder, '').replace(/\.md$/i, ''),
          settings: read.settings === null ? null : { ...read.settings },
          text: read.body,
        };
      }),
    ...configsIn(item.files).flatMap((config) =>
      keys.flatMap((key) =>
        Object.entries(isJsonObject(config[key]) ? config[key] : {}).flatMap(([name, value]) => {
          if (!isJsonObject(value)) return [];
          const { [body]: prompt, ...settings } = value;
          return [{ name, settings, text: typeof prompt === 'string' ? prompt : '' }];
        }),
      ),
    ),
  ];
}

function readCommands(item: SetupItem): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  for (const { name, settings, text: body } of definitionsIn(
    item,
    /^(\.opencode\/)?commands?\//,
    ['commands', 'command'],
    'template',
  )) {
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
  const [first] = rules;
  const only = first?.action === '*' && first.resource === '*' && first.effect === 'deny';
  const wanted = only ? 'allow' : 'deny';
  const actions = new Map<string, Action>();
  const lost: string[] = [];
  for (const rule of only ? rules.slice(1) : rules) {
    const read = readRule(rule, servers);
    if (read !== null && read.on === null && rule.effect === wanted) {
      actions.set(JSON.stringify(read.action), read.action);
      // What `permissionsFor` writes beside a list of tools is no loss.
    } else if (
      !setup.has(canonicalJson(rule)) &&
      !(only && (rule.action === 'execute' || rule.resource.startsWith('*.env')))
    ) {
      lost.push(`${rule.effect} ${rule.action} ${rule.resource}`);
    }
  }
  return {
    ...((only || actions.size > 0) && {
      access: { kind: only ? 'only' : 'without', actions: [...actions.values()] },
    }),
    lost: lost.length === 0 ? [] : [`its permissions "${lost.join('", "')}"`],
  };
}

function readAgents(
  item: SetupItem,
  servers: readonly string[],
  setup: ReadonlySet<string>,
): Reading {
  const parts: PortablePart[] = [];
  const lost: string[] = [];
  for (const definition of definitionsIn(
    item,
    /^(\.opencode\/)?(agents?|modes?)\//,
    ['agents', 'agent', 'mode'],
    'system',
  )) {
    const { settings } = definition;
    if (settings === null) return { reason: 'it cannot be read' };
    const { name: given, description, mode, steps, color, disabled, ...rest } = settings;
    const { permissions, permission, prompt: oldPrompt, model, hidden, ...others } = rest;
    const name = text(given) ?? definition.name;
    if (BUILT_IN_AGENTS.has(name)) return { reason: "it changes one of OpenCode's own agents" };
    if (disabled === true) return { reason: 'it is turned off' };
    const prompt = withFiles(definition.text || (text(oldPrompt) ?? ''), item.files);
    if (prompt === null || !isPlainName(name)) return { reason: 'it cannot be read' };
    const { access, lost: rules } = accessOf(rulesIn(permissions ?? permission), servers, setup);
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
      ...(mode === 'primary' || mode === 'all' ? ['there it is a subagent, not a main one'] : []),
      ...leftOutSettings([
        ...(model === undefined ? [] : ['model']),
        ...(hidden === undefined ? [] : ['hidden']),
        ...Object.keys(others),
      ]),
    );
  }
  return parts.length === 0 ? { reason: 'it cannot be read' } : { parts, lost };
}

function readServer(item: SetupItem): Reading {
  const name = item.id.slice('mcp/'.length);
  const server = configsIn(item.files)
    .flatMap(mcpServersIn)
    .find((each) => each.name === name)?.server;
  if (!isJsonObject(server)) return { reason: 'its settings cannot be read' };
  if (JSON.stringify(server).includes('{file:')) {
    return { reason: 'it reads a file with {file:…}, which only OpenCode does' };
  }
  const { type, command, environment, url, headers, oauth, disabled, enabled, ...others } = server;
  if (disabled === true || enabled === false) return { reason: 'it is turned off' };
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
      lost: leftOutSettings(Object.keys(others)),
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
    lost: leftOutSettings([
      ...Object.keys(others),
      ...Object.keys(rest).map((key) => `oauth.${key}`),
    ]),
  };
}

/**
 * The rules of a setup. The last one that matches wins here, which not every agent does, so
 * rules with an exception after them are named and left to the user, never made looser.
 */
function readPermissions(item: SetupItem, servers: readonly string[]): Reading {
  const all = configsIn(item.files).flatMap((config) =>
    rulesIn(config['permissions'] ?? config['permission']),
  );
  const rules: PortableRule[] = [];
  const lost: string[] = [];
  const covers = (rule: OpencodeRule, action: string) =>
    rule.action === action || rule.action === '*' || action === '*';
  const mixed = new Set(
    all
      .filter(
        (rule, index) =>
          rule.effect !== 'allow' &&
          all
            .slice(index + 1)
            .some((later) => later.effect === 'allow' && covers(later, rule.action)),
      )
      .map((rule) => rule.action),
  );
  for (const rule of all) {
    const read = [...mixed].some((action) => covers(rule, action)) ? null : readRule(rule, servers);
    const everything = read !== null && read.on === null && read.effect === 'allow';
    if (read !== null && !everything) rules.push(read);
    else lost.push(`set "${rule.effect} ${rule.action} ${rule.resource}" yourself there`);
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
  const names = new Set(access.actions.map(actionName));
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
    // One that asks counts only for a tool it has: for another it would undo the first rule.
    ...strict.filter((rule) => rule.effect === 'deny' || names.has(rule.action)),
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
  const configs = saved.flatMap((file) => {
    const config = CONFIG_PATHS.has(file.path) ? configIn(file) : null;
    return config === null ? [] : [{ path: file.path, config }];
  });
  /** Settings to write, by file: beside what the saved copy has of the same kind. */
  const written = new Map<string, Record<string, unknown>>();
  const fileFor = (holds: (config: Record<string, unknown>) => boolean) => {
    const path =
      configs.find(({ config }) => holds(config))?.path ?? configs[0]?.path ?? 'opencode.json';
    const settings = written.get(path) ?? {};
    written.set(path, settings);
    return settings;
  };
  const entries: string[] = [];
  const rulesOf = (effect: PortableRule['effect']) =>
    parts.flatMap(({ part }) =>
      part.kind === 'permissions'
        ? part.rules.filter((rule) => rule.effect === effect).flatMap(writeRule)
        : [],
    );
  const savedRules = configs.flatMap(({ config }) =>
    rulesIn(config['permissions'] ?? config['permission']),
  );
  /** The last rule that matches wins: see `inOrder`. */
  const strict = inOrder(rulesOf('ask'), savedRules, rulesOf('deny')).filter(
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
        for (const file of part.files) {
          files.push({ ...file, path: `${base}skills/${part.name}/${file.path}` });
        }
        break;
      case 'command': {
        if (
          part.prompt.some((piece) => typeof piece === 'string' && /\$(\d|ARGUMENTS)/.test(piece))
        )
          lose('a plain $1 or $ARGUMENTS in its text counts as an argument there');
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
        files.push(
          textFile(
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
        // Named by `lacks`.
        break;
      case 'permissions': {
        if (part.rules.some((rule) => rule.effect === 'allow')) {
          lose(
            'its "allow" rules are not needed: OpenCode allows what no rule asks about or denies',
          );
        }
        break;
      }
    }
  }

  /** Adds to a list the saved copy may have, in its file, so nothing of it is lost. */
  const addTo = (key: string, before: readonly unknown[], after: readonly unknown[]) => {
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
    if (before.length + after.length === 0) return;
    const holder = configs.find(({ config }) => Array.isArray(config[key]))?.config[key];
    const mine = Array.isArray(holder) ? (holder as unknown[]) : [];
    const settings = fileFor((config) => Array.isArray(config[key]));
    settings[key] = [...before.filter(isNew), ...mine, ...after.filter(isNew)];
  };
  addTo('instructions', [], entries);
  addTo('permissions', rulesOf('ask'), rulesOf('deny'));
  const asked = new Set(rulesOf('ask').map(({ action }) => action));
  if (
    savedRules.some(
      (rule) =>
        rule.effect === 'allow' &&
        (asked.has(rule.action) || (rule.action === '*' && asked.size > 0)),
    )
  ) {
    const label = parts.find(({ part }) => part.kind === 'permissions')?.label ?? 'permissions';
    lost.push({
      label,
      reason:
        'the saved OpenCode permissions allow some of what it asks about, and stay as they are',
    });
  }
  for (const [path, settings] of written) files.push(jsonFile(path, settings));
  return { files, lost };
}

export const OPENCODE_TRANSLATOR: SetupTranslator = {
  lacks: { hooks: 'in OpenCode a hook is a plugin, which is a program of its own' },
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
    if (id === 'settings/permissions' || id === 'settings/permission') {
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
    if (id.startsWith('commands/')) return readCommands(item);
    if (id.startsWith('agents/') || id.startsWith('modes/')) {
      const setup = configsIn(all).flatMap((config) =>
        rulesIn(config['permissions'] ?? config['permission']),
      );
      return readAgents(item, servers, new Set(setup.map((rule) => canonicalJson(rule))));
    }
    if (id.startsWith('mcp/')) return readServer(item);
    return { reason: whyItStays(item) };
  },
  write,
};
