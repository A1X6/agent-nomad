import { strFromU8, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';

import { createMergeStrategies, settingsFormatOf, settingsText } from '../src/index.ts';

const TOML = settingsFormatOf('config.toml');

const CONFIG = `# my settings
model = "a" # the one I like

# the docs server
[mcp_servers.docs]
command = "npx"
args = ["-y", "docs"] # keep

[projects.'C:\\work']
trust_level = "trusted"
`;

describe('TOML settings', () => {
  it('reads tables, lists and quoted keys', () => {
    expect(TOML.parse(CONFIG)).toEqual({
      model: 'a',
      mcp_servers: { docs: { command: 'npx', args: ['-y', 'docs'] } },
      projects: { 'C:\\work': { trust_level: 'trusted' } },
    });
    expect(TOML.parse('')).toEqual({});
  });

  it('does not read what it could not write back as it was', () => {
    for (const text of ['a = [', 'a = 2026-01-02', 'a = 9223372036854775807', 'a = inf']) {
      expect(TOML.parse(text), text).toBeUndefined();
    }
  });

  it('keeps a key named __proto__ as plain data', () => {
    const value = TOML.parse('[mcp_servers.__proto__]\ncommand = "x"\n');
    expect(Object.keys(value?.['mcp_servers'] ?? {})).toEqual(['__proto__']);
  });

  it('changes only what differs, and keeps the comments', () => {
    const target = {
      model: 'b',
      mcp_servers: {
        docs: { command: 'npx', args: ['-y', 'docs'] },
        figma: { url: 'https://figma', http_headers: { 'X-A': '1' } },
      },
    };
    const edited = TOML.edit(CONFIG, target) ?? '';
    expect(edited).toContain('model = "b" # the one I like');
    expect(edited).toContain('# the docs server\n[mcp_servers.docs]');
    expect(edited).toContain('args = ["-y", "docs"] # keep');
    expect(edited).toContain('[mcp_servers.figma]');
    expect(edited).not.toContain('projects');
    expect(TOML.parse(edited)).toEqual(target);
    expect(TOML.edit(CONFIG, TOML.parse(CONFIG) ?? {})).toBe(CONFIG);
  });

  it('writes what it reads', () => {
    const value = {
      notify: ['node', 'C:/x y/n.mjs'],
      hooks: {
        Stop: [{ matcher: 'a', hooks: [{ type: 'command', command: 'say "hi" \\ \n x' }] }],
      },
      permissions: { mine: { filesystem: { ':workspace_roots': { '**/*.env': 'deny' } } } },
      empty: {},
      on: true,
      ratio: 1.5,
    };
    expect(TOML.parse(settingsText('config.toml', value))).toEqual(value);
  });

  it('merges by key: the incoming one wins, the rest and the comments stay', () => {
    const { tomlMerge } = createMergeStrategies();
    expect(tomlMerge.appliesTo('.codex/config.toml')).toBe(true);
    const merge = (incoming: string) =>
      tomlMerge.resolve({
        path: 'config.toml',
        existing: strToU8(CONFIG),
        incoming: strToU8(incoming),
      });
    const [write, ...more] = merge('model = "c"\n[mcp_servers.docs]\nenabled = false\n');
    expect(more).toEqual([]);
    const text = strFromU8(write?.content ?? new Uint8Array());
    expect(text).toContain('model = "c" # the one I like');
    expect(TOML.parse(text)).toMatchObject({
      mcp_servers: { docs: { command: 'npx', enabled: false } },
      projects: { 'C:\\work': { trust_level: 'trusted' } },
    });
    // One that cannot be read is put next to it.
    expect(merge('model = [')[0]?.path).toContain('config.toml.agentnomad-incoming-');
  });
});
