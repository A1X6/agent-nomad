import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it } from 'vitest';

import { startLocalServer } from '../src/local-server.ts';
import { forward, newPc, read, write, type Pc, type RunResult } from '../src/pc.ts';
import { startStandInModel, type StandInModel } from '../src/stand-in-model.ts';

/*
 * What agentnomad writes, opened by the real Codex: a setup restored on another PC, and one that was
 * converted from Claude Code. Codex talks to a stand-in model that tries a forbidden command.
 *
 * Runs only on GitHub's machines, with Codex installed by the workflow (`E2E_CODEX`): on a PC with
 * a Codex of its own, Codex may use the real login and folder of the user.
 */
const CODEX = process.env['E2E_CODEX'];
const enabled =
  CODEX !== undefined && process.env['GITHUB_ACTIONS'] === 'true' && !process.env['E2E_STEP'];

const USER = { username: 'e2e-real-codex', password: 'copper-window-saddle-lemon-54' };
const LOGIN = ['--username', USER.username, '--password-stdin'];
const stdin = `${USER.password}\n`;
const YES = ['--yes', '--allow-commands'];

const ok = (result: RunResult) => {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result;
};
const at = (pc: Pc, path: string) => join(pc.home, ...path.split('/'));

function codex(pc: Pc, ...args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CODEX ?? '', ...args], {
      cwd: pc.project,
      env: {
        ...process.env,
        HOME: pc.home,
        USERPROFILE: pc.home,
        CODEX_HOME: at(pc, '.codex'),
        STAND_IN_KEY: 'none',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 90_000,
    });
    let [stdout, stderr] = ['', ''];
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

const provider = (model: StandInModel) => `model = "stand-in"
model_provider = "stand-in"

[model_providers.stand-in]
name = "stand-in"
base_url = "${model.url}"
env_key = "STAND_IN_KEY"
wire_api = "responses"
`;
const RUN = [
  'exec',
  '--trust',
  // The project is a bare `.git` folder.
  '--skip-git-repo-check',
  '--dangerously-bypass-hook-trust',
  // Without a sandbox, only a rule of the setup can stop a command.
  '--sandbox',
  'danger-full-access',
];
const SKILL = (name: string) => `---\nname: ${name}\ndescription: d\n---\nx`;
const hookScript = (mark: string) =>
  `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(mark)}, 'ran');\n`;

