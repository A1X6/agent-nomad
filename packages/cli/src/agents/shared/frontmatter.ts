import { withoutMark } from '@agentnomad/core';
import { parseDocument, stringify } from 'yaml';

import { isJsonObject } from '../../system/json.ts';

/*
 * The settings at the top of a Markdown file (skills, commands, subagents), for any agent.
 */

export interface MarkdownFile {
  /** `null`: it has a frontmatter that cannot be read. */
  readonly settings: Readonly<Record<string, unknown>> | null;
  readonly body: string;
}

const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** What YAML reads in it; `undefined`: it cannot. */
function parsed(yaml: string): unknown {
  const document = parseDocument(yaml, { prettyErrors: false });
  if (document.errors.length > 0) return undefined;
  try {
    return document.toJS({ maxAliasCount: 0 }) as unknown;
  } catch {
    // Aliases can make a small text huge; no settings of these files need them.
    return undefined;
  }
}

/**
 * `description: Use when: x` is no valid YAML, yet agents take it: such a value is put in quotes,
 * and only such a one, so numbers and lists beside it stay what they are.
 */
const withQuotes = (yaml: string): string =>
  yaml.replace(
    /^([A-Za-z_][\w-]*):[ \t]+(?![[{|>"'&*!])(.*\S)[ \t]*$/gm,
    (line, key: string, value: string) =>
      /:(\s|$)|\s#|^[@`%]/.test(value) ? `${key}: ${JSON.stringify(value)}` : line,
  );

/** Whether a value stands for another part of the file (`*name`), which no quotes may hide. */
const isAlias = (value: string, yaml: string): boolean => {
  const name = /^\*(\S+)$/.exec(value)?.[1];
  return name !== undefined && yaml.includes(`&${name}`);
};

/**
 * The same for any value YAML does not take alone, as `[name] [type]` or `"Fast" hooks`, which agents'
 * own docs use in hints.
 */
const withMoreQuotes = (yaml: string): string =>
  yaml.replace(/^([A-Za-z_][\w-]*):[ \t]+(.*\S)[ \t]*$/gm, (line, key: string, value: string) =>
    /^[|>]/.test(value) || isAlias(value, yaml) || parsed(`x: ${value}`) !== undefined
      ? line
      : `${key}: ${JSON.stringify(value)}`,
  );

/** A frontmatter's settings; `null` when it is no list of names and values. */
function settingsOf(yaml: string): Record<string, unknown> | null {
  if (yaml.trim() === '') return {};
  for (const text of [yaml, withQuotes(yaml), withMoreQuotes(yaml)]) {
    const value = parsed(text);
    if (isJsonObject(value)) return value;
  }
  return null;
}

/**
 * Whether the file starts as one with settings at its top, but in a form `readMarkdown` does not take
 * (`---yaml`, a longer last line) or cannot read. Agents differ in what they accept, so a review shows
 * such a file instead of guessing.
 */
export function isUnclearFrontmatter(content: string | Uint8Array): boolean {
  const text = withoutMark(
    typeof content === 'string' ? content : new TextDecoder().decode(content),
  );
  if (!text.startsWith('---')) return false;
  const { settings } = readMarkdown(text);
  // `<<` takes settings from elsewhere in the file.
  return settings === null || !FRONTMATTER.test(text) || Object.hasOwn(settings, '<<');
}

export function readMarkdown(content: string | Uint8Array): MarkdownFile {
  const text = withoutMark(
    typeof content === 'string' ? content : new TextDecoder().decode(content),
  );
  const found = FRONTMATTER.exec(text);
  if (found === null) return { settings: {}, body: text.trim() };
  return { settings: settingsOf(found[1] ?? ''), body: text.slice(found[0].length).trim() };
}

/** A Markdown file with these settings, those that are `undefined` left out. */
export function writeMarkdown(settings: Readonly<Record<string, unknown>>, body: string): string {
  const given = Object.fromEntries(
    Object.entries(settings).filter(([, value]) => value !== undefined),
  );
  const top =
    Object.keys(given).length === 0 ? '' : `---\n${stringify(given, { lineWidth: 0 })}---\n\n`;
  return `${top}${body.trim()}\n`;
}
