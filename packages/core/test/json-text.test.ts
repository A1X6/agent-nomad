import { describe, expect, it } from 'vitest';

import { editJsonText, parseJsonText } from '../src/index.ts';

const TEXT = `{
  // which model
  "model": "a/b", /* keep me */
  "mcp": {
    "servers": {
      // my docs
      "docs": { "type": "remote", "url": "https://x" },
      "db": { "type": "local", "command": ["db"], },
    },
  },
  "list": [1, 2], // a list
}
`;

describe('parseJsonText', () => {
  it('reads comments, trailing commas and a byte order mark', () => {
    expect(parseJsonText(`\uFEFF${TEXT}`)).toMatchObject({ model: 'a/b', list: [1, 2] });
    expect(parseJsonText('{"a":1}')).toEqual({ a: 1 });
  });

  it('keeps a key named __proto__ as plain data, also in a file with comments', () => {
    const value = parseJsonText('{ // note\n "__proto__": { "b": 2 } }') as object;
    expect(Object.keys(value)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>)['b']).toBeUndefined();
  });

  it.each(['', '{', '{"a":}', 'nope', '{"a":1} x'])('is undefined for %j', (text) => {
    expect(parseJsonText(text)).toBeUndefined();
  });
});

describe('editJsonText', () => {
  const value = () => parseJsonText(TEXT) as Record<string, Record<string, unknown>>;

  it('changes one value and leaves every other character as it was', () => {
    const edited = editJsonText(TEXT, { ...value(), model: 'c/d' });
    expect(edited).toBe(TEXT.replace('"a/b"', '"c/d"'));
  });

  it('returns the text itself when nothing differs', () => {
    expect(editJsonText(TEXT, value())).toBe(TEXT);
  });

  it('adds and removes nested keys and keeps the comments of the others', () => {
    const target = {
      ...value(),
      mcp: { servers: { docs: { type: 'remote', url: 'https://y' }, new: { type: 'local' } } },
    };
    const edited = editJsonText(TEXT, target) ?? '';
    expect(parseJsonText(edited)).toEqual(target);
    for (const comment of ['// which model', '/* keep me */', '// my docs', '// a list'])
      expect(edited).toContain(comment);
    expect(edited).not.toContain('"db"');
  });

  it('keeps tabs and Windows line endings', () => {
    const edited = editJsonText('{\r\n\t"a": 1\r\n}\r\n', { a: 1, b: { c: 2 } });
    expect(edited).toBe('{\r\n\t"a": 1,\r\n\t"b": {\r\n\t\t"c": 2\r\n\t}\r\n}\r\n');
  });

  it('a key named __proto__ stays plain data', () => {
    const target = parseJsonText('{"a":1,"__proto__":{"b":2}}') as Record<string, unknown>;
    expect(editJsonText('{"a":1}', target)).toBeDefined();
    expect(({} as Record<string, unknown>)['b']).toBeUndefined();
  });

  it('is undefined for text that is not an object', () => {
    expect(editJsonText('[1]', { a: 1 })).toBeUndefined();
    expect(editJsonText('{ broken', { a: 1 })).toBeUndefined();
  });
});
