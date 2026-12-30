/** What the weekly drift check knows of Codex; `agent-drift.ts` does the comparing. */
import type { CodexPathsData } from '../../src/agents/codex/codex-paths.data.ts';
import type { DriftSpec } from './agent-drift.ts';
import { firstSegment } from './report.ts';

export function codexDriftSpec(paths: CodexPathsData): DriftSpec {
  const { global, project } = paths;
  const known = new Set([
    'config.toml',
    ...global.files,
    ...global.folders,
    ...global.memoryFolders,
    ...global.neverSynced.map(firstSegment),
    ...global.knownState,
    ...project.files,
    ...project.folders,
    ...project.knownState,
  ]);
  // The profiles in the docs' examples (`review.config.toml`), and state by its form.
  const patterns = [
    /^[\w-]+\.config\.toml$/,
    ...global.knownStatePatterns.map((p) => new RegExp(p)),
  ];
  return {
    name: 'Codex',
    folder: 'packages/cli/src/agents/codex',
    dataFile: 'codex-paths.data.ts',
    releasesUrl: 'https://github.com/openai/codex/releases',
    reviewedVersion: paths.reviewedVersion,
    isKnown: (name) => known.has(name) || patterns.some((pattern) => pattern.test(name)),
    docsNames: /(?:~\/\.codex|\$CODEX_HOME|(?<![\w.~/-])\.codex)\/([A-Za-z0-9._-]+)/g,
    reviewedSettings: { 'config.toml': paths.reviewedSettings },
    releaseTag: /^rust-v(\d+\.\d+\.\d+)$/,
    // Lines that start with a number are the full list of changes, said better above it.
    relevant:
      /^[-*] (?!#\d).*(\.codex\b|\.agents\b|CODEX_HOME|config\.toml|hooks\.json|requirements\.toml|AGENTS(\.override)?\.md|\bconfig(uration)? (file|folder|director|key|option)|\bnew (setting|config|permission|folder|file)\b|\b(skills?|prompts?|agents?|plugins?|themes?|pets?|rules?|hooks?|memor(y|ies)|profiles?) (folder|director|file))/i,
  };
}
