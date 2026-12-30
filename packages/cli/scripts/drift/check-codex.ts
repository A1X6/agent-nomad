/**
 * Runs the Codex drift check and writes the report. From the repository root:
 *
 *   node --experimental-strip-types packages/cli/scripts/drift/check-codex.ts
 *
 * `run.ts` lists the environment variables it reads, and `GH_TOKEN` is used for GitHub's API when
 * set. Fails (exit 1) when a source cannot be fetched or no longer looks as expected, so a broken
 * check is noticed instead of quietly finding nothing.
 */
import { CODEX_PATHS } from '../../src/agents/codex/codex-paths.data.ts';
import { agentDriftReport, agentReportMarkdown, namesInDocs } from './agent-drift.ts';
import { codexDriftSpec } from './codex-drift.ts';
import {
  fetchReleases,
  fetchSettings,
  fetchText,
  freshEntries,
  latestVersion,
  publishReport,
} from './run.ts';

/** The pages that say where Codex keeps things. */
const DOCS_PAGES = [
  'agent-configuration/agents-md',
  'agent-configuration/rules',
  'agent-configuration/subagents',
  'build-skills',
  'cli-customization',
  'config-file/config-advanced',
  'config-file/config-basic',
  'config-file/environment-variables',
  'customization/memories',
  'hooks',
  'permissions',
  'plugins',
];

const spec = codexDriftSpec(CODEX_PATHS);
const latest = await latestVersion('@openai/codex');
const schema = `https://raw.githubusercontent.com/openai/codex/rust-v${latest}/codex-rs/core/config.schema.json`;
const [pages, settings, releases, fresh] = await Promise.all([
  Promise.all(DOCS_PAGES.map((page) => fetchText(`https://learn.chatgpt.com/docs/${page}.md`))),
  fetchSettings(schema),
  fetchReleases('openai/codex', spec),
  freshEntries(),
]);
const docs = pages.join('\n');
if (namesInDocs(docs, spec.docsNames).length < 8) {
  throw new Error('The Codex docs no longer name its files as expected');
}

const report = agentDriftReport(spec, {
  docs,
  settings: { 'config.toml': settings },
  releases,
  latestVersion: latest,
  freshEntries: fresh,
});
await publishReport(agentReportMarkdown(spec, report), {
  found: report.hasFindings,
  latest,
  freshChecked: fresh !== null,
});
