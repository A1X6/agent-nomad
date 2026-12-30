/**
 * What the weekly drift checks of every agent share (T41): a report's parts, in Markdown that is
 * safe to post. Pure functions.
 */

export interface ChangelogSection {
  readonly version: string;
  /** Only the entries that may change where the agent keeps things or what it can run. */
  readonly lines: readonly string[];
}

/** First path segment: `skills/synced` → `skills`, `.claude/rules` → `.claude`. */
export const firstSegment = (path: string) => path.split('/')[0] ?? path;

/**
 * A changelog line as it is shown in the issue (T48): text from outside the repository, so an
 * @mention cannot notify anyone and an image (Markdown or HTML: `<` is shown as text) cannot
 * load from elsewhere.
 */
export function inert(line: string): string {
  return line
    .replace(/@(?=[A-Za-z0-9])/g, '@\u200b')
    .replace(/!\[/g, '!\\[')
    .replace(/</g, '&lt;');
}

/** Names as a Markdown list. */
export const bullets = (items: readonly string[]) =>
  items.map((item) => `- \`${item}\``).join('\n');

/** The version sections of a report, newest first. */
export const sectionsMarkdown = (sections: readonly ChangelogSection[]) =>
  sections.map((section) => `### ${section.version}\n${section.lines.map(inert).join('\n')}`);
