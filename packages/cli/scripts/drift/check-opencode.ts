/**
 * Runs the OpenCode drift check and writes the report. From the repository root:
 *
 *   node --experimental-strip-types packages/cli/scripts/drift/check-opencode.ts
 *
 * `run.ts` lists the environment variables it reads, and `GH_TOKEN` is used for GitHub's API when
 * set. Fails (exit 1) when a source cannot be fetched or no longer looks as expected, so a broken
 * check is noticed instead of quietly finding nothing.
 */
import * as z from 'zod';

import { compareVersions } from '../../src/agents/notices.ts';
import { OPENCODE_PATHS } from '../../src/agents/opencode/opencode-paths.data.ts';
import {
  docsNames,
  opencodeDriftReport,
  opencodeReportMarkdown,
  ReleaseSchema,
  releaseVersion,
  schemaSettings,
} from './opencode-drift.ts';
import { fetchText, freshEntries, latestVersion, publishReport } from './run.ts';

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
const RELEASES_URL = 'https://api.github.com/repos/anomalyco/opencode/releases?per_page=100';

const token = process.env['GH_TOKEN'];
const settingsOf = async (url: string) => {
  const names = schemaSettings(JSON.parse(await fetchText(url)));
  // Each has more than 15 today; far fewer means its format changed.
  if (names.length < 10) throw new Error(`${url} no longer lists the settings as expected`);
  return names;
};

const [pages, config, cli, releasesText, latest, fresh] = await Promise.all([
  Promise.all(DOCS_PAGES.map((page) => fetchText(`https://opencode.ai/docs/${page}.md`))),
  settingsOf('https://opencode.ai/config.json'),
  settingsOf('https://opencode.ai/v2/cli.json'),
  fetchText(RELEASES_URL, token ? { authorization: `Bearer ${token}` } : {}),
  latestVersion('@opencode/cli'),
  freshEntries(),
]);

const docs = pages.join('\n');
if (docsNames(docs).length < 8) {
  throw new Error('The OpenCode docs no longer name its files as expected');
}
const releases = z.array(ReleaseSchema).parse(JSON.parse(releasesText));
const { reviewedVersion } = OPENCODE_PATHS;
// The page must reach back to the reviewed version, or releases in between would be missed.
const reachesBack = releases.some((release) => {
  const version = releaseVersion(release);
  return version !== null && compareVersions(version, reviewedVersion) <= 0;
});
if (!reachesBack) throw new Error(`${RELEASES_URL} does not reach back to ${reviewedVersion}`);

const report = opencodeDriftReport({
  paths: OPENCODE_PATHS,
  docs,
  settings: { config, cli },
  releases,
  latestVersion: latest,
  freshEntries: fresh,
});
await publishReport(opencodeReportMarkdown(report), {
  found: report.hasFindings,
  latest,
  freshChecked: fresh !== null,
});
