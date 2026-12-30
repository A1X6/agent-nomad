import { join } from 'node:path';

import { expect } from 'vitest';

import { expectNoLeaks, secretsOf } from './leaks.ts';
import type { LocalServer } from './local-server.ts';
import { forward, isExecutable, newPc, read, write, type Pc, type RunResult } from './pc.ts';

/*
 * An OpenCode setup in the cross-OS chain: every place its docs name (its folders, version 1's
 * folder names, shared skills, and the documents, prompts, skill and plugin folders its settings
 * point to) goes to another OS and back, with this PC's own paths each time.
 */
const USER = { username: 'e2e-opencode-chain', password: 'saffron-anchor-pebble-violin-41' };
const LOGIN = ['--username', USER.username, '--password-stdin'];
const stdin = `${USER.password}\n`;
const posix = process.platform !== 'win32';

const config = (pc: Pc, ...parts: string[]) => join(pc.home, '.config', 'opencode', ...parts);
const SCRIPT = '#!/bin/sh\necho ok\n';

/** The settings with this PC's home folder in an absolute path; the comment must survive. */
const settings = (home: string) => `{
  // chain-comment
  "instructions": ["~/rules/*.md"],
  "skills": ["~/shared/oc-skills"],
  "plugins": ["./beside", "${home}/dev/plug"],
  "agents": { "lead": { "system": "{file:./prompts/lead.md}" } },
  "mcp": { "servers": { "db": { "type": "local", "command": ["db", "${home}/data"] } } },
}
`;

/** Every other file, from the home folder or the project, with its text. */
const HOME_FILES: Readonly<Record<string, string>> = {
  '.config/opencode/AGENTS.md': 'chain-global-rules ünïcode ✓\n',
  '.config/opencode/cli.json': '{"mouse":false}',
  '.config/opencode/agents/team/reviewer.md': 'chain-agent',
  '.config/opencode/command/old.md': 'chain-old-command',
  '.config/opencode/skills/flat.md': 'chain-flat-skill',
  '.config/opencode/skills/deploy/run.sh': SCRIPT,
  '.config/opencode/plugins/single.ts': 'export const chain = 1;',
  '.config/opencode/themes/ocean.json': '{}',
  '.config/opencode/prompts/lead.md': 'chain-prompt',
  '.config/opencode/beside/index.ts': 'export const beside = 1;',
  '.agents/skills/tidy/SKILL.md': 'chain-shared-skill',
  'shared/oc-skills/named/SKILL.md': 'chain-named-skill',
  'shared/oc-skills/named/run.sh': SCRIPT,
  'dev/plug/index.ts': 'export const plug = 1;',
  'rules/one.md': 'chain-rule',
};
const PROJECT_FILES: Readonly<Record<string, string>> = {
  'AGENTS.md': 'chain-project-rules',
  'opencode.json': '{"instructions":["docs/guide/*.md"],"skills":["./team"]}',
  'docs/guide/a.md': 'chain-guide',
  'team/ship/SKILL.md': 'chain-team-skill',
  '.agents/skills/local/SKILL.md': 'chain-project-shared',
  '.opencode/opencode.jsonc': '{ /* near */ "plugins": ["./near"], }',
  '.opencode/near/index.ts': 'export const near = 1;',
  '.opencode/commands/ship.md': 'chain-command',
};

/** What must never be readable on its way to the server. */
const READABLE = [...Object.values(HOME_FILES), ...Object.values(PROJECT_FILES)].filter((text) =>
  text.startsWith('chain-'),
);

const ok = (result: RunResult): RunResult => {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};
const at = (folder: string, path: string) => join(folder, ...path.split('/'));
const PULL = ['pull', '--agent', 'opencode', '--global', '--project', 'chain', '--yes'];

async function expectSetup(pc: Pc, rules: string): Promise<void> {
  // Pull writes this PC's home folder with forward slashes, which JSON needs no escapes for.
  expect(await read(config(pc, 'opencode.jsonc'))).toBe(settings(forward(pc.home)));
  for (const [path, text] of Object.entries(HOME_FILES)) {
    const expected = path.endsWith('AGENTS.md') ? rules : text;
    expect(await read(at(pc.home, path)), path).toBe(expected);
    if (posix && path.endsWith('.sh')) expect(await isExecutable(at(pc.home, path))).toBe(true);
  }
  for (const [path, text] of Object.entries(PROJECT_FILES)) {
    expect(await read(at(pc.project, path)), path).toBe(text);
  }
  await expect(read(config(pc, 'service.json'))).rejects.toThrow('ENOENT');
}

const RULES = HOME_FILES['.config/opencode/AGENTS.md'] ?? '';
const EDITED = `${RULES}chain-edited-elsewhere\n`;

async function onPc(
  name: string,
  server: LocalServer,
  signIn: readonly string[],
  use: (pc: Pc) => Promise<void>,
): Promise<void> {
  const pc = await newPc(name, { apiUrl: server.url, keychain: false });
  try {
    ok(await pc.run(signIn, stdin));
    const secrets = await secretsOf(USER, pc);
    await use(pc);
    expectNoLeaks(server, secrets, READABLE);
  } finally {
    await pc.remove();
  }
}

/** Step 1: a setup with everything is saved, with nothing left out but the password file. */
export const opencodeFirstPc = ({ server }: { readonly server: LocalServer }) =>
  onPc('opencode-first', server, ['register', ...LOGIN, '--yes'], async (pc) => {
    await write(config(pc, 'opencode.jsonc'), settings(forward(pc.home)));
    for (const [path, text] of Object.entries(HOME_FILES)) {
      await write(at(pc.home, path), text, path.endsWith('.sh'));
    }
    for (const [path, text] of Object.entries(PROJECT_FILES)) {
      await write(at(pc.project, path), text);
    }
    await write(config(pc, 'service.json'), '{"password":"chain-service-password"}');
    const push = ['push', '--agent', 'opencode', '--global', '--project', 'chain', '--yes'];
    const pushed = ok(await pc.run(push));
    expect(`${pushed.stdout}${pushed.stderr}`).not.toContain('left out');
  });

/** Step 2, another OS: everything is there with this PC's paths; an edit is saved. */
export const opencodeSecondPc = ({ server }: { readonly server: LocalServer }) =>
  onPc('opencode-second', server, ['login', ...LOGIN], async (pc) => {
    ok(await pc.run([...PULL, '--allow-commands']));
    await expectSetup(pc, RULES);
    const again = ok(await pc.run([...PULL, '--allow-commands', '--merge']));
    expect(again.stdout).toContain('0 written');
    await write(config(pc, 'AGENTS.md'), EDITED);
    const pushed = ok(await pc.run(['push', '--agent', 'opencode', '--global', '--yes']));
    expect(`${pushed.stdout}${pushed.stderr}`).not.toContain('left out');
  });

/** Step 3, the first OS again: the same setup with the edit; the account leaves nothing behind. */
export const opencodeThirdPc = ({ server }: { readonly server: LocalServer }) =>
  onPc('opencode-third', server, ['login', ...LOGIN], async (pc) => {
    ok(await pc.run([...PULL, '--allow-commands']));
    await expectSetup(pc, EDITED);
    ok(await pc.run(['account', 'delete', ...LOGIN, '--yes'], stdin));
  });