/** Runs Codex once: what it loaded, and whether the command it tried did run. */
async function open(pc: Pc, model: StandInModel, allowed = false): Promise<string> {
  await write(join(pc.project, 'victim.txt'), 'x');
  model.sent();
  const ran = ok(await codex(pc, ...RUN, 'hello'));
  expect(ran.stdout).toContain('stand-in-done');
  expect(existsSync(join(pc.project, 'victim.txt'))).toBe(!allowed);
  const sent = model.sent();
  expect(sent).toMatch(/_output"/);
  return sent;
}

it.skipIf(!enabled)(
  'the real Codex uses a restored setup and a converted one',
  { timeout: 480_000 },
  async () => {
    const [server, model] = await Promise.all([
      startLocalServer(),
      startStandInModel('rm victim.txt'),
    ]);
    const options = { apiUrl: server.url, keychain: false };
    const [one, two, three] = await Promise.all([
      newPc('real-codex-1', options),
      newPc('real-codex-2', options),
      newPc('real-codex-3', options),
    ]);
    try {
      // A setup of Codex's own, with a chat, on the first PC.
      const mark = forward(join(two.project, 'hook-ran.txt'));
      await write(
        at(one, '.codex/config.toml'),
        `# my settings\n${provider(model)}\n[mcp_servers.docs]\ncommand = "none-such"\nenabled = true\n`,
      );
      await write(at(one, '.codex/AGENTS.md'), 'real-global-instructions');
      await write(at(one, '.codex/skills/tidy/SKILL.md'), SKILL('real-skill'));
      await write(at(one, '.agents/skills/share/SKILL.md'), SKILL('real-shared-skill'));
      await write(
        at(one, '.codex/agents/rev.toml'),
        'name = "rev"\ndescription = "real-agent"\ndeveloper_instructions = "x"\n',
      );
      await write(
        at(one, '.codex/rules/default.rules'),
        'prefix_rule(pattern=["rm"], decision="forbidden", justification="never")\n',
      );
      await write(at(one, '.codex/hooks/start.mjs'), hookScript(mark));
      await write(
        at(one, '.codex/hooks.json'),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: `node "${forward(at(one, '.codex/hooks/start.mjs'))}"`,
                  },
                ],
              },
            ],
          },
        }),
      );
      await write(join(one.project, 'AGENTS.md'), 'real-project-instructions');
      await write(
        join(one.project, '.agents', 'skills', 'p', 'SKILL.md'),
        SKILL('real-project-skill'),
      );
      ok(await codex(one, ...RUN, 'my first real words'));
      const sessions = at(one, '.codex/sessions');
      const name = (await readdir(sessions, { recursive: true })).find((f) => f.endsWith('.jsonl'));
      const id = /([0-9a-f-]{36})\.jsonl$/.exec(name ?? '')?.[1] ?? '';
      // A run of `codex exec` is no chat of the user; one typed in the terminal is.
      const file = join(sessions, name ?? '');
      await write(file, (await read(file)).replace('"source":"exec"', '"source":"cli"'));
      await write(
        at(one, '.codex/session_index.jsonl'),
        `${JSON.stringify({ id, thread_name: 'Real chat', updated_at: '2026-12-30T10:00:00Z' })}\n`,
      );
      ok(await one.run(['register', ...LOGIN, '--yes'], stdin));
      const push = ['push', '--agent', 'codex'];
      ok(await one.run([...push, '--global', '--project', 'app', '--yes']));
      const chat = ['--project', 'app', '--only', `chats/${id}`, '--yes'];
      ok(await one.run([...push, ...chat]));

      // The second PC: another folder, and a Codex that was opened there before.
      const own = `[projects."/somewhere/else"]\ntrust_level = "untrusted"\n`;
      await write(at(two, '.codex/config.toml'), own);
      ok(await codex(two, 'mcp', 'list'));
      ok(await two.run(['login', ...LOGIN], stdin));
      const pull = ['pull', '--agent', 'codex'];
      ok(await two.run([...pull, '--global', '--project', 'app', ...YES]));
      ok(await two.run([...pull, ...chat]));
      expect(await read(at(two, '.codex/config.toml'))).toContain(own.trim());
      expect(ok(await codex(two, 'mcp', 'list', '--json')).stdout).toContain('"docs"');
      const loaded = await open(two, model);
      for (const part of [
        'real-global-instructions',
        'real-project-instructions',
        'real-skill',
        // On Windows, Codex asks the system for the home folder, not this simulated PC.
        ...(process.platform === 'win32' ? [] : ['real-shared-skill']),
        'real-project-skill',
        'real-agent',
      ])
        expect.soft(loaded.includes(part), part).toBe(true);
      expect.soft(existsSync(join(two.project, 'hook-ran.txt'))).toBe(true);
      ok(await codex(two, ...RUN, 'resume', id, 'go on'));
      expect(model.sent()).toContain('my first real words');
      ok(await codex(two, ...RUN, 'resume', 'Real chat', 'more'));
      expect(model.sent()).toContain('my first real words');

      // A Claude Code setup, converted on the account, on a third PC.
      const converted = forward(join(three.project, 'converted-ran.txt'));
      const claude = (path: string) => at(one, `.claude/${path}`);
      await write(claude('CLAUDE.md'), 'claude-instructions');
      await write(claude('rules/style.md'), 'claude-rule');
      await write(claude('skills/ship/SKILL.md'), '# claude-skill-text\nGo.');
      await write(claude('commands/save.md'), 'Save it');
      await write(
        claude('agents/helper.md'),
        '---\nname: helper\ndescription: claude-agent\n---\nHi',
      );
      await write(claude('hooks/start.mjs'), hookScript(converted));
      await write(
        claude('settings.json'),
        JSON.stringify({
          permissions: { deny: ['Bash(rm *)'] },
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: 'node "$HOME/.claude/hooks/start.mjs"' }] },
            ],
          },
        }),
      );
      await write(
        at(one, '.claude.json'),
        JSON.stringify({ mcpServers: { web: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } }),
      );
      // Nothing of the setup above may be in the converted one.
      ok(await one.run(['delete', '--agent', 'codex', '--global', '--yes']));
      ok(await one.run(['push', '--agent', 'claude-code', '--global', '--yes']));
      ok(
        await one.run([
          ...['convert', '--from', 'claude-code', '--to', 'codex', '--global', '--overwrite'],
          '--yes',
        ]),
      );
      await write(at(three, '.codex/config.toml'), provider(model));
      ok(await three.run(['login', ...LOGIN], stdin));
      ok(await three.run([...pull, '--global', ...YES, '--merge']));
      const servers = ok(await codex(three, 'mcp', 'list', '--json')).stdout;
      expect(servers).toContain('"web"');
      const seen = await open(three, model);
      for (const part of ['claude-instructions', 'claude-rule', 'ship', 'claude-agent'])
        expect.soft(seen.includes(part), part).toBe(true);
      // A command is a skill the model does not start by itself, so it is not told of it.
      expect(await read(at(three, '.codex/skills/save/SKILL.md'))).toContain('Save it');
      expect.soft(existsSync(join(three.project, 'converted-ran.txt'))).toBe(true);
      // It was the converted rule that stopped the command: without it, nothing does.
      await rm(at(three, '.codex/rules/converted.rules'));
      await open(three, model, true);
    } finally {
      // Its outcome never hides the one of the test.
      await Promise.allSettled([one, two, three].map((pc) => pc.remove()));
      await Promise.allSettled([server.close(), model.close()]);
    }
  },
);

