import { describe, expect, it } from 'vitest';

import { readMarkdown, writeMarkdown } from '../src/agents/shared/frontmatter.ts';

describe('the settings at the top of a Markdown file', () => {
  it('reads settings and text, on Windows line ends and with a byte order mark too', () => {
    expect(readMarkdown('\uFEFF---\r\nname: a\r\nn: 3\r\n---\r\n\r\nHi\r\nyou\r\n')).toEqual({
      settings: { name: 'a', n: 3 },
      body: 'Hi\r\nyou',
    });
    expect(readMarkdown('No settings.\n---\nx')).toEqual({
      settings: {},
      body: 'No settings.\n---\nx',
    });
    expect(readMarkdown('---\n---\nHi')).toEqual({ settings: {}, body: 'Hi' });
  });

  it('takes a value with a colon, as agents do, and keeps the others what they are', () => {
    expect(
      readMarkdown('---\ndescription: Use when: x # y\nn: 8\nlist: [a, b]\non: true\n---\n')
        .settings,
    ).toEqual({ description: 'Use when: x # y', n: 8, list: ['a', 'b'], on: true });
  });

  // Claude Code's and OpenCode's docs write hints this way, without quotes.
  it('takes a value that is only part of it a list or in quotes, as it is written', () => {
    const file =
      '---\nargument-hint: [issue] [branch]\ndescription: "Fast" hooks\nlist: [a, b]\nbold: **x**\n---\nx';
    expect(readMarkdown(file).settings).toEqual({
      'argument-hint': '[issue] [branch]',
      description: '"Fast" hooks',
      list: ['a', 'b'],
      bold: '**x**',
    });
  });

  it('ends at a line of its own, not at a --- inside one', () => {
    const settings = (top: string) => readMarkdown(`---\n${top}\nsteps: 2\n---\nx`).settings;
    expect(settings('description: a ---')).toEqual({ description: 'a ---', steps: 2 });
    expect(settings('# ------------')).toEqual({ steps: 2 });
    expect(settings('description: |\n  a\n  ---\n  b')).toEqual({
      description: 'a\n---\nb\n',
      steps: 2,
    });
  });

  it('says when settings cannot be read, and never unfolds aliases', () => {
    expect(readMarkdown('---\n- a\n---\nx').settings).toBeNull();
    expect(readMarkdown('---\na: [x,\n  y\n---\nx').settings).toBeNull();
    expect(readMarkdown('---\na: &x [1]\nb: *x\n---\nx').settings).toBeNull();
  });

  it('writes only what is given, so that it reads the same again', () => {
    const settings = { description: 'a: "b" #c', yes: 'true', gone: undefined, steps: 2 };
    const text = writeMarkdown(settings, '\nHi\n\n');
    const { gone, ...given } = settings;
    expect(gone).toBeUndefined();
    expect(readMarkdown(text)).toEqual({ settings: given, body: 'Hi' });
    expect(writeMarkdown({}, 'Hi')).toBe('Hi\n');
  });
});
