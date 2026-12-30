/**
 * The outside world of the drift checks (T41): fetching the sources, what the workflow passes in,
 * and where the report goes. Environment (all optional):
 * - DRIFT_LATEST: the agent's newest version (else read from the npm registry)
 * - DRIFT_FRESH_ENTRIES: a file listing, one per line, what a fresh install created
 * - DRIFT_OUT: where to write the Markdown report (else only printed)
 * - GITHUB_OUTPUT / GITHUB_STEP_SUMMARY: set by GitHub Actions
 */
import { appendFile, readFile, writeFile } from 'node:fs/promises';

import * as z from 'zod';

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
