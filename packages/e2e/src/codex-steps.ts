import { join } from 'node:path';

import { expect } from 'vitest';

import { expectNoLeaks, secretsOf } from './leaks.ts';
import type { LocalServer } from './local-server.ts';
import { forward, isExecutable, newPc, read, write, type Pc, type RunResult } from './pc.ts';

/*
 * A Codex setup in the cross-OS chain: every place its docs name goes to another OS and back, with
 * this PC's own paths each time, beside the settings that belong to each PC. A chat goes on in the
 * folder of the PC it is on. Codex itself is not needed, so it is never started.
 */
const USER = { username: 'e2e-codex-chain', password: 'marble-trumpet-canyon-ribbon-26' };
const LOGIN = ['--username', USER.username, '--password-stdin'];
const stdin = `${USER.password}\n`;
const posix = process.platform !== 'win32';

const codex = (pc: Pc, ...parts: string[]) => join(pc.home, '.codex', ...parts);
const SCRIPT = '#!/bin/sh\necho ok\n';

/** The settings with this PC's home folder in absolute paths; the comments must survive. */
const settings = (home: string) => `# chain-comment
model = "gpt-6.2-sol" # chain-model
notify = ["node", "${home}/.codex/notify.mjs"]
model_instructions_file = "~/texts/base.md"

[mcp_servers.db]
command = "db"
args = ["${home}/data"] # chain-args

[mcp_servers.docs]
url = "https://docs.example/mcp"
bearer_token_env_var = "CHAIN_DOCS_KEY"
`;

/** What each PC's own Codex wrote there: it stays on that PC. */
const own = (pc: Pc) => `
[projects.'${pc.project}']
trust_level = "trusted"

[notice]
hide_full_access_warning = true
`;

/** Every other file, from the home folder or the project, with its text. */
const HOME_FILES: Readonly<Record<string, string>> = {
  '.codex/AGENTS.md': 'chain-global-rules ünïcode ✓\n',
  '.codex/review.config.toml': 'model = "b" # chain-profile\n',
  '.codex/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"a"}]}]}}',
  '.codex/hooks/stop.sh': SCRIPT,
  '.codex/notify.mjs': '// chain-notify',
  '.codex/agents/team/reviewer.toml': 'name = "chain-agent"',
  '.codex/rules/default.rules': 'prefix_rule(pattern=["rm"], decision="forbidden")',
  '.codex/prompts/old.md': 'chain-prompt',
  '.codex/skills/deploy/SKILL.md': 'chain-skill',
  '.codex/skills/deploy/run.sh': SCRIPT,
  '.codex/themes/ocean.tmTheme': '<plist/>',
  '.codex/plugins/mine/index.js': '// chain-plugin',
  '.agents/plugins/marketplace.json':
    '{"plugins":[{"name":"mine","source":{"source":"local","path":"./.codex/plugins/mine"}}]}',
  '.agents/skills/tidy/SKILL.md': 'chain-shared-skill',
  'texts/base.md': 'chain-base',
};
const PROJECT_FILES: Readonly<Record<string, string>> = {
  'AGENTS.md': 'chain-project-rules',
  'AGENTS.override.md': 'chain-project-override',
  '.worktreeinclude': '.env.chain\n',
  '.codex/config.toml': 'model = "c" # chain-near\n',
  '.codex/agents/helper.toml': 'name = "chain-helper"',
  '.agents/skills/local/SKILL.md': 'chain-project-shared',
};
/** Never saved, wherever they are. */
const NEVER: Readonly<Record<string, string>> = {
  '.codex/auth.json': '{"tokens":"chain-login"}',
  '.codex/.env': 'CHAIN_DOCS_KEY=chain-key\n',
  '.codex/history.jsonl': 'chain-history\n',
  '.codex/skills/.system/x/SKILL.md': 'chain-system-skill',
};

