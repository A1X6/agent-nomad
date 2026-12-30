/**
 * The weekly OpenCode drift check: compares the OpenCode data file with the newest OpenCode, so a
 * file, folder or setting OpenCode adds is noticed before users miss it. Pure functions;
 * `check-opencode.ts` fetches the inputs and writes the report.
 *
 * Four sources: the docs pages that name its files; its two settings schemas, whose every setting
 * the pull review was checked against; what a fresh OpenCode creates in an empty home (run in CI);
 * and the GitHub release notes since the version the data file was reviewed against.
 */
import * as z from 'zod';

import type { OpencodePathsData } from '../../src/agents/opencode/opencode-paths.data.ts';
import { compareVersions } from '../../src/agents/notices.ts';
import { bullets, firstSegment, sectionsMarkdown, type ChangelogSection } from './report.ts';

export interface OpencodeDriftInput {
  readonly paths: OpencodePathsData;
  /** Markdown of the docs pages that name OpenCode's files, joined. */
  readonly docs: string;
  /** The setting names of https://opencode.ai/config.json and https://opencode.ai/v2/cli.json. */
  readonly settings: Readonly<Record<'config' | 'cli', readonly string[]>>;
  readonly releases: readonly Release[];
  readonly latestVersion: string;
  /** Names in a fresh config folder, or `null` when that step did not run. */
  readonly freshEntries: readonly string[] | null;
}

export interface OpencodeDriftReport {
  readonly latestVersion: string;
  readonly reviewedVersion: string;
  readonly unknownInDocs: readonly string[];
  readonly unknownInFreshInstall: readonly string[];
  /** Settings the schemas have and the pull review was not checked against. */
  readonly newSettings: readonly string[];
  /** Settings the data file lists and the schemas no longer have. */
  readonly goneSettings: readonly string[];
  readonly releases: readonly ChangelogSection[];
  readonly hasFindings: boolean;
}

/** Every top-level name the data file accounts for, in the config folder or `.opencode/`. */
function knownNames({ global, project }: OpencodePathsData): Set<string> {
  return new Set([
    ...global.files,
    ...global.folders,
    ...global.neverSynced.map(firstSegment),
    ...global.knownState,
    ...project.files,
    ...project.folders,
    ...project.knownState,
  ]);
}

/** Names the docs mention right inside `~/.config/opencode/` or a project's `.opencode/`. */
export function docsNames(markdown: string): string[] {
  const names = new Set<string>();
  for (const match of markdown.matchAll(
    /(?:~\/\.config\/opencode|(?<![\w.~/-])\.opencode)\/([A-Za-z0-9._-]+)/g,
  )) {
    const name = match[1]?.replace(/\.+$/, '');
    if (name) names.add(name);
  }
  return [...names].sort();
}

const Properties = z.record(z.string(), z.unknown());
const SchemaText = z.object({
  $ref: z.string().optional(),
  $defs: z.record(z.string(), z.object({ properties: Properties.optional() })).optional(),
  properties: Properties.optional(),
});

/** The top-level setting names of one of OpenCode's JSON schemas; empty when it has none. */
export function schemaSettings(schema: unknown): string[] {
  const { $ref, $defs, properties } = SchemaText.parse(schema);
  const own = properties ?? $defs?.[$ref?.split('/').pop() ?? '']?.properties ?? {};
  return Object.keys(own)
    .filter((key) => key !== '$schema')
    .sort();
}

/** A GitHub release, as its API gives it. */
export const ReleaseSchema = z.object({ tag_name: z.string(), body: z.string().nullable() });
export type Release = z.infer<typeof ReleaseSchema>;

/** The version of an OpenCode release; `null` for its other packages and previews. */
export const releaseVersion = ({ tag_name: tag }: Release): string | null =>
  /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1] ?? null;

/** Notes about files, settings and what the pull review asks about. */
const RELEVANT =
  /\.opencode\b|\.config\/opencode|opencode\.jsonc?|cli\.json|AGENTS\.md|CLAUDE\.md|\bXDG_|\bconfig(uration)? (file|folder|director|key|option)|\bnew (setting|config|permission|folder|file)\b|\b(skills?|commands?|agents?|plugins?|themes?|modes?) (folder|director|file)/i;

