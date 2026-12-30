/**
 * The outside world of the drift checks (T41): fetching the sources, what the workflow passes in,
 * and where the report goes. Environment (all optional):
 * - DRIFT_LATEST: the agent's newest version (else read from the npm registry)
 * - DRIFT_FRESH_ENTRIES: a file listing, one per line, what a fresh install created
 * - DRIFT_OUT: where to write the Markdown report (else only printed)
 * - GITHUB_OUTPUT / GITHUB_STEP_SUMMARY: set by GitHub Actions
 */
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

import * as z from 'zod';

import {
  reachesBackTo,
  ReleaseSchema,
  schemaSettings,
  type DriftSpec,
  type Release,
} from './agent-drift.ts';

export async function fetchText(
  url: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<string> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${String(response.status)}`);
  return response.text();
}

export async function latestVersion(npmPackage: string): Promise<string> {
  const given = process.env['DRIFT_LATEST']?.trim();
  if (given) return given;
  const url = `https://registry.npmjs.org/${npmPackage}/latest`;
  const body = z.object({ version: z.string() }).safeParse(JSON.parse(await fetchText(url)));
  if (!body.success) throw new Error(`${url}: no version`);
  return body.data.version;
}

/** The setting names of a published JSON schema. */
export async function fetchSettings(url: string): Promise<string[]> {
  const names = schemaSettings(JSON.parse(await fetchText(url)));
  // Each has more than 15 today; far fewer means its format changed.
  if (names.length < 10) throw new Error(`${url} no longer lists the settings as expected`);
  return names;
}

/** Previews are releases too: some repositories publish many a day. */
const PER_PAGE = 30;
const MAX_PAGES = 30;
const TRIES = 4;

/** One page of releases; GitHub fails now and then on a repository with many, so it is asked again. */
async function releasesPage(url: string): Promise<Release[]> {
  const token = process.env['GH_TOKEN'];
  for (let attempt = 1; ; attempt += 1) {
    try {
      const text = await fetchText(url, token ? { authorization: `Bearer ${token}` } : {});
      return z.array(ReleaseSchema).parse(JSON.parse(text));
    } catch (error) {
      if (attempt === TRIES) throw error;
      await setTimeout(attempt * 2000);
    }
  }
}

/** The releases of a repository back to the version the data file was reviewed against. */
export async function fetchReleases(
  repository: string,
  spec: Pick<DriftSpec, 'releaseTag' | 'reviewedVersion'>,
): Promise<Release[]> {
  const url = `https://api.github.com/repos/${repository}/releases?per_page=${String(PER_PAGE)}`;
  const releases: Release[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const more = await releasesPage(`${url}&page=${String(page)}`);
    releases.push(...more);
    if (reachesBackTo(releases, spec.reviewedVersion, spec)) return releases;
    if (more.length === 0) break;
  }
  // Releases in between would be missed.
  throw new Error(`${url} does not reach back to ${spec.reviewedVersion}`);
}

export async function freshEntries(): Promise<string[] | null> {
  const file = process.env['DRIFT_FRESH_ENTRIES'];
  if (!file) return null;
  return (await readFile(file, 'utf8'))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export async function publishReport(
  markdown: string,
  result: { readonly found: boolean; readonly latest: string; readonly freshChecked: boolean },
): Promise<void> {
  console.log(markdown);
  const out = process.env['DRIFT_OUT'];
  if (out) await writeFile(out, markdown);
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  if (summary) await appendFile(summary, markdown);
  const output = process.env['GITHUB_OUTPUT'];
  if (output) {
    await appendFile(
      output,
      `found=${String(result.found)}\nlatest=${result.latest}\nfresh_checked=${String(result.freshChecked)}\n`,
    );
  }
}
