/**
 * What the weekly drift checks of OpenCode and Codex share: an agent's data file is compared with
 * the agent's newest version, so a file, folder or setting it adds is noticed before users miss
 * it. Pure functions; `check-<agent>.ts` fetches the inputs and writes the report.
 *
 * Four sources: the docs pages that name its files; its settings schemas, whose every setting the
 * pull review was checked against; what a fresh install creates in an empty home (run in CI); and
 * the GitHub release notes since the version the data file was reviewed against.
 */
import * as z from 'zod';

import { compareVersions } from '../../src/agents/notices.ts';
import { bullets, sectionsMarkdown, type ChangelogSection } from './report.ts';

/** What is different for each agent. */
export interface DriftSpec {
  readonly name: string;
  /** Its folder in this repository, and its data file there. */
  readonly folder: string;
  readonly dataFile: string;
  readonly releasesUrl: string;
  readonly reviewedVersion: string;
  /** Whether the data file accounts for a name in the agent's folder. */
  readonly isKnown: (name: string) => boolean;
  /** Finds the names the docs mention right inside the agent's folders, as the first group. */
  readonly docsNames: RegExp;
  /** The settings of each settings file that were read for the pull review. */
  readonly reviewedSettings: Readonly<Record<string, readonly string[]>>;
  /** The version of a release from its tag, as the first group; other tags are not releases. */
  readonly releaseTag: RegExp;
  /** Release notes worth reading. */
  readonly relevant: RegExp;
}

export interface AgentDriftInput {
  /** Markdown of the docs pages that name the agent's files, joined. */
  readonly docs: string;
  /** The setting names its schemas have now, by settings file. */
  readonly settings: Readonly<Record<string, readonly string[]>>;
  readonly releases: readonly Release[];
  readonly latestVersion: string;
  /** Names in a fresh config folder, or `null` when that step did not run. */
  readonly freshEntries: readonly string[] | null;
}

export interface AgentDriftReport {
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

/** The names the docs mention right inside the agent's folders. */
export function namesInDocs(markdown: string, pattern: RegExp): string[] {
  const names = new Set<string>();
  for (const match of markdown.matchAll(pattern)) {
    // A full stop ending the sentence is not part of the name.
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

/** The top-level setting names of a JSON schema; empty when it has none. */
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

type ReleaseRules = Pick<DriftSpec, 'releaseTag' | 'relevant'>;

/** The version of a release; `null` for other packages and previews. */
const releaseVersion = (
  { tag_name: tag }: Release,
  { releaseTag }: Pick<DriftSpec, 'releaseTag'>,
): string | null => releaseTag.exec(tag)?.[1] ?? null;

/** Whether `releases` go back to `version`, so none in between is missed. */
export const reachesBackTo = (
  releases: readonly Release[],
  version: string,
  rules: Pick<DriftSpec, 'releaseTag'>,
): boolean =>
  releases.some((release) => {
    const each = releaseVersion(release, rules);
    return each !== null && compareVersions(each, version) <= 0;
  });

/** What to read of every release after `afterVersion`: its upgrade notes and the relevant lines. */
export function releasesSince(
  releases: readonly Release[],
  afterVersion: string,
  rules: ReleaseRules,
): ChangelogSection[] {
  return releases
    .flatMap((release) => {
      const version = releaseVersion(release, rules);
      if (version === null || compareVersions(version, afterVersion) <= 0) return [];
      let upgrade = false;
      const lines = (release.body ?? '').split(/\r?\n/).filter((line) => {
        if (/^#{1,4} /.test(line)) upgrade = /upgrade|breaking|migrat/i.test(line);
        return /^[-*] /.test(line) && (upgrade || rules.relevant.test(line));
      });
      return lines.length === 0 ? [] : [{ version, lines }];
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

export function agentDriftReport(spec: DriftSpec, input: AgentDriftInput): AgentDriftReport {
  const unknown = (names: readonly string[]) => names.filter((name) => !spec.isKnown(name)).sort();
  const missing = (from: AgentDriftInput['settings'], among: AgentDriftInput['settings']) =>
    Object.entries(from).flatMap(([file, names]) =>
      names.filter((key) => among[file]?.includes(key) !== true).map((key) => `${file}: ${key}`),
    );
  const findings = {
    unknownInDocs: unknown(namesInDocs(input.docs, spec.docsNames)),
    unknownInFreshInstall: unknown(input.freshEntries ?? []),
    newSettings: missing(input.settings, spec.reviewedSettings),
    goneSettings: missing(spec.reviewedSettings, input.settings),
    releases: releasesSince(input.releases, spec.reviewedVersion, spec),
  };
  return {
    latestVersion: input.latestVersion,
    reviewedVersion: spec.reviewedVersion,
    ...findings,
    hasFindings: Object.values(findings).some((found) => found.length > 0),
  };
}

/** The GitHub issue for a report; it holds no link to the run, so the same findings are the same text. */
export function agentReportMarkdown(spec: DriftSpec, report: AgentDriftReport): string {
  const { name, folder } = spec;
  const list = (title: string, names: readonly string[]) =>
    names.length === 0 ? [] : [`## ${title}`, bullets(names)];
  const parts = [
    `The ${name} data file (\`${folder}/${spec.dataFile}\`) was reviewed against ${name} **${report.reviewedVersion}**; the newest is **${report.latestVersion}**.`,
    ...(report.hasFindings ? [] : ['No drift found.']),
    ...list('Named by the docs, unknown to the data file', report.unknownInDocs),
    ...list(`Created by a fresh ${name}, unknown to the data file`, report.unknownInFreshInstall),
    ...list('Settings the pull review was not checked against', report.newSettings),
    ...list(`Settings ${name} no longer has`, report.goneSettings),
    ...(report.releases.length === 0
      ? []
      : [
          '## Release notes to review',
          `Upgrade notes, and entries about files and settings ([releases](${spec.releasesUrl})):`,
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
