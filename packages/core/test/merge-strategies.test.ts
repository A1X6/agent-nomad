import { BundlePathSchema } from '@agentnomad/contracts';
import { strFromU8, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';

import {
  BACKUP_MARKER,
  INCOMING_MARKER,
  createMergeStrategies,
  selectMergeStrategy,
  type FileConflict,
  type PlannedWrite,
} from '../src/index.ts';

const fixedNow = () => new Date('2026-09-24T17:42:50.123Z');
const strategies = createMergeStrategies({ now: fixedNow });
const { jsonMerge, textSideBySide, overwrite } = strategies;

const STAMP = '20260924T174250Z';

const conflict = (path: string, existing: string, incoming: string): FileConflict => ({
  path,
  existing: strToU8(existing),
  incoming: strToU8(incoming),
});

const text = (write: PlannedWrite | undefined): string =>
  strFromU8(write?.content ?? new Uint8Array());

/** Parses the single write a JSON merge produced. */
function mergedJson(existing: unknown, incoming: unknown): unknown {
  const writes = jsonMerge.resolve(
    conflict('settings.json', JSON.stringify(existing), JSON.stringify(incoming)),
  );
  // A backup comes first when something only this PC had is gone.
  const last = writes.at(-1);
  expect(last?.path).toBe('settings.json');
  return JSON.parse(text(last));
}

describe('every strategy', () => {
  it.each([jsonMerge, textSideBySide, overwrite])(
    '$name writes nothing when the files are identical',
    (strategy) => {
      expect(strategy.resolve(conflict('settings.json', '{"a":1}', '{"a":1}'))).toEqual([]);
    },
  );

  it('uses Windows-safe, valid bundle paths for backups and copies (no colons)', () => {
    const backup = overwrite.resolve(conflict('skills/a/SKILL.md', 'old', 'new'))[0];
    const copy = textSideBySide.resolve(conflict('skills/a/SKILL.md', 'old', 'new'))[0];
    for (const path of [backup?.path, copy?.path]) {
      expect(BundlePathSchema.safeParse(path).success).toBe(true);
      expect(path).not.toContain(':');
    }
  });
});

describe('overwrite: back up the existing file, then write the incoming one', () => {
  it('returns the backup first, then the incoming file', () => {
    const writes = overwrite.resolve(conflict('CLAUDE.md', 'mine', 'theirs'));
    expect(writes.map((write) => write.path)).toEqual([
      `CLAUDE.md${BACKUP_MARKER}${STAMP}`,
      'CLAUDE.md',
    ]);
    expect(text(writes[0])).toBe('mine');
    expect(text(writes[1])).toBe('theirs');
  });

  it('keeps the folder of nested files', () => {
    const [backup] = overwrite.resolve(conflict('agents/team/reviewer.md', 'a', 'b'));
    expect(backup?.path).toBe(`agents/team/reviewer.md${BACKUP_MARKER}${STAMP}`);
  });

  it('handles binary content byte for byte', () => {
    const existing = new Uint8Array([0, 255, 1]);
    const incoming = new Uint8Array([9, 8]);
    const writes = overwrite.resolve({ path: 'logo.png', existing, incoming });
    expect(writes[0]?.content).toEqual(existing);
    expect(writes[1]?.content).toEqual(incoming);
  });

  it('applies to every file', () => {
    expect(overwrite.appliesTo('anything.bin')).toBe(true);
  });
});

describe('text side by side: keep the existing file, write the incoming one next to it', () => {
  it('writes only the incoming copy; the existing file is not touched', () => {
    const writes = textSideBySide.resolve(conflict('commands/deploy.md', 'mine', 'theirs'));
    expect(writes).toEqual([
      { path: `commands/deploy.md${INCOMING_MARKER}${STAMP}`, content: strToU8('theirs') },
    ]);
  });

  it('never gives the copy the original extension, so Claude Code does not load it', () => {
    const [copy] = textSideBySide.resolve(conflict('commands/deploy.md', 'a', 'b'));
    expect(copy?.path.endsWith('.md')).toBe(false);
  });
});

describe('json merge: combine by key, incoming wins', () => {
  it('applies to .json files only', () => {
    expect(jsonMerge.appliesTo('settings.json')).toBe(true);
    expect(jsonMerge.appliesTo('.mcp.json')).toBe(true);
    expect(jsonMerge.appliesTo('KEYBINDINGS.JSON')).toBe(true);
    expect(jsonMerge.appliesTo('CLAUDE.md')).toBe(false);
    expect(jsonMerge.appliesTo('settings.json.bak')).toBe(false);
  });

  it('keeps a file with a number JSON cannot hold exactly, side by side (T45)', () => {
    const writes = jsonMerge.resolve(
      conflict('x.json', '{"id": 12345678901234567890}', '{"theme": "dark"}'),
    );
    expect(writes.map((write) => write.path)).toEqual([`x.json${INCOMING_MARKER}${STAMP}`]);
  });

  it('keeps a file with a number too large for JSON to hold at all, side by side', () => {
    const forward = conflict('x.json', '{"limit": 1e400}', '{"theme": "dark"}');
    const writes = jsonMerge.resolve(forward);
    expect(writes.map((write) => write.path)).toEqual([`x.json${INCOMING_MARKER}${STAMP}`]);
    const reversed = jsonMerge.resolve({
      ...forward,
      existing: forward.incoming,
      incoming: forward.existing,
    });
    expect(reversed.map((write) => write.path)).toEqual([`x.json${INCOMING_MARKER}${STAMP}`]);
  });

  it('keeps keys only on this PC and adds keys only in the bundle', () => {
    expect(mergedJson({ theme: 'dark' }, { model: 'opus' })).toEqual({
      theme: 'dark',
      model: 'opus',
    });
  });

  it('lets the incoming value win on the same key', () => {
    expect(mergedJson({ theme: 'dark' }, { theme: 'light' })).toEqual({ theme: 'light' });
  });

  it('merges nested objects key by key', () => {
    const existing = { hooks: { PreToolUse: 'lint', Stop: 'notify' }, env: { A: '1' } };
    const incoming = { hooks: { PreToolUse: 'format' }, env: { B: '2' } };
    expect(mergedJson(existing, incoming)).toEqual({
      hooks: { PreToolUse: 'format', Stop: 'notify' },
      env: { A: '1', B: '2' },
    });
  });

  it('replaces arrays with the incoming array (no mixing of lists)', () => {
    const existing = { permissions: { allow: ['Bash(ls)', 'Read'] } };
    const incoming = { permissions: { allow: ['Edit'] } };
    expect(mergedJson(existing, incoming)).toEqual({ permissions: { allow: ['Edit'] } });
  });

  it('lets an incoming null or scalar replace an object, and an object replace a scalar', () => {
    expect(mergedJson({ a: { x: 1 }, b: 1 }, { a: null, b: { y: 2 } })).toEqual({
      a: null,
      b: { y: 2 },
    });
  });

  it('writes 2-space JSON with a trailing newline', () => {
    const [write] = jsonMerge.resolve(conflict('settings.json', '{"a":1}', '{"b":2}'));
    expect(text(write)).toBe('{\n  "a": 1,\n  "b": 2\n}\n');
  });

  it('writes nothing when the merge result is the same as the existing file', () => {
    const existing = '{\n  "a": 1,\n  "b": 2\n}\n';
    expect(jsonMerge.resolve(conflict('settings.json', existing, '{"b":2}'))).toEqual([]);
  });

  it('reads files that start with a byte order mark (common on Windows)', () => {
    const bom = String.fromCharCode(0xfeff);
    const writes = jsonMerge.resolve(conflict('settings.json', `${bom}{"a":1}`, '{"b":2}'));
    expect(JSON.parse(text(writes[0]))).toEqual({ a: 1, b: 2 });
  });

  it('treats a "__proto__" key as plain data and cannot change other objects', () => {
    const incoming = '{"__proto__":{"polluted":true},"a":1}';
    const [write] = jsonMerge.resolve(conflict('settings.json', '{"b":2}', incoming));
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(text(write)).toContain('"__proto__"');
    expect(text(write)).toContain('"polluted": true');
  });

  // Nothing is ever lost: when merging is impossible, fall back to side by side.
  it.each([
    ['existing is not valid JSON', '{broken', '{"a":1}'],
    ['incoming is not valid JSON', '{"a":1}', 'nope'],
    ['existing is a JSON array', '[1,2]', '{"a":1}'],
    ['incoming is a JSON string', '{"a":1}', '"text"'],
  ])('falls back to a side-by-side copy when %s', (_, existing, incoming) => {
    const writes = jsonMerge.resolve(conflict('settings.json', existing, incoming));
    expect(writes).toEqual([
      { path: `settings.json${INCOMING_MARKER}${STAMP}`, content: strToU8(incoming) },
    ]);
  });
});

describe('selectMergeStrategy: the user choice and file type decide the strategy', () => {
  const claudeChoices = { merges: [jsonMerge], fallback: textSideBySide, overwrite };

  it.each([
    ['merge', 'settings.json', 'json-merge'],
    ['merge', '.mcp.json', 'json-merge'],
    ['merge', 'CLAUDE.md', 'text-side-by-side'],
    ['merge', 'skills/a/SKILL.md', 'text-side-by-side'],
    ['merge', 'logo.png', 'text-side-by-side'],
    ['overwrite', 'settings.json', 'overwrite'],
    ['overwrite', 'CLAUDE.md', 'overwrite'],
  ] as const)('%s + %s uses %s', (choice, path, expected) => {
    expect(selectMergeStrategy(claudeChoices, choice, path).name).toBe(expected);
  });

  it('a merge for another format plugs in as one more list entry, first match wins (SOLID-07)', () => {
    const tomlMerge = {
      name: 'toml-merge',
      appliesTo: (path: string) => path.endsWith('.toml'),
      resolve: () => [],
    };
    const choices = { ...claudeChoices, merges: [tomlMerge, jsonMerge] };
    expect(selectMergeStrategy(choices, 'merge', 'config.toml').name).toBe('toml-merge');
    expect(selectMergeStrategy(choices, 'merge', 'settings.json').name).toBe('json-merge');
    expect(selectMergeStrategy(choices, 'merge', 'AGENTS.md').name).toBe('text-side-by-side');
    expect(selectMergeStrategy(choices, 'overwrite', 'config.toml').name).toBe('overwrite');
    expect(selectMergeStrategy({ ...choices, merges: [] }, 'merge', 'a.json').name).toBe(
      'text-side-by-side',
    );
  });
});

describe('settings a merge does not mix', () => {
  const merge = createMergeStrategies({
    now: fixedNow,
    whole: [
      { setting: 'servers.*', same: ['command', 'url'] },
      { setting: 'env', either: [['filters'], ['exclude', 'include']] },
      { setting: 'rules' },
    ],
  }).jsonMerge;
  const run = (existing: unknown, incoming: unknown) =>
    merge.resolve(conflict('a.json', JSON.stringify(existing), JSON.stringify(incoming)));
  const merged = (existing: unknown, incoming: unknown): unknown =>
    JSON.parse(text(run(existing, incoming).at(-1)));

  it('keeps what this PC added to the same server', () => {
    const here = { servers: { a: { url: 'u', enabled: false, token: 'mine' } } };
    expect(merged(here, { servers: { a: { url: 'u', note: 'n' } } })).toEqual({
      servers: { a: { url: 'u', enabled: false, token: 'mine', note: 'n' } },
    });
  });

  it('never gives a key of this PC to another server, and backs the file up', () => {
    const here = { servers: { a: { url: 'u', token: 'mine' }, b: { url: 'b' } } };
    const writes = run(here, { servers: { a: { url: 'other' } } });
    expect(writes.map((write) => write.path)).toEqual([`a.json${BACKUP_MARKER}${STAMP}`, 'a.json']);
    expect(JSON.parse(text(writes[0]))).toEqual(here);
    expect(JSON.parse(text(writes[1]))).toEqual({
      servers: { a: { url: 'other' }, b: { url: 'b' } },
    });
  });

  it('takes one of two ways that exclude each other', () => {
    expect(merged({ env: { filters: 1, set: 2 } }, { env: { exclude: 3 } })).toEqual({
      env: { exclude: 3 },
    });
    expect(merged({ env: { exclude: 1, set: 2 } }, { env: { include: 3 } })).toEqual({
      env: { exclude: 1, set: 2, include: 3 },
    });
    expect(merged({ env: { set: 2 } }, { env: { filters: 3 } })).toEqual({
      env: { set: 2, filters: 3 },
    });
  });

  it('takes rules whose order counts as they come, in that order', () => {
    const write = run({ rules: { b: 1, a: 2, x: 3 } }, { rules: { a: 2, b: 1 } }).at(-1);
    expect(text(write).indexOf('"a"')).toBeLessThan(text(write).indexOf('"b"'));
    expect(JSON.parse(text(write))).toEqual({ rules: { a: 2, b: 1 } });
  });
});

describe('what a merge takes away', () => {
  const merge = createMergeStrategies({
    now: fixedNow,
    whole: [
      { setting: 'servers.*', same: ['command'] },
      { setting: 'providers.*', same: ['url'], ifGiven: true },
    ],
    joined: ['rules.deny'],
  }).jsonMerge;
  const run = (existing: unknown, incoming: unknown) => {
    const writes = merge.resolve(
      conflict('a.json', JSON.stringify(existing), JSON.stringify(incoming)),
    );
    return { backup: writes.length === 2, merged: JSON.parse(text(writes.at(-1))) as unknown };
  };

  it.each([
    ['an entry of a list', { a: [1, 2] }, { a: [2] }],
    [
      'a value deep in another server',
      { servers: { s: { command: 'a', env: { K: 1 } } } },
      { servers: { s: { command: 'b', env: {} } } },
    ],
    ['a table for a value', { a: { x: 1 } }, { a: 1 }],
  ])('backs the file up before it loses %s', (_, existing, incoming) => {
    expect(run(existing, incoming).backup).toBe(true);
  });

  it.each([
    ['a value with another one', { a: 1 }, { a: 2 }],
    ['a list that only grows', { a: [1] }, { a: [1, 2] }],
    ['a path with other slashes', { a: ['C:\\\\x'] }, { a: ['C:/x', 'b'] }],
  ])('makes no backup for %s', (_, existing, incoming) => {
    expect(run(existing, incoming).backup).toBe(false);
  });

  it('the same program with other slashes is the same server', () => {
    const here = { servers: { s: { command: 'C:\\x\\a', env: { K: 1 } } } };
    expect(run(here, { servers: { s: { command: 'C:/x/a', env: {} } } })).toEqual({
      backup: false,
      merged: { servers: { s: { command: 'C:/x/a', env: { K: 1 } } } },
    });
  });

  it('one saved without an address is the one here', () => {
    const here = { providers: { p: { url: 'gateway', key: 1 } } };
    expect(run(here, { providers: { p: { models: 2 } } }).merged).toEqual({
      providers: { p: { url: 'gateway', key: 1, models: 2 } },
    });
    expect(run(here, { providers: { p: { url: 'other' } } }).merged).toEqual({
      providers: { p: { url: 'other' } },
    });
  });

  it('puts lists that protect together', () => {
    expect(run({ rules: { deny: ['a', 'b'] } }, { rules: { deny: ['c', 'a'] } })).toEqual({
      backup: false,
      merged: { rules: { deny: ['c', 'a', 'b'] } },
    });
  });
});

describe('keys that are paths, and keys that belong to an address', () => {
  const merge = createMergeStrategies({
    now: fixedNow,
    whole: [
      { setting: 'env', same: ['URL'], ifGiven: true, drops: ['TOKEN'] },
      { setting: 'servers.*', same: ['url'] },
    ],
    joined: ['deny'],
  }).jsonMerge;
  const run = (existing: unknown, incoming: unknown) => {
    const writes = merge.resolve(
      conflict('a.json', JSON.stringify(existing), JSON.stringify(incoming)),
    );
    return { backup: writes.length === 2, merged: JSON.parse(text(writes.at(-1))) as unknown };
  };

  it('a key with other slashes is the same key', () => {
    expect(run({ p: { 'C:\\k': 'deny' }, x: 1 }, { p: { 'C:/k': 'deny' }, x: 2 }).merged).toEqual({
      p: { 'C:\\k': 'deny' },
      x: 2,
    });
  });

  it('a token goes when the address is another one, and the rest stays', () => {
    const here = { env: { URL: 'mine', TOKEN: 'k', EDITOR: 'vi' } };
    expect(run(here, { env: { URL: 'other' } })).toEqual({
      backup: true,
      merged: { env: { URL: 'other', EDITOR: 'vi' } },
    });
    expect(run(here, { env: { LANG: 'de' } })).toEqual({
      backup: false,
      merged: { env: { URL: 'mine', TOKEN: 'k', EDITOR: 'vi', LANG: 'de' } },
    });
  });

  it('a key of a server that is replaced is backed up', () => {
    const server = (key: string) => ({ servers: { s: { url: 'u', headers: { K: key } } } });
    expect(run(server('mine'), server('saved')).backup).toBe(true);
  });

  it('a list that is put together has nothing twice', () => {
    expect(run({ deny: ['a', 'a', 'b'] }, { deny: ['a', 'a'] }).merged).toEqual({
      deny: ['a', 'b'],
    });
  });
});

it('a key saved without an address is not sent to the address only this PC has', () => {
  const merge = createMergeStrategies({
    now: fixedNow,
    whole: [{ setting: 'p.*', same: ['o.baseURL'], ifGiven: true, signIn: ['env', 'o.apiKey'] }],
  }).jsonMerge;
  const merged = (here: unknown, saved: unknown): unknown =>
    JSON.parse(
      text(
        merge
          .resolve(
            conflict(
              'a.json',
              JSON.stringify({ p: { x: here } }),
              JSON.stringify({ p: { x: saved } }),
            ),
          )
          .at(-1),
      ),
    );
  const saved = { o: { apiKey: 'real', timeout: 1 }, env: ['KEY'] };
  expect(merged({ o: { baseURL: 'gateway', apiKey: 'mine' } }, saved)).toEqual({
    p: { x: { o: { baseURL: 'gateway', apiKey: 'mine', timeout: 1 } } },
  });
  expect(merged({ name: 'n' }, saved)).toEqual({ p: { x: { name: 'n', ...saved } } });
});
