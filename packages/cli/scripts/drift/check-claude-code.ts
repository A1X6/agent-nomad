/**
 * Runs the Claude Code drift check (T41) and writes the report. From the repository root:
 *
 *   node --experimental-strip-types packages/cli/scripts/drift/check-claude-code.ts
 *
 * `run.ts` lists the environment variables it reads.
 *
 * Fails (exit 1) when a source cannot be fetched or no longer looks as expected, so a
 * broken check is noticed instead of quietly finding nothing.
 */
import { CLAUDE_CODE_PATHS } from '../../src/agents/claude-code/claude-code-paths.data.ts';
import { docsGlobalConfigKeys, docsTopLevelNames, driftReport, reportMarkdown } from './drift.ts';
import { fetchText, freshEntries, latestVersion, publishReport } from './run.ts';

const DOCS_URL = 'https://code.claude.com/docs/en/claude-directory.md';
const SETTINGS_URL = 'https://code.claude.com/docs/en/settings-reference.md';
const CHANGELOG_URL = 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md';

const [directoryDocs, settingsReference, changelog, latest, fresh] = await Promise.all([
  fetchText(DOCS_URL),
  fetchText(SETTINGS_URL),
  fetchText(CHANGELOG_URL),
  latestVersion('@anthropic-ai/claude-code'),
  freshEntries(),
]);

// The page names about 30 entries today; far fewer means its format changed.
if (docsTopLevelNames(directoryDocs).length < 10) {
  throw new Error(`${DOCS_URL} no longer lists the .claude directory as expected`);
}
// The index table gives about a dozen keys the scope "Global config" today (T109).
if ((docsGlobalConfigKeys(settingsReference) ?? []).length === 0) {
  throw new Error(`${SETTINGS_URL} no longer has the settings index with "Global config" keys`);
}
if (!/^## \d+\.\d+\.\d+/m.test(changelog)) {
  throw new Error(`${CHANGELOG_URL} no longer has "## <version>" sections`);
}

const report = driftReport({
  paths: CLAUDE_CODE_PATHS,
  directoryDocs,
  settingsReference,
  changelog,
  latestVersion: latest,
  freshEntries: fresh,
});
const markdown = reportMarkdown(report);

await publishReport(markdown, { found: report.hasFindings, latest, freshChecked: fresh !== null });
