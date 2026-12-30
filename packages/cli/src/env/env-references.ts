import type { AgentAdapter, EnvReferenceFiles } from '../agents/adapter.ts';
import { isJsonObject, settingsObject } from '../system/json.ts';

/** A file of a collected setup (only path and bytes are needed here). */
export interface ScannedFile {
  readonly path: string;
  readonly content: Uint8Array;
}

/**
 * `${NAME}` or `${NAME:-default}`: the reference form unless an agent's `EnvReferenceFiles` has
 * its own pattern.
 */
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

interface EnvUsage {
  readonly name: string;
  /** Where it is used, e.g. `MCP server github (.mcp.json)`; sorted, no repeats. */
  readonly usedBy: readonly string[];
}

export interface EnvScan {
  readonly variables: readonly EnvUsage[];
  /** Set by an `env` block in the agent's settings, so it has them without the shell. */
  readonly setBySettings: ReadonlySet<string>;
}

/** The servers of a Claude Code file and everything else in it. */
const mcpServersOf: NonNullable<EnvReferenceFiles['servers']> = (json) => ({
  servers: isJsonObject(json['mcpServers']) ? json['mcpServers'] : {},
  rest: Object.fromEntries(Object.entries(json).filter(([key]) => key !== 'mcpServers')),
});

/** Every `${VAR}` in a JSON value, in any string at any depth, but the agent's own. */
function referencesIn(
  value: unknown,
  { ownVariables, pattern = REFERENCE }: Pick<EnvReferenceFiles, 'ownVariables' | 'pattern'>,
): string[] {
  // Values come from JSON.parse, so they are never undefined and always stringify.
  const text = JSON.stringify(value);
  return [...text.matchAll(pattern)]
    .map((match) => match[1] ?? '')
    .filter((name) => name !== '' && !ownVariables.has(name));
}

/** Each variable with the places that use it, both sorted. */
const sortedUsage = (usage: ReadonlyMap<string, ReadonlySet<string>>): EnvScan['variables'] =>
  [...usage.entries()]
    .map(([name, where]) => ({ name, usedBy: [...where].sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));

/**
 * Finds the environment variables a setup depends on (T30): `${VAR}` in the MCP servers and
 * settings files the agent names (ARCH-01), with where each one is used. Never reads or
 * returns any value.
 */
export function scanEnvReferences(
  files: readonly ScannedFile[],
  references: EnvReferenceFiles | undefined,
  scopeLabel?: string,
): EnvScan {
  const usage = new Map<string, Set<string>>();
  const setBySettings = new Set<string>();
  if (references === undefined) return { variables: [], setBySettings };
  const { mcp, settings, servers: serversOf = mcpServersOf } = references;
  const use = (name: string, where: string) => {
    const label = scopeLabel ? `${where}, ${scopeLabel}` : where;
    usage.set(name, (usage.get(name) ?? new Set()).add(label));
  };

  for (const file of files) {
    if (!mcp.has(file.path) && !settings.has(file.path)) continue;
    const json = settingsObject(file.content, file.path);
    if (json === null) continue;
    const label = references.label?.(file.path) ?? file.path;

    const { servers, rest } = serversOf(json);
    for (const [server, config] of Object.entries(servers)) {
      for (const name of referencesIn(config, references)) {
        use(name, `MCP server ${server} (${label})`);
      }
    }
    if (settings.has(file.path) && isJsonObject(json['env'])) {
      for (const name of Object.keys(json['env'])) setBySettings.add(name);
    }
    for (const name of referencesIn(rest, references)) use(name, label);
  }

  return { variables: sortedUsage(usage), setBySettings };
}

/** Joins scans of several setups (e.g. global and project) into one list. */
export function mergeEnvScans(scans: readonly EnvScan[]): EnvScan {
  const usage = new Map<string, Set<string>>();
  const setBySettings = new Set<string>();
  for (const scan of scans) {
    for (const variable of scan.variables) {
      const where = usage.get(variable.name) ?? new Set<string>();
      for (const place of variable.usedBy) where.add(place);
      usage.set(variable.name, where);
    }
    for (const name of scan.setBySettings) setBySettings.add(name);
  }
  return { variables: sortedUsage(usage), setBySettings };
}

/** This PC's variables as the agent sees them: with those of its own file, where unset here. */
export async function agentEnv(
  { envReferences }: Pick<AgentAdapter, 'envReferences'>,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Readonly<Record<string, string | undefined>>> {
  const own = (await envReferences?.values?.()) ?? {};
  const unset = Object.entries(own).filter(([name]) => (env[name] ?? '') === '');
  return { ...env, ...Object.fromEntries(unset) };
}
