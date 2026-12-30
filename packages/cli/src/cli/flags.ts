import {
  AgentIdSchema,
  ProjectNameSchema,
  UsernameSchema,
  type AgentId,
} from '@agentnomad/contracts';
import { InvalidArgumentError } from '@commander-js/extra-typings';

import { ENV_NAME } from '../env/env-section.ts';
import type { EnvValuesChoice } from './commands.ts';
import { ENV_VALUES_ALL, ENV_VALUES_NONE } from './help-text.ts';

/** `--agent claude-code,codex`: validated agent ids, in order, without repeats. */
export function parseAgentList(value: string): AgentId[] {
  const ids = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (ids.length === 0)
    throw new InvalidArgumentError('Give at least one agent, e.g. claude-code.');
  for (const id of ids) {
    if (!AgentIdSchema.safeParse(id).success) {
      throw new InvalidArgumentError(
        `"${id}" is not a valid agent id (lowercase letters, digits and dashes, e.g. claude-code).`,
      );
    }
  }
  return [...new Set(ids)];
}

/** `--from claude-code`: one agent id. */
export function parseOneAgent(value: string): AgentId {
  const [id, ...more] = parseAgentList(value);
  if (id === undefined || more.length > 0) throw new InvalidArgumentError('Give one agent.');
  return id;
}

/**
 * `--env-values GITHUB_TOKEN,NPM_TOKEN`, `all` or `none` (T115): validated variable names, in
 * order, without repeats.
 */
export function parseEnvValues(value: string): EnvValuesChoice {
  const trimmed = value.trim();
  if (trimmed === ENV_VALUES_ALL || trimmed === ENV_VALUES_NONE) return trimmed;
  const names = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (names.length === 0) {
    throw new InvalidArgumentError(
      `Give variable names, comma-separated, or ${ENV_VALUES_ALL} or ${ENV_VALUES_NONE}.`,
    );
  }
  for (const name of names) {
    if (!ENV_NAME.test(name)) {
      throw new InvalidArgumentError(
        `"${name}" is not a variable name (letters, digits and _, not starting with a digit).`,
      );
    }
  }
  return [...new Set(names)];
}

/** `--only skills/review,mcp/github`: names of things or groups, in order, without repeats. */
export function parseItemNames(value: string): string[] {
  const names = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (names.length === 0) {
    throw new InvalidArgumentError('Give at least one group or name, e.g. skills/review.');
  }
  return [...new Set(names)];
}

/** `--project <name>`: the same rules the bundle format uses for project names. */
export function parseProjectName(value: string): string {
  const parsed = ProjectNameSchema.safeParse(value);
  if (!parsed.success) {
    throw new InvalidArgumentError(parsed.error.issues[0]?.message ?? 'Invalid project name.');
  }
  return parsed.data;
}

/** `--username <name>`: the same rules as the server's usernames. */
export function parseUsername(value: string): string {
  const parsed = UsernameSchema.safeParse(value);
  if (!parsed.success) {
    throw new InvalidArgumentError(parsed.error.issues[0]?.message ?? 'Invalid username.');
  }
  return parsed.data;
}
