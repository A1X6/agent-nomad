import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { collected, recordingReporter, scriptedPrompter, useTempDir } from './fakes.ts';
import { planPlugins } from '../src/index.ts';

/* Installing the plugins a pulled Codex setup uses, with a stand-in for the `codex` command. */

let root: string;
useTempDir('agentnomad-codex-plugins-', (dir) => (root = dir));

const CONFIG = `[plugins."fmt@acme"]
enabled = true
[plugins."off@acme"]
enabled = false
[plugins."here@acme"]
enabled = true
[plugins."mail@openai-curated"]
enabled = true
[plugins."--evil@acme"]
enabled = true
[marketplaces.acme]
source_type = "git"
source = "https://github.com/acme/plugins.git"
ref = "main"
[marketplaces.unused]
source = "acme/unused"
`;

async function plan({
  answers = [] as unknown[],
  config = CONFIG,
  yes = false,
  allow = false,
  installed = true,
  fail = '',
} = {}) {
  await mkdir(join(root, 'plugins', 'cache', 'acme', 'here'), { recursive: true });
  const { reporter, lines } = recordingReporter();
  const { prompter, left } = scriptedPrompter(answers);
  const ran: string[] = [];
  const summary: string[] = [];
  const install = await planPlugins(
    {
      files: [collected('config.toml', config)],
      target: { kind: 'global' },
      prompter,
      reporter,
      assumeYes: yes,
      allowCommands: allow,
    },
    {
      baseDir: root,
      platform: process.platform,
      cli: () =>
        Promise.resolve(
          installed
            ? {
                run: (args) => {
                  ran.push(args.join(' '));
                  const failed = fail !== '' && args.includes(fail);
                  return Promise.resolve({
                    exitCode: failed ? 1 : 0,
                    stdout: '',
                    stderr: 'WARNING: no aliases\nError: not found in the marketplace\n',
                  });
                },
              }
            : null,
        ),
    },
    summary,
  );
  expect(ran).toEqual([]);
  await install({ reporter });
  expect(left).toEqual([]);
  return { ran, summary, text: lines.join('\n') };
}

describe('the plugins of a pulled Codex setup', () => {
  it('are installed after a yes, with their source; one that is here or turned off is not', async () => {
    const { ran, summary, text } = await plan({ answers: [true] });
    expect(ran).toEqual([
      'plugin marketplace add https://github.com/acme/plugins.git --ref main',
      'plugin add fmt@acme',
      'plugin add mail@openai-curated',
    ]);
    expect(summary).toEqual(['plugins to install: fmt@acme, mail@openai-curated']);
    expect(text).toContain('Installed fmt@acme, mail@openai-curated.');
  });

  it('are never installed by --yes alone, nor after a no', async () => {
    expect((await plan({ answers: [false] })).ran).toEqual([]);
    const { ran, text } = await plan({ yes: true });
    expect(ran).toEqual([]);
    expect(text).toContain('--allow-commands');
    expect((await plan({ yes: true, allow: true })).ran).toHaveLength(3);
  });

  it('say why one was not installed, and how to do it without Codex here', async () => {
    const { text } = await plan({ answers: [true], fail: 'fmt@acme' });
    expect(text).toContain('fmt@acme: Error: not found in the marketplace');
    expect(text).toContain('Installed mail@openai-curated.');
    const without = await plan({ installed: false });
    expect(without.text).toContain('codex plugin add fmt@acme');
  });

  it('a source that would read as an option is never passed on', async () => {
    const { ran } = await plan({
      answers: [true],
      config: '[plugins."a@b"]\nenabled = true\n[marketplaces.b]\nsource = "--config=x"\n',
    });
    expect(ran).toEqual(['plugin add a@b']);
  });
});
