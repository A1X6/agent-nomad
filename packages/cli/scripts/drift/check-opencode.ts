/**
 * Runs the OpenCode drift check and writes the report. From the repository root:
 *
 *   node --experimental-strip-types packages/cli/scripts/drift/check-opencode.ts
 *
 * `run.ts` lists the environment variables it reads, and `GH_TOKEN` is used for GitHub's API when
 * set. Fails (exit 1) when a source cannot be fetched or no longer looks as expected, so a broken
 * check is noticed instead of quietly finding nothing.
 */
import { OPENCODE_PATHS } from '../../src/agents/opencode/opencode-paths.data.ts';
import { agentDriftReport, agentReportMarkdown, namesInDocs } from './agent-drift.ts';
import { opencodeDriftSpec } from './opencode-drift.ts';
import {
  fetchReleases,
  fetchSettings,
  fetchText,
  freshEntries,
  latestVersion,
  publishReport,
} from './run.ts';

/** The pages that say where OpenCode keeps things. */
const DOCS_PAGES = [
  'config',
  'migrate-v1',
  'agents',
  'skills',
  'themes',
  'commands',
  'plugins',
  'tools',
  'instructions',
  'cli/config',
  'cli/theme',
  'cli/plugins',
  'cli/keybinds',
];

const spec = opencodeDriftSpec(OPENCODE_PATHS);
const [pages, config, cli, releases, latest, fresh] = await Promise.all([
  Promise.all(DOCS_PAGES.map((page) => fetchText(`https://opencode.ai/docs/${page}.md`))),
  fetchSettings('https://opencode.ai/config.json'),
  fetchSettings('https://opencode.ai/v2/cli.json'),
  fetchReleases('anomalyco/opencode', spec),
  latestVersion('@opencode/cli'),
  freshEntries(),
]);
const docs = pages.join('\n');
if (namesInDocs(docs, spec.docsNames).length < 8) {
  throw new Error('The OpenCode docs no longer name its files as expected');
}

const report = agentDriftReport(spec, {
  docs,
  settings: { 'opencode.json': config, 'cli.json': cli },
  releases,
  latestVersion: latest,
  freshEntries: fresh,
});
await publishReport(agentReportMarkdown(spec, report), {
  found: report.hasFindings,
  latest,
  freshChecked: fresh !== null,
});
