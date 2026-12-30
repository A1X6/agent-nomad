import { describe, expect, it } from 'vitest';

import {
  agentDriftReport,
  agentReportMarkdown,
  namesInDocs,
  reachesBackTo,
  releasesSince,
  schemaSettings,
  type AgentDriftInput,
} from '../scripts/drift/agent-drift.ts';
import { codexDriftSpec } from '../scripts/drift/codex-drift.ts';
import { opencodeDriftSpec } from '../scripts/drift/opencode-drift.ts';
import { CODEX_PATHS, OPENCODE_PATHS } from '../src/index.ts';

const OPENCODE = opencodeDriftSpec(OPENCODE_PATHS);
const CODEX = codexDriftSpec(CODEX_PATHS);
const DOCS =
  'Put it in `~/.config/opencode/agents/` or `.opencode/skills/x/SKILL.md`, or in ~/.config/opencode/cli.json. Not my.opencode/other or @x/.opencode/thing.';

const input = (changes: Partial<AgentDriftInput> = {}): AgentDriftInput => ({
  docs: DOCS,
  settings: OPENCODE.reviewedSettings,
  releases: [],
  latestVersion: '2.7.0',
  freshEntries: ['service.json', 'opencode.jsonc'],
  ...changes,
});

describe('the OpenCode drift check', () => {
  it('finds nothing when all is known', () => {
    const report = agentDriftReport(OPENCODE, input());
    expect(report.hasFindings).toBe(false);
    expect(agentReportMarkdown(OPENCODE, report)).toContain('No drift found.');
  });

  it('reads names right inside the two folders only', () => {
    expect(namesInDocs(DOCS, OPENCODE.docsNames)).toEqual(['agents', 'cli.json', 'skills']);
  });

  it('reports a new folder, a new file, a new setting and a dropped one', () => {
    const { config, cli } = OPENCODE_PATHS.reviewedSettings;
    const report = agentDriftReport(
      OPENCODE,
      input({
        docs: '~/.config/opencode/hooks/a.ts',
        freshEntries: ['identity.json'],
        settings: {
          'opencode.json': [...config, 'hooks'],
          'cli.json': cli.filter((key) => key !== 'theme'),
        },
      }),
    );
    expect(report).toMatchObject({
      hasFindings: true,
      unknownInDocs: ['hooks'],
      unknownInFreshInstall: ['identity.json'],
      newSettings: ['opencode.json: hooks'],
      goneSettings: ['cli.json: theme'],
    });
    const text = agentReportMarkdown(OPENCODE, report);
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
    expect(releasesSince(releases, '2.7.0', OPENCODE)).toEqual([
      { version: '2.8.0', lines: ['- Reads .opencode/hooks. Thanks @someone', '- Removed x'] },
    ]);
    const text = agentReportMarkdown(OPENCODE, agentDriftReport(OPENCODE, input({ releases })));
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

describe('the Codex drift check', () => {
  const codex = (changes: Partial<AgentDriftInput> = {}) =>
    agentDriftReport(CODEX, {
      docs: 'In ~/.codex/config.toml, $CODEX_HOME/themes, <repo>/.codex/hooks.json or ~/.codex/ci.config.toml.',
      settings: CODEX.reviewedSettings,
      releases: [],
      latestVersion: '0.180.0',
      freshEntries: ['goals_1.sqlite-wal', '.sandbox', 'config.toml', 'installation_id'],
      ...changes,
    });

  it('knows its files, its profiles and its state', () => {
    expect(codex().hasFindings).toBe(false);
  });

  it('reports a new place and a new setting', () => {
    const report = codex({
      docs: 'Put it in `~/.codex/workflows/a.md`.',
      freshEntries: ['brain'],
      settings: { 'config.toml': [...CODEX_PATHS.reviewedSettings, 'robots'] },
    });
    expect(report).toMatchObject({
      unknownInDocs: ['workflows'],
      unknownInFreshInstall: ['brain'],
      newSettings: ['config.toml: robots'],
    });
    expect(agentReportMarkdown(CODEX, report)).toContain('codex-paths.data.ts');
  });

  it('reads the notes of releases, not of previews nor the list of every change', () => {
    const releases = [
      { tag_name: 'rust-v0.182.0-alpha.3', body: '- Reads ~/.codex/x' },
      {
        tag_name: 'rust-v0.181.0',
        body: '## New Features\n- Hooks folders load from .codex/hooks. (#1)\n- Faster\n## Changelog\n- #1 Load .codex/hooks @someone',
      },
      { tag_name: 'rust-v0.180.0', body: '- old .codex' },
    ];
    expect(releasesSince(releases, '0.180.0', CODEX)).toEqual([
      { version: '0.181.0', lines: ['- Hooks folders load from .codex/hooks. (#1)'] },
    ]);
    expect(reachesBackTo(releases, '0.180.0', CODEX)).toBe(true);
    expect(reachesBackTo(releases.slice(0, 2), '0.180.0', CODEX)).toBe(false);
  });
});
