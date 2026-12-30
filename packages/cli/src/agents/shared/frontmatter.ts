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

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?---[ \t]*(?:\r?\n|$)/;

function parsed(yaml: string): unknown {
  const document = parseDocument(yaml, { prettyErrors: false });
  // Aliases can make a small text huge; no settings of these files need them.
  return document.errors.length > 0 ? undefined : (document.toJS({ maxAliasCount: 0 }) as unknown);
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

/** A frontmatter's settings; `null` when it is no list of names and values. */
function settingsOf(yaml: string): Record<string, unknown> | null {
  if (yaml.trim() === '') return {};
  for (const text of [yaml, withQuotes(yaml)]) {
    try {
      const value = parsed(text);
      if (isJsonObject(value)) return value;
    } catch {
      // Too many aliases: not read.
    }
  }
  return null;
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
