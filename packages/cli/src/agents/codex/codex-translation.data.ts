/**
 * How Codex's things map to the shared form of a setup (`agents/portable.ts`), as plain data:
 * change this file when Codex renames or adds one. From its config, rules, subagents, skills and
 * hooks docs (0.180.0).
 */

/** Agents Codex brings; a file with one of these names replaces it. */
export const BUILT_IN_AGENTS: ReadonlySet<string> = new Set(['default', 'worker', 'explorer']);

/** How much of the instructions Codex reads, unless `project_doc_max_bytes` says more. */
export const INSTRUCTION_BYTES = 32 * 1024;

const OWN_FORMAT = 'every agent has its own format for these';
const MODELS = 'agents name models differently; choose one in the other agent';
const SANDBOX =
  'only Codex has a sandbox; in the other agent, permissions alone say what commands may do';

/** Why a thing stays with Codex, by its id, then by the start of its id, then its group. */
export const STAYS: {
  readonly ids: Readonly<Record<string, string>>;
  readonly prefixes: readonly (readonly [string, string])[];
  readonly groups: Readonly<Record<string, string>>;
} = {
  ids: {
    'settings/model': MODELS,
    'settings/model_reasoning_effort': MODELS,
    'settings/review_model': MODELS,
    'settings/model_provider': 'providers and their keys are set up in each agent',
    'settings/model_providers': 'providers and their keys are set up in each agent',
    'settings/approval_policy': 'set there yourself what it should ask about',
    'settings/sandbox_mode': SANDBOX,
    'settings/sandbox_workspace_write': SANDBOX,
    'settings/default_permissions': SANDBOX,
    'settings/permissions': SANDBOX,
    'settings/notify': 'it is a program written for Codex',
    'terminal/keymap': OWN_FORMAT,
  },
  prefixes: [
    ['profiles/', 'only Codex has profiles'],
    ['environments/', 'they belong to the ChatGPT desktop app'],
    ['memory/', 'memory is what Codex learned, in its own form'],
    ['files/', 'it belongs to a setting only Codex has'],
  ],
  groups: {
    plugins: 'plugins are written for one agent',
    look: OWN_FORMAT,
    chats: 'chats cannot be moved between agents',
  },
};

/** For everything else. */
export const STAYS_OTHERWISE = 'only Codex has this setting';
