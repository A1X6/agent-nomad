import { describe, expect, it } from 'vitest';

import {
  docsNames,
  opencodeDriftReport,
  opencodeReportMarkdown,
  releasesSince,
  schemaSettings,
  type OpencodeDriftInput,
} from '../scripts/drift/opencode-drift.ts';
import { OPENCODE_PATHS } from '../src/index.ts';

const DOCS =
  'Put it in `~/.config/opencode/agents/` or `.opencode/skills/x/SKILL.md`, or in ~/.config/opencode/cli.json. Not my.opencode/other or @x/.opencode/thing.';

const input = (changes: Partial<OpencodeDriftInput> = {}): OpencodeDriftInput => ({
  paths: OPENCODE_PATHS,
  docs: DOCS,
  settings: OPENCODE_PATHS.reviewedSettings,
  releases: [],
  latestVersion: '2.7.0',
  freshEntries: ['service.json', 'opencode.jsonc'],
  ...changes,
});

describe('the OpenCode drift check', () => {
  it('finds nothing when all is known', () => {
    const report = opencodeDriftReport(input());
    expect(report.hasFindings).toBe(false);
    expect(opencodeReportMarkdown(report)).toContain('No drift found.');
  });

  it('reads names right inside the two folders only', () => {
    expect(docsNames(DOCS)).toEqual(['agents', 'cli.json', 'skills']);
  });

  it('reports a new folder, a new file, a new setting and a dropped one', () => {
    const { config, cli } = OPENCODE_PATHS.reviewedSettings;
    const report = opencodeDriftReport(
      input({
        docs: '~/.config/opencode/hooks/a.ts',
        freshEntries: ['identity.json'],
        settings: { config: [...config, 'hooks'], cli: cli.filter((key) => key !== 'theme') },
      }),
    );
    expect(report).toMatchObject({
      hasFindings: true,
      unknownInDocs: ['hooks'],
      unknownInFreshInstall: ['identity.json'],
      newSettings: ['opencode.json: hooks'],
      goneSettings: ['cli.json: theme'],
    });
    const text = opencodeReportMarkdown(report);
    expect(text).toContain('- `opencode.json: hooks`');
    expect(text).toContain('Set `reviewedVersion` to `2.7.0`');
  });

  it('takes upgrade notes and lines about files from newer releases, never pings anyone', () => {
    const releases = [
      { tag_name: 'v2.6.0', body: '### Upgrade notes\n- old' },
      {
        tag_name: 'v2.8.0',
        body: '### Core\n- Faster\n- Reads .opencode/hooks. Thanks @someone\n### Upgrade notes\n- Removed x\n### Desktop\n- Nicer',
      },
      { tag_name: 'cli-rs-v0.1.0-preview.9', body: '### Upgrade notes\n- other' },
      { tag_name: 'v2.10.0', body: null },
    ];
    expect(releasesSince(releases, '2.7.0')).toEqual([
      { version: '2.8.0', lines: ['- Reads .opencode/hooks. Thanks @someone', '- Removed x'] },
    ]);
    const text = opencodeReportMarkdown(opencodeDriftReport(input({ releases })));
    expect(text).toContain('### 2.8.0');
    expect(text).not.toContain('@someone');
  });

  it('reads the setting names of both forms of schema', () => {
    const properties = { $schema: {}, b: {}, a: {} };
    expect(schemaSettings({ properties })).toEqual(['a', 'b']);
    expect(schemaSettings({ $ref: '#/$defs/Cli', $defs: { Cli: { properties } } })).toEqual([
      'a',
      'b',
    ]);
    expect(schemaSettings({})).toEqual([]);
  });
});