/** What to read of every release after `afterVersion`: its upgrade notes and the relevant lines. */
export function releasesSince(
  releases: readonly Release[],
  afterVersion: string,
): ChangelogSection[] {
  return releases
    .flatMap((release) => {
      const version = releaseVersion(release);
      if (version === null || compareVersions(version, afterVersion) <= 0) return [];
      let upgrade = false;
      const lines = (release.body ?? '').split(/\r?\n/).filter((line) => {
        if (/^#{1,4} /.test(line)) upgrade = /upgrade|breaking|migrat/i.test(line);
        return /^[-*] /.test(line) && (upgrade || RELEVANT.test(line));
      });
      return lines.length === 0 ? [] : [{ version, lines }];
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

export function opencodeDriftReport(input: OpencodeDriftInput): OpencodeDriftReport {
  const { paths, settings } = input;
  const known = knownNames(paths);
  const unknown = (names: readonly string[]) => names.filter((name) => !known.has(name)).sort();
  const files = { config: 'opencode.json', cli: 'cli.json' } as const;
  const missing = (from: OpencodeDriftInput['settings'], among: OpencodeDriftInput['settings']) =>
    (['config', 'cli'] as const).flatMap((which) =>
      from[which]
        .filter((key) => !among[which].includes(key))
        .map((key) => `${files[which]}: ${key}`),
    );
  const findings = {
    unknownInDocs: unknown(docsNames(input.docs)),
    unknownInFreshInstall: unknown(input.freshEntries ?? []),
    newSettings: missing(settings, paths.reviewedSettings),
    goneSettings: missing(paths.reviewedSettings, settings),
    releases: releasesSince(input.releases, paths.reviewedVersion),
  };
  return {
    latestVersion: input.latestVersion,
    reviewedVersion: paths.reviewedVersion,
    ...findings,
    hasFindings: Object.values(findings).some((found) => found.length > 0),
  };
}

/** The GitHub issue for a report; it holds no link to the run, so the same findings are the same text. */
export function opencodeReportMarkdown(report: OpencodeDriftReport): string {
  const folder = 'packages/cli/src/agents/opencode';
  const list = (title: string, names: readonly string[]) =>
    names.length === 0 ? [] : [`## ${title}`, bullets(names)];
  const parts = [
    `The OpenCode data file (\`${folder}/opencode-paths.data.ts\`) was reviewed against OpenCode **${report.reviewedVersion}**; the newest is **${report.latestVersion}**.`,
    ...(report.hasFindings ? [] : ['No drift found.']),
    ...list('Named by the docs, unknown to the data file', report.unknownInDocs),
    ...list('Created by a fresh OpenCode, unknown to the data file', report.unknownInFreshInstall),
    ...list('Settings the pull review was not checked against', report.newSettings),
    ...list('Settings OpenCode no longer has', report.goneSettings),
    ...(report.releases.length === 0
      ? []
      : [
          '## Release notes to review',
          'Upgrade notes, and entries about files and settings ([releases](https://github.com/anomalyco/opencode/releases)):',
          ...sectionsMarkdown(report.releases),
        ]),
    ...(report.hasFindings
      ? [
          '## To do',
          [
            '- [ ] Sort each unknown name into a synced list, `neverSynced` or `knownState` (never sync logins, passwords, history or caches).',
            `- [ ] Read each new setting. If it runs a command, loads code, sends data elsewhere or loosens permissions, add it to \`${folder}/command-review.ts\`; then add it to \`reviewedSettings\`.`,
            '- [ ] Read the release notes; add anything that is part of a user setup.',
            `- [ ] Set \`reviewedVersion\` to \`${report.latestVersion}\`, run \`pnpm check\`, and close this issue.`,
          ].join('\n'),
        ]
      : []),
  ];
  return `${parts.join('\n\n')}\n`;
}
