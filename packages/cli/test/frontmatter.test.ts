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

  it('says when settings cannot be read, and never unfolds aliases', () => {
    expect(readMarkdown('---\n- a\n---\nx').settings).toBeNull();
    expect(readMarkdown('---\na: [\n---\nx').settings).toBeNull();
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