const CHAT = '01a2c7f4-f38d-7960-a98d-a2de5eb54c70';
const CHAT_FILE = ['sessions', '2026', '12', '30', `rollout-2026-12-30T19-17-28-${CHAT}.jsonl`];
const chatLine = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: '2026-12-30T17:17:28.849Z', type, payload })}\n`;
const chat = (pc: Pc) =>
  chatLine('session_meta', { id: CHAT, cwd: pc.project, source: 'cli' }) +
  chatLine('event_msg', {
    type: 'item_completed',
    item: { type: 'UserMessage', content: [{ type: 'text', text: 'chain-chat-words' }] },
  });

/** What must never be readable on its way to the server. */
const READABLE = [
  ...Object.values(HOME_FILES),
  ...Object.values(PROJECT_FILES),
  'chain-login',
  'chain-key',
  'chain-history',
  'chain-chat-words',
].filter((text) => text.startsWith('chain-'));

const ok = (result: RunResult): RunResult => {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};
const at = (folder: string, path: string) => join(folder, ...path.split('/'));
const PULL = ['pull', '--agent', 'codex', '--global', '--project', 'chain', '--yes'];
const CHATS = ['--agent', 'codex', '--project', 'chain', '--only', `chats/${CHAT}`, '--yes'];

async function expectSetup(pc: Pc, rules: string): Promise<void> {
  const config = await read(codex(pc, 'config.toml'));
  for (const line of settings(forward(pc.home)).split('\n')) expect(config).toContain(line);
  // This PC's own folder is trusted still, and no other one.
  expect(config).toContain(`[projects.'${pc.project}']`);
  expect(config.match(/trust_level/g)).toHaveLength(1);
  for (const [path, text] of Object.entries(HOME_FILES)) {
    const expected = path === '.codex/AGENTS.md' ? rules : text;
    expect(await read(at(pc.home, path)), path).toBe(expected);
    if (posix && path.endsWith('.sh')) expect(await isExecutable(at(pc.home, path))).toBe(true);
  }
  for (const [path, text] of Object.entries(PROJECT_FILES)) {
    expect(await read(at(pc.project, path)), path).toBe(text);
  }
  for (const path of Object.keys(NEVER)) {
    await expect(read(at(pc.home, path))).rejects.toThrow('ENOENT');
  }
  expect(await read(codex(pc, ...CHAT_FILE))).toBe(chat(pc));
}

const RULES = HOME_FILES['.codex/AGENTS.md'] ?? '';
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

/** Pulls everything onto a PC whose Codex was opened before, and compares it. */
async function pullAll(pc: Pc, rules: string): Promise<void> {
  await write(codex(pc, 'config.toml'), own(pc));
  ok(await pc.run([...PULL, '--allow-commands']));
  ok(await pc.run(['pull', ...CHATS]));
  await expectSetup(pc, rules);
}

/** Step 1: a setup with everything is saved, and one chat. */
export const codexFirstPc = ({ server }: { readonly server: LocalServer }) =>
  onPc('codex-first', server, ['register', ...LOGIN, '--yes'], async (pc) => {
    await write(codex(pc, 'config.toml'), settings(forward(pc.home)) + own(pc));
    for (const [path, text] of Object.entries({ ...HOME_FILES, ...NEVER })) {
      await write(at(pc.home, path), text, path.endsWith('.sh'));
    }
    for (const [path, text] of Object.entries(PROJECT_FILES)) {
      await write(at(pc.project, path), text);
    }
    await write(codex(pc, ...CHAT_FILE), chat(pc));
    const push = ['push', '--agent', 'codex', '--global', '--project', 'chain', '--yes'];
    const pushed = ok(await pc.run(push));
    expect(`${pushed.stdout}${pushed.stderr}`).not.toContain('left out');
    ok(await pc.run(['push', ...CHATS]));
  });

/** Step 2, another OS: everything is there with this PC's paths; an edit is saved. */
export const codexSecondPc = ({ server }: { readonly server: LocalServer }) =>
  onPc('codex-second', server, ['login', ...LOGIN], async (pc) => {
    await pullAll(pc, RULES);
    const again = ok(await pc.run([...PULL, '--allow-commands', '--merge']));
    expect(again.stdout).toContain('0 written');
    await write(codex(pc, 'AGENTS.md'), EDITED);
    ok(await pc.run(['push', '--agent', 'codex', '--global', '--yes']));
  });

/** Step 3, the first OS again: the same setup with the edit; the account leaves nothing behind. */
export const codexThirdPc = ({ server }: { readonly server: LocalServer }) =>
  onPc('codex-third', server, ['login', ...LOGIN], async (pc) => {
    await pullAll(pc, EDITED);
    ok(await pc.run(['account', 'delete', ...LOGIN, '--yes'], stdin));
  });