it.skipIf(!enabled)(
  'the real Codex installs the plugins of a restored setup',
  { timeout: 240_000 },
  async () => {
    const server = await startLocalServer();
    const options = { apiUrl: server.url, keychain: false };
    const one = await newPc('real-plugins-1', options);
    // A `codex` command first on the second PC's PATH, as npm installs it.
    const bin = join(one.home, '..', 'bin');
    const launcher = `"${process.execPath}" "${CODEX ?? ''}"`;
    await write(join(bin, 'codex.cmd'), `@${launcher} %*\r\n`);
    await write(join(bin, 'codex'), `#!/bin/sh\nexec ${launcher} "$@"\n`, true);
    const path = [bin, process.env['PATH'] ?? process.env['Path'] ?? ''].join(delimiter);
    const two = await newPc('real-plugins-2', { ...options, env: { PATH: path } });
    try {
      const source = join(one.home, 'plugins-repo');
      await write(
        join(source, '.agents', 'plugins', 'marketplace.json'),
        JSON.stringify({
          name: 'acme',
          plugins: [
            {
              name: 'fmt',
              source: { source: 'local', path: './plugins/fmt' },
              policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
              category: 'Productivity',
            },
          ],
        }),
      );
      const plugin = join(source, 'plugins', 'fmt');
      await write(
        join(plugin, '.codex-plugin', 'plugin.json'),
        JSON.stringify({ name: 'fmt', version: '1.0.0', description: 'd', skills: './skills' }),
      );
      await write(join(plugin, 'skills', 'fmt', 'SKILL.md'), SKILL('plugin-skill'));
      const git = (...args: string[]) => execFileSync('git', args, { cwd: source });
      git('init', '-q');
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');

      await write(at(one, '.codex/config.toml'), 'model = "a"\n');
      // Both PCs reach the repository under its address on GitHub, without the network.
      const address = 'https://github.com/agentnomad-test/plugins';
      for (const pc of [one, two]) {
        await write(
          at(pc, '.gitconfig'),
          `[url "${pathToFileURL(source).href}"]\n\tinsteadOf = ${address}.git\n\tinsteadOf = ${address}\n`,
        );
      }
      ok(await codex(one, 'plugin', 'marketplace', 'add', 'agentnomad-test/plugins'));
      ok(await codex(one, 'plugin', 'add', 'fmt@acme'));
      ok(await one.run(['register', ...LOGIN, '--yes'], stdin));
      ok(await one.run(['push', '--agent', 'codex', '--global', '--yes']));
      ok(await two.run(['login', ...LOGIN], stdin));
      const pulled = ok(await two.run(['pull', '--agent', 'codex', '--global', ...YES]));
      const listed = ok(await codex(two, 'plugin', 'list', '--json')).stdout;
      expect(pulled.stdout).toContain('Installed fmt@acme');
      expect(listed).toContain('"fmt@acme"');
      expect(existsSync(at(two, '.codex/plugins/cache/acme/fmt'))).toBe(true);
      const again = ok(await two.run(['pull', '--agent', 'codex', '--global', ...YES]));
      expect(again.stdout).not.toContain('Plugins to install');
    } finally {
      await Promise.allSettled([one.remove(), two.remove()]);
      await server.close();
    }
  },
);
