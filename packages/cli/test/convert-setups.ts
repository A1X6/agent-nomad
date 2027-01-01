import { settingsFormatOf } from '@agentnomad/core';

import { text } from './fakes.ts';
import {
  createClaudeCodeAdapter,
  createCodexAdapter,
  createOpencodeAdapter,
  isConvertible,
  splitSetup,
  translateSetup,
  type AgentAdapter,
  type CollectedFile,
  type Convertible,
} from '../src/index.ts';

/** Conversions between any two agents, for the tests: the files, and what is said about them. */

const here = { env: {}, homedir: process.cwd(), platform: process.platform };
const convertible = (adapter: AgentAdapter): Convertible => {
  if (!isConvertible(adapter)) throw new Error(`${adapter.id} has no translator`);
  return adapter;
};
export const CLAUDE = convertible(createClaudeCodeAdapter(here));
export const OPENCODE = convertible(createOpencodeAdapter(here));
export const CODEX = convertible(createCodexAdapter(here));

interface Options {
  readonly from?: Convertible;
  readonly to?: Convertible;
  readonly scope?: 'global' | 'project';
  readonly saved?: readonly CollectedFile[];
}

export function convert(files: readonly CollectedFile[], { from, to, scope, saved = [] }: Options) {
  const [source, target] = [from ?? CLAUDE, to ?? CODEX];
  const result = translateSetup({
    from: source,
    to: target,
    scope: scope ?? 'global',
    source: splitSetup(source.items, files),
    wanted: () => true,
    saved,
  });
  const say = (notes: typeof result.partly) => notes.map((note) => `${note.label}: ${note.reason}`);
  return {
    files: result.files,
    partly: say(result.partly).join('\n'),
    stays: say(result.stays).join('\n'),
  };
}
export const toCodex = (files: readonly CollectedFile[], options: Options = {}) =>
  convert(files, options);
export const fromCodex = (files: readonly CollectedFile[], options: Options = {}) =>
  convert(files, { from: CODEX, to: CLAUDE, ...options });
export const json = (files: readonly CollectedFile[], path: string): unknown =>
  JSON.parse(text(files, path));
export const toml = (files: readonly CollectedFile[], path: string) =>
  settingsFormatOf(path).parse(text(files, path));
