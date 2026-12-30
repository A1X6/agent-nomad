/** What the weekly drift check knows of OpenCode; `agent-drift.ts` does the comparing. */
import type { OpencodePathsData } from '../../src/agents/opencode/opencode-paths.data.ts';
import type { DriftSpec } from './agent-drift.ts';
import { firstSegment } from './report.ts';

export function opencodeDriftSpec(paths: OpencodePathsData): DriftSpec {
  const { global, project } = paths;
  const known = new Set([
    ...global.files,
    ...global.folders,
    ...global.neverSynced.map(firstSegment),
    ...global.knownState,
    ...project.files,
    ...project.folders,
    ...project.knownState,
  ]);
  return {
    name: 'OpenCode',
    folder: 'packages/cli/src/agents/opencode',
    dataFile: 'opencode-paths.data.ts',
    releasesUrl: 'https://github.com/anomalyco/opencode/releases',
    reviewedVersion: paths.reviewedVersion,
    isKnown: (name) => known.has(name),
    docsNames: /(?:~\/\.config\/opencode|(?<![\w.~/-])\.opencode)\/([A-Za-z0-9._-]+)/g,
    reviewedSettings: {
      'opencode.json': paths.reviewedSettings.config,
      'cli.json': paths.reviewedSettings.cli,
    },
    releaseTag: /^v(\d+\.\d+\.\d+)$/,
    relevant:
      /\.opencode\b|\.config\/opencode|opencode\.jsonc?|cli\.json|AGENTS\.md|CLAUDE\.md|\bXDG_|\bconfig(uration)? (file|folder|director|key|option)|\bnew (setting|config|permission|folder|file)\b|\b(skills?|commands?|agents?|plugins?|themes?|modes?) (folder|director|file)/i,
  };
}
