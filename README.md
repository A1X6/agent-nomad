# agentnomad

[![npm](https://img.shields.io/npm/v/agentnomad)](https://www.npmjs.com/package/agentnomad)
[![CI](https://github.com/A1X6/agent-nomad/actions/workflows/ci.yml/badge.svg)](https://github.com/A1X6/agent-nomad/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Move your Claude Code, Codex or OpenCode setup to a new PC with one command.** Save your settings,
instructions, skills, subagents, commands, hooks, MCP servers and plugins from one machine
and restore them on another, on macOS, Linux and Windows. It is encrypted on your PC first:
the server can never read it.

<p align="center">
  <img src="docs/images/demo.gif" alt="agentnomad push on a Mac, the encrypted setup the server stores, and agentnomad pull on Windows with the home paths rewritten" width="800">
</p>

```sh
npm install -g agentnomad   # needs Node.js 22.13 or newer

# On your laptop
agentnomad register
agentnomad push

# On any other PC
agentnomad login
agentnomad pull
```

> **Works with:** Claude Code, Codex and OpenCode 2. More agents are next: see the [roadmap](#roadmap).

> **Feedback welcome!** Tried it? Tell me what broke or what you missed in
> [Issues](https://github.com/A1X6/agent-nomad/issues/new/choose), or ask and share ideas in
> [Discussions](https://github.com/A1X6/agent-nomad/discussions).

## See it work

**Push** on the PC that has your setup: it is collected, encrypted on the PC and uploaded.

![agentnomad push --global --yes: "Saved the Claude Code global setup: 8 files, 474 B (revision 1)."](docs/images/push.webp)

**Pull** on any other PC, here Windows: anything that would run programs is listed first,
then the setup is restored with this PC's paths.

![agentnomad pull --global --merge --yes --allow-commands on PowerShell: the new hook and its script are listed, then "Restored the Claude Code global setup: 8 written (revision 1)."](docs/images/pull.webp)

Every command, with `agentnomad --help`:

![The agentnomad --help output: register, login, logout, push, pull, list, agents, status, delete, account and env.](docs/images/help.webp)

## Why

Rebuilding an agent setup by hand on every new machine is slow, and copying folders breaks:
paths differ between PCs and operating systems, secrets leak, and machine state (logins,
caches) comes along. agentnomad copies exactly the setup, rewrites paths for the
new PC, and shows you anything that would run programs before writing it.

## Features

- **Global and per-project setups.** Your `~/.claude` setup, and each project's
  `CLAUDE.md`, `.mcp.json` and `.claude/` folder, saved and restored separately.
- **Zero-knowledge.** Encrypted on your PC with a key derived from your password
  (Argon2id, XChaCha20-Poly1305). The server stores ciphertext only; even project names are
  hidden. There is no password recovery, which is what keeps it that way.
- **Everything, or just one thing.** Save or restore the whole setup, or choose from a list:
  one skill, one MCP server, one plugin, one setting. Adding or removing one leaves the rest of
  the saved copy as it is.
- **More than one agent.** Claude Code, Codex and OpenCode are saved side by side on one account;
  push and pull ask which, or name them with `--agent claude-code,codex`.
- **Switch agents without starting over.** `agentnomad convert` turns the setup of one agent
  into another's, between any two of the three, on your account: instructions, skills, commands,
  subagents, MCP servers, permissions and hooks. It names everything it cannot carry over.
- **Works across operating systems.** Home paths are rewritten for the other PC, line
  endings and permissions are fixed per OS, and hooks that only run on the other OS are
  flagged.
- **Safe restores.** Identical files are left alone; different ones are merged, overwritten
  with a backup, or skipped: you choose, per file or for all. Pull never deletes files.
- **Nothing runs unseen.** Everything new or changed that Claude Code would run is listed and
  confirmed before it is written: hooks, plugins, the status line, MCP servers, settings that run a
  command (such as `apiKeyHelper`), the scripts they run, and skills, commands or subagents
  with commands that run by themselves or tools they may use without asking. Commands written in a skill as instructions are never
  flagged.
- **Plugins reinstalled, not copied,** with Claude Code's own `claude plugin` commands.
- **Past chats, when you pick them.** Take single Claude Code chats to another PC and go on with
  `claude --resume`, also when the project is in another folder there. Never saved unless you
  pick them.
- **Opt-in memory and secrets.** Include Claude's memory, and save environment variable
  values (such as API keys for MCP servers) inside the encrypted setup.
- **Your claude.ai skills too.** A copy of the skills you made on claude.ai is saved and
  added as local skills on a PC that uses another claude.ai account, or none, unless you say
  no (`--no-account-skills`). Anthropic's are never saved, and neither are your
  organization's when Claude Code's files tell them apart; push names any skill it leaves
  out, and says when it cannot tell. Pull reviews a skill that is a plugin or mod like any
  plugin before writing it.
- **And your claude.ai plugins.** A copy of the plugins you uploaded to claude.ai is saved
  and added as local plugins in `~/.claude/skills/` on a PC that uses another claude.ai
  account, or none, unless you say no (`--no-account-plugins`). Plugins from claude.ai's
  directory or your organization, and ones claude.ai installs by itself, are never saved;
  push names each one it leaves out, and pull reviews each plugin before writing it.
- **Plugin data too (opt-in).** Save what your plugins and mods keep between sessions, such
  as a mod's saved choices, for the plugins the setup puts back; data a removed plugin left
  behind is never saved. Pull puts it back once the plugin is installed. It is left out
  unless you say yes, as it can be large and private. Installed dependencies (`node_modules`)
  and files that can run are never saved or put back, as plugins run them.
- **Scriptable.** Every command runs from a script or CI with flags and clear exit codes.

## Install

agentnomad needs [Node.js](https://nodejs.org) 22.13 or newer.

```sh
npm install -g agentnomad
```

Or run it without installing:

```sh
npx agentnomad pull
```

Every release is built and published by GitHub Actions with
[npm provenance](https://docs.npmjs.com/generating-provenance-statements), so you can check
that the package was built from this repository: `npm audit signatures`.

## Quick start

**1. On the PC that has your setup:**

```sh
agentnomad register   # choose a username and a strong password (no recovery!)
agentnomad push       # pick agents and scopes: global setup, this project, or both
```

Run `agentnomad push` inside a project folder to save that project's setup too. The first
time, you name the project; other PCs pick it by that name.

**2. On another PC:**

```sh
agentnomad login
agentnomad pull       # restores the global setup, or a project into the current folder
```

**3. Later:** run `push` after changing your setup and `pull` on the other PCs.
`agentnomad status` tells you whether this PC is up to date.

### Choose single things

Push and pull ask "Everything" or "Let me choose". The list has seven groups; tick a group's name
to take all of it, or single things in it:

| Group (`name`)                 | Things in it                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| **Basics** (`basics`)          | `CLAUDE.md`, each rule, each setting, keyboard shortcuts, the `/loop` prompt, hooks and status line (one, with their scripts) |
| **Skills & agents** (`skills`) | Each skill, agent, command and workflow                                                                                       |
| **Plugins & mods** (`plugins`) | Each plugin with its on/off setting, each mod in `skills/`, each local marketplace                                            |
| **Look & style** (`look`)      | The theme and other look settings, each custom theme and output style                                                         |
| **Tools** (`tools`)            | Each MCP server                                                                                                               |
| **Private** (`private`)        | Memory, saved environment values, plugin data; never ticked for you the first time                                            |
| **Chats** (`chats`)            | Each past chat, and the prompts you typed; never ticked for you, and never part of "Everything"                               |

- **Add or update one thing:** tick it on push. Ticks show what the saved copy will hold.
- **Remove one thing:** untick it. Push asks whether to keep its saved copy or remove it; files
  on your PCs are never touched.
- **Restore one thing:** tick only that on pull. What you leave out stays saved, also when this
  PC later pushes everything.

From a script, or when you know the name (`agentnomad list --items` shows them all):

```sh
agentnomad push --global --only skills/review      # add or update one skill
agentnomad push --global --remove mcp/github       # take one MCP server out of the saved copy
agentnomad pull --global --only look,skills/review # restore one group and one skill
```

### Take a chat to another PC

Run `agentnomad push` in the project's folder, choose "This project", then "Let me choose", and
tick the chats. On the other PC run `agentnomad pull` in that project's folder, wherever it is
there, and open the chat with `claude --resume`. The global setup lists the chats of every
project instead; pull puts those under the folder path they had, and `claude --resume <id>` opens
one from any folder.

- **They are only saved when you pick them.** A chat can hold anything Claude read, keys too. It
  is encrypted like the rest, and `--yes` never takes one. A push of everything leaves the saved
  chats as they are; to update one, tick it again.
- **Size:** a saved setup holds 5 MB after compression. The list shows each chat's size, and push
  asks again when the ticked ones do not fit. A chat too large by itself is named and left out.
- **Nothing is lost on pull:** a chat that went on after you saved it stays as it is. When it went
  on in its own way on both PCs, pull asks; the prompts you typed are put together.
- **Left out:** the files of subagents and large tool results; the chat opens without them.
- Claude Code deletes chats not used for 30 days (its `cleanupPeriodDays` setting), pulled ones too.

## Commands

| Command                     | What it does                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `agentnomad register`       | Create an account (there is no password recovery).                                                             |
| `agentnomad login`          | Log in on this PC, so push and pull can reach your saved setups.                                               |
| `agentnomad logout`         | Log out on this PC (your files and saved setups stay as they are).                                             |
| `agentnomad push`           | Save your agent setup (settings, skills, hooks…) to your account, encrypted on this PC first.                  |
| `agentnomad pull`           | Write a saved setup onto this PC, asking before anything new runs (a project goes into the current folder).    |
| `agentnomad convert`        | Make another agent's saved setup from one you have saved, on your account (files on your PCs are not touched). |
| `agentnomad list`           | Show your saved setups, grouped by agent (changes nothing).                                                    |
| `agentnomad status`         | Show whether this PC matches your saved setups (changes nothing).                                              |
| `agentnomad delete`         | Delete saved setups from your account (files on your PCs are not touched).                                     |
| `agentnomad account delete` | Delete your account and every saved setup (cannot be undone).                                                  |
| `agentnomad agents`         | Show the supported agents and which are installed here (changes nothing).                                      |
| `agentnomad env`            | Show which environment variables your setups use and which are set here (never their values).                  |

Run `agentnomad <command> --help` for every option.

### Flags

| Flag                                          | Commands                                                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--agent <ids>`                               | push, pull, status, delete                                   | Which agents to work on, comma-separated (e.g. `claude-code`); asked when not given.                                                                                                                                                                                                                                                                                                                                                                 |
| `--global`                                    | push, pull, convert, status, delete                          | The global setup: the agent's own folder in your home (`~/.claude`).                                                                                                                                                                                                                                                                                                                                                                                 |
| `--project <name>`                            | push, pull, convert, status, delete                          | A project setup, by the name it was saved under (push: this folder's project; pull: written into this folder).                                                                                                                                                                                                                                                                                                                                       |
| `--from <agent>`, `--to <agent>`              | convert                                                      | The agent whose saved setup to convert, and the one to make a saved setup for (e.g. `--from claude-code --to opencode`); asked when not given.                                                                                                                                                                                                                                                                                                       |
| `--only <names>`                              | push, pull, convert                                          | Only these things: groups or names, comma-separated (e.g. `skills/review,mcp/github`). Push: the rest of the saved copy stays as it is. Pull: the rest of this PC stays as it is. Not together with `--memory`, `--env-values` or the optional parts' flags: name those things instead (e.g. `private`). `chats` names every chat, `chats/<id>` one.                                                                                                 |
| `--remove <names>`                            | push                                                         | Take these things out of the saved copy and leave the rest of it as it is. Files on your PCs are not touched.                                                                                                                                                                                                                                                                                                                                        |
| `--items`                                     | list                                                         | Also show every thing in each saved setup, with the names `--only` and `--remove` take.                                                                                                                                                                                                                                                                                                                                                              |
| `--memory` / `--no-memory`                    | push                                                         | Save Claude's memory, what it learned about you and your projects (the global setup takes every project's, a project only its own).                                                                                                                                                                                                                                                                                                                  |
| `--env-values <names\|all\|none>`             | push, pull                                                   | Push: save these environment variable values with your setup (encrypted; only you can read them): names comma-separated, `all` (every one the setup uses and this PC has) or `none`. `--yes` alone saves none. Pull: add these saved values to this PC (shell profile or Windows user variables); `--yes` alone adds every plain one. One that makes programs run code or sends their requests elsewhere still needs `--allow-commands` or your yes. |
| `--account-skills` / `--no-account-skills`    | push, pull                                                   | Push: save a copy of your own claude.ai skills. Pull: add them as local skills (for a PC without that claude.ai account). Yes unless you say no.                                                                                                                                                                                                                                                                                                     |
| `--account-plugins` / `--no-account-plugins`  | push, pull                                                   | Push: save a copy of the plugins you uploaded to claude.ai. Pull: add them as local plugins (for a PC without that claude.ai account). Yes unless you say no.                                                                                                                                                                                                                                                                                        |
| `--plugin-data` / `--no-plugin-data`          | push, pull                                                   | Push: save the data of the plugins the setup puts back (e.g. a mod's saved choices). Pull: put it back, for plugins installed here. `--yes`: left out.                                                                                                                                                                                                                                                                                               |
| `--merge` / `--overwrite` / `--skip-existing` | pull                                                         | Every file here that differs from the saved one: merge them (JSON and TOML by key, other files kept with the saved copy next to them; backed up first when something only this PC has would go), replace it with the saved copy (the old one is backed up), or leave it as it is. `--yes`: merge.                                                                                                                                                    |
| `--overwrite` / `--skip-existing`             | convert                                                      | Everything the other agent has saved differently: replace it, or leave it as it is (with `--yes`: left as it is).                                                                                                                                                                                                                                                                                                                                    |
| `--allow-commands`                            | pull                                                         | Accept new or changed hooks, MCP servers and scripts, and install plugins and programs, without asking. Only for setups you trust.                                                                                                                                                                                                                                                                                                                   |
| `-y`, `--yes`                                 | push, pull, convert, delete, register, login, account delete | Answer every question with its default instead of asking (each row above says what that is): it includes your claude.ai skills and plugins and leaves out memory and plugin data; push saves no environment values and pull adds every plain one. It never accepts new commands or installs. Delete still asks which setups unless `--global` or `--project` names them.                                                                             |
| `--username <name>`, `--password-stdin`       | register, login, account delete                              | Log in from a script; the password is read from standard input.                                                                                                                                                                                                                                                                                                                                                                                      |

### From scripts and CI

With no terminal, agentnomad never asks: a question the flags do not answer stops the
command with exit code 1 and names the flags to add. Push and pull ask every question before
they change anything, so a script never stops halfway. Every choice about what to save or
restore has a flag. The safety questions have none, on purpose: replacing a newer copy, pushing
after a pull that did not restore everything, restoring an older copy, writing a plugin that
`claude plugin validate` finds broken and closing Claude Code. Only a person can answer them
yes, and `--yes` answers them no. `push --help` and `pull --help` list what is always saved,
what only when you choose (with the flag that chooses it) and what never.

When push or pull asked you anything, they then show what they will save or write and ask once
more (`Upload it now?`, `Restore it now?`); nothing changes until you say yes. A run whose every
answer came from flags, or with `--yes`, goes ahead without that question.

```sh
echo "$AGENTNOMAD_PASSWORD" | agentnomad login --username me --password-stdin
agentnomad pull --global --merge --yes
```

Exit codes: `0` done, `1` failed (or an answer was needed), `130` cancelled. Push and pull
also exit with `1` when a setup was skipped or refused without you answering no: a newer copy
on the server, an older copy than this PC had, a setup over 5 MB or 10,000 files, or a skip
made by `--yes`. The other setups are still done first, and one message lists what was not.

## What is synced

|                          | Synced                                                                                                                                                                                                                                                                                                                                                  | Never synced                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Global** (`~/.claude`) | `settings.json`, `CLAUDE.md`, `keybindings.json`, `loop.md` (your `/loop` prompt), `rules/`, `skills/`, `commands/`, `agents/`, `workflows/`, `output-styles/`, `themes/`, `hooks/`, `scheduled-tasks/` (the prompts of the desktop app), the security-guidance plugin's rules, scripts your settings run (hooks and the like)                          | Credentials, sessions, caches, backups, `settings.local.json`, `skills/synced/` (claude.ai syncs those itself)                          |
| **`~/.claude.json`**     | Your MCP servers and documented preferences in `~/.claude.json` (the settings reference's 13 "Global config" keys), merged in; for a project, its local MCP servers (`claude mcp add`'s default) and `.mcp.json` approvals, merged into that folder's entry                                                                                             | Your login, project trust, history and allowed tools, usage and onboarding state                                                        |
| **Plugins**              | Which plugins and marketplaces you use, and their versions (reinstalled on the other PC; Claude Code installs the latest version, and pull names each plugin whose version changed); a marketplace added from a local folder, with its files; plugin folders `CLAUDE_CODE_PLUGIN_DIRS` loads, with their files; their data on request (`--plugin-data`) | Plugin caches; a local marketplace's `.git` and the files git ignores; `--plugin-dir` and SDK plugins                                   |
| **Project**              | `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `REVIEW.md`, `.mcp.json`, `.worktreeinclude`, `.claude/` settings, `loop.md`, `launch.json`, the rules of Claude Approvals and the security-guidance plugin, `.claude/` folders, scripts the project's settings run                                                                                        | Your code, `.env`, `.git`, `.claude/agent-memory-local/`, `.claude/worktrees/`, setup in its subfolders (it goes with your code)        |
| **Opt-in**               | Memory (subagent and auto memory; the global setup takes every project's), environment variable values (`--env-values`); past chats and the prompts you typed, each one you pick                                                                                                                                                                        |                                                                                                                                         |
| **claude.ai**            | A copy of your own claude.ai skills and of the plugins you uploaded to claude.ai, added on a PC without that claude.ai account, unless you say no (`--no-account-skills`, `--no-account-plugins`)                                                                                                                                                       | Anthropic's skills and claude.ai's directory, your organization's (when it can be told apart), and plugins claude.ai installs by itself |

Settings your organization manages on a PC are never synced; agentnomad tells you when they
exist.

`hooks/` (in `~/.claude` and in a project's `.claude/`) is synced whole, also scripts no
setting runs yet: a script there runs only when a settings file names it, and pull shows each
new or changed hook first. A script your hooks, status line or another setting (`apiKeyHelper`,
`fileSuggestion` and the like) run elsewhere is saved when it is
in your home folder (or, for a project, inside the project). One push cannot take (outside your
home folder, in a folder agentnomad never syncs, a folder for keys and logins or one whose
files run by themselves) is named where push lists what it left out, with why. So is a program of
your own in your home folder that an MCP server starts: it is never saved, as it may need the rest
of its folder.

Claude Code keeps each project's auto memory in `~/.claude/projects/<name>/memory/`, the name
made from the project's path. Pull puts it back under the same name, so Claude Code finds it
when the project is at the same path on the new PC; when it is not, the notes still land under
that name and are picked up once the project is at that path. When `autoMemoryDirectory` in
your user settings names one folder for every project, the global setup saves that folder once
and pull puts it back in the folder your user settings name. When one pull restores the global
setup and a project that both hold the same note, the project's copy wins.

### OpenCode

|                                   | Synced                                                                                                                                                                                                                                                           | Never synced                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Global** (`~/.config/opencode`) | `opencode.json` and `opencode.jsonc` (settings and MCP servers), `AGENTS.md`, `cli.json`, `agents/`, `commands/`, `skills/`, `plugins/`, `tools/`, `themes/`, `package.json` (what your own plugins need), skills shared by several agents (`~/.agents/skills/`) | Logins, the service password (`service.json`), the session database, caches                 |
| **Project**                       | `AGENTS.md`, `opencode.json` and `opencode.jsonc`, `.opencode/` settings and folders, `.agents/skills/`                                                                                                                                                          | Your code, `.env`, `.git`, `node_modules`, setup in its subfolders (it goes with your code) |
| **Named by your settings**        | Text files `instructions` names, also by a pattern such as `docs/*.md`; prompts an agent or command loads with `{file:…}`; `skills` folders; local plugin folders                                                                                                | Files with keys that `{file:…}` names; `.env` files; folders your `references` name         |
| **Opt-in**                        | Values of the variables `{env:NAME}` names (`--env-values`); past chats of a project, each one you pick                                                                                                                                                          |                                                                                             |

agentnomad supports OpenCode 2 (checked on 2.7.0); the folder names version 1 used
(`agent/`, `command/`, `mode/`, `plugin/`) are taken too. `XDG_CONFIG_HOME` is respected.

- **Comments stay.** Merging into `opencode.jsonc`, or adding and removing single things in the
  saved copy, changes only the values that differ. Only a comment inside a server or a set of
  permissions that is replaced goes with it.
- **Plugins** listed in your settings are installed by OpenCode itself when it starts; your own
  plugin files in `plugins/` are saved as they are, without their `node_modules`.
- **Before it writes, pull shows** what would run or open something: MCP servers, plugins and
  tools, formatters, language servers, commands with `` !`…` `` blocks, token commands,
  provider packages and addresses, permissions, automatic sharing, and what OpenCode downloads by
  itself (skills, instructions and references from the web).
- **Chats** belong to a project, as in OpenCode. A pulled chat goes on where it stopped. OpenCode
  never adds to a chat it already has, so one that went on elsewhere is replaced only when you
  answer Overwrite; yours is kept as a backup file next to your settings.
- **Folders your settings name** go to the same place under your home folder (or in the project),
  with your settings pointing to them. In a git repository, only the files git lists are taken.
  Push names everything it cannot take, with why: for example a folder outside your home folder.
- **What OpenCode reads from Claude Code** (`~/.claude/skills`, and `CLAUDE.md` where there is no
  `AGENTS.md`) is saved with your Claude Code setup; push says so.
- **Sign in again** on the other PC: provider logins and MCP sign-ins are never saved.

### Codex

|                            | Synced                                                                                                                                                                                                                                                                               | Never synced                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Global** (`~/.codex`)    | `config.toml` (settings and MCP servers), profiles (`*.config.toml`), `AGENTS.md` and `AGENTS.override.md`, `hooks.json` and `hooks/`, `skills/`, `agents/`, `rules/`, `prompts/`, `themes/`, `pets/`, skills shared by several agents (`~/.agents/skills/`)                         | Logins (`auth.json`), `.env`, typed prompts, databases, logs and caches, the skills that come with Codex                                  |
| **Project**                | `AGENTS.md` and `AGENTS.override.md`, `.worktreeinclude`, `.codex/` settings, hooks, skills, agents, rules and setup steps, `.agents/skills/`, `.agents/plugins/`, instruction files `project_doc_fallback_filenames` names                                                          | Your code, `.env`, `.git`, `node_modules`, setup in its subfolders (it goes with your code)                                               |
| **Named by your settings** | Files a setting names, such as `model_instructions_file`; scripts in `~/.codex` that hooks or servers run; your own plugins (`~/.agents/plugins/marketplace.json` and the folders it lists); which plugins you use, to install them again; the settings of the Codex Security plugin | Which folders and hooks you trust; folders for logs and databases; remote machines (`environments.toml`); plugin sources that are folders |
| **Opt-in**                 | What Codex learned from earlier chats (`--memory`); values of the variables your settings name (`--env-values`), also from `~/.codex/.env`; past chats, each one you pick                                                                                                            |                                                                                                                                           |

agentnomad was checked on Codex 0.180.0. `CODEX_HOME` is respected, and the ChatGPT desktop app and
the IDE extension use the same files.

- **What belongs to one PC stays there.** Codex writes trusted folders, approved hooks, notices it
  has shown and the parts of its desktop app into `config.toml` too. They are never saved, and a
  pull never changes the ones on this PC, whatever you answer. Comments stay.
- **Trust starts anew, on purpose.** On the other PC, approve your hooks with `/hooks` in Codex, and
  accept the project folder when Codex asks: until then it does not use `.codex/`.
- **Plugins** are installed again with Codex's own `codex plugin add`, after a yes. What the desktop
  app brings by itself is left to it.
- **Before it writes, pull shows** what would run or open something: MCP servers, hooks and their
  scripts, plugins, every other setting that is a command or a web address, the sandbox, approvals
  and permissions, and which commands your rules let run outside the sandbox.
- **Chats** go on in the folder of your project on the other PC, with their names. One that went on
  in its own way on both PCs is replaced only when you answer Overwrite; yours is kept as a backup.
- **Sign in again** on the other PC: your ChatGPT login and MCP sign-ins are never saved.

### From one agent to another

```sh
agentnomad convert --from claude-code --to codex   # any two of claude-code, codex and opencode
agentnomad pull --agent codex                      # on the PC where you want it
```

`convert` works on the saved copies on your account: it opens and translates them on your PC, in
memory, and saves the result encrypted. No file of a setup on your PC changes until you pull, and
every agent's setup stays saved, each on its own.

| Claude Code                                 | OpenCode                                       | Codex                                                                           |
| ------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------- |
| `CLAUDE.md`, and in a project `AGENTS.md`   | `AGENTS.md`                                    | `AGENTS.md` (or `AGENTS.override.md`, when Codex reads that)                    |
| `rules/` and files your `CLAUDE.md` imports | Files named by `instructions`                  | Written into `AGENTS.md`: Codex reads no other files                            |
| `skills/`, and your claude.ai skills        | `skills/`                                      | `skills/`                                                                       |
| `commands/`: `$0`, `$ARGUMENTS`             | `commands/`: `$1`, `$ARGUMENTS`                | A skill only you start (`$name`); one with single arguments (`$0`) is named     |
| `agents/` with `tools`, `maxTurns`, `color` | `agents/` with `permissions`, `steps`, `color` | `agents/*.toml`; one limited to some tools is named, as Codex has no such limit |
| MCP servers with `${NAME}`                  | MCP servers with `{env:NAME}`                  | MCP servers with `env_vars`, `bearer_token_env_var` and `env_http_headers`      |
| `permissions`: `ask` and `deny`             | `permissions`; `allow` is not needed there     | `rules/` for commands, and the tools of a server; `allow` is left out           |
| Command hooks and their scripts             | Named: hooks are plugins there                 | `hooks.json` and `hooks/`                                                       |

- **Nothing is dropped in silence.** What cannot be converted is listed with why: the status line,
  plugins and mods, themes, models, memory, chats, and settings only one agent has.
- **What the other agent has stays.** Things only it has saved are kept, lists are added to, and
  what differs is asked about (or `--overwrite`, `--skip-existing`).
- **Never looser.** A permission that cannot be said in the other agent's words is named, so you
  can set it yourself. A converted subagent never gets more tools than it had, a read-only Codex
  setup becomes one that may not change files, and your `ask` and `deny` rules still count. Codex
  applies rules only to commands it can take apart (not one with `>`, `$(…)` or a loop), and
  `convert` says so.
- **Hooks that check changed files** need a look: Claude Code gives a hook the path of the file,
  Codex the patch as text. `convert` says so.
- **Good to know:** Claude Code asks before it runs commands or changes files. OpenCode does so only
  where a permission says it, and Codex runs commands in its sandbox and asks before it leaves it.
  `convert` reminds you.
- Changed something later? Run `convert` again: it finds what is new.

### Files your `CLAUDE.md` imports

A `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` or rule file can pull in other files with
`@path` lines. Push follows them as Claude Code does (from the importing file, `~/` for your
home folder, up to four hops deep, never inside code) and saves each imported text document
that is not synced already: from your home folder in a global setup, from inside the project in
a project setup. Pull puts each one back where the import points. Push names every imported
file it cannot take, with the file and line that import it: one outside your home folder (or
the project), one in a folder for keys and logins or never synced, and code, scripts or files
without an extension. Pull writes imported files without asking, so only Markdown and plain
text (`.md`, `.txt` and the like) come along; settings such as `.json` files never do. Claude
Code reads imported files as instructions and never runs them. On Windows, write import paths
with forward slashes: Claude Code ends a path at a backslash.

### Where plugins come from, and what happens to each

| Plugin source                                                                                           | Push                                                                                                                | Pull                                                                                                                | Reviewed before it is written                                              |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| A marketplace from GitHub, git or a URL                                                                 | Saves which plugins you installed and their versions, never their files                                             | Reinstalls them with `claude plugin`; Claude Code installs the latest version, and pull names each one that changed | Installing needs a yes or `--allow-commands`; `--yes` alone never installs |
| [A marketplace added from a local folder](#marketplaces-added-from-a-local-folder)                      | Saves its files, and its remote and commit when the commit is pushed                                                | Writes the folder back, re-cloned first when it can, then adds it and installs its plugins                          | Each plugin in it, as for `skills/`                                        |
| [A plugin or mod in `~/.claude/skills/`](#plugins-and-mods-in-skills)                                   | Saved with `skills/`                                                                                                | Written back to `skills/`                                                                                           | Yes: `claude plugin validate` and what each module hooks into and calls    |
| [A folder in `CLAUDE_CODE_PLUGIN_DIRS`](#plugin-folders-in-claude_code_plugin_dirs)                     | Saves its files, as for a local marketplace                                                                         | Writes the folder back and points the value at it, with this PC's separator                                         | Yes, as for `skills/`                                                      |
| A plugin you uploaded to claude.ai (unless `--no-account-plugins`)                                      | Saves a copy of its folder                                                                                          | Adds it to `skills/` on a PC without that claude.ai account                                                         | Yes, as for `skills/`                                                      |
| [Plugin data](#plugin-data) (opt-in, `--plugin-data`)                                                   | Saves it for the plugins the setup puts back                                                                        | Puts it back after they are installed, only for a plugin installed here                                             | No: `node_modules` and runnable files are refused; a changed file is asked |
| claude.ai's directory (Anthropic's plugins), your organization's, and ones claude.ai installs by itself | Never: claude.ai or your organization gives them to each PC; push names the ones it leaves out                      |                                                                                                                     |                                                                            |
| Mods in development (`~/.claude/dev-mods/`)                                                             | Never: Claude Code deletes them after a while; push names each one so you can move it to `skills/` or a marketplace |                                                                                                                     |                                                                            |
| `--plugin-dir` and plugins an SDK passes                                                                | Never: they are given to one run and written nowhere agentnomad can see                                             |                                                                                                                     |                                                                            |

Plugin caches, a folder's `.git/` and the files git ignores, and what Claude Code generates in a
plugin (`.claude-plugin/types/`) are never saved. A plugin with code is written only after your
yes or with `--allow-commands`; one that `claude plugin validate` finds broken only after your
yes. Pull warns when the setup has mods (in `skills/`, a saved local marketplace or a plugin
folder) and this PC's Claude Code is older than 2.1.287, the first that loads them. Saved
folders and plugin data are encrypted like the rest of the setup and saved as they are, so a
key written in them travels too: keep keys in environment variables, which push asks about.

### Plugins and mods in `skills/`

A folder in `~/.claude/skills/` with `.claude-plugin/plugin.json` is a plugin Claude Code
loads as `<name>@skills-dir`; with `hooks/hooks.json` it is a mod that runs code inside Claude
Code. Push saves it with the rest of `skills/` (never `.claude-plugin/types/`, which Claude
Code generates) and names it in its summary. Before pull writes a new or changed one, it runs
`claude plugin validate` on a copy and shows what each module hooks into, calls and writes, and the
MCP servers, LSP servers and monitors Claude Code starts from the folder (`.mcp.json`, `.lsp.json`,
`monitors/` or `plugin.json`), and any commands in `bin/`, which Claude's Bash finds first. It flags
hooks that decide tool permissions (they can allow every Bash command without a prompt), hooks that
see or change your tool calls, prompts, settings, conversation or key presses, and calls that run programs, tools (Bash included), commands or
subagents, start or call MCP servers, change settings or environment variables, send prompts, use
your Claude login, read your settings, environment variables or conversations, write files, call the
model or use the network; you can read the module first.
A plugin with code is
written only after your yes or with `--allow-commands`; `--yes` alone never writes it, and one that
validate finds broken needs your yes. Without Claude Code on the PC, the plugin counts as unreviewed
code.

### Plugin folders in `CLAUDE_CODE_PLUGIN_DIRS`

`settings.json` can load plugin folders every session through
`env.CLAUDE_CODE_PLUGIN_DIRS` (full paths or `~/…`, separated by `:`, or `;` on Windows).
Push saves each folder's files as it saves a local marketplace (in a git repository only
what git lists, never `.git/`). Pull writes each folder to the same path from home (one
outside home goes to `~/.agentnomad/plugin-dirs/<name>`), reviews it like a plugin in
`skills/`, and points the value at the folders it wrote, with this PC's separator. A folder in
the value that the setup did not save stays only when your own value here already names it;
pull takes any other out and says so, and lists a new or changed value for review. Only your
own `~/.claude/settings.json` is read: Claude Code takes this variable from no project
settings file. Plugins given to one run with `--plugin-dir`, or passed by an SDK, are never
written anywhere agentnomad can see, so they are not synced.

### Marketplaces added from a local folder

A marketplace you added with `claude plugin marketplace add <folder>` exists only on the PC
that has the folder, so push saves its files when one of its plugins is installed: in a git
repository only what git lists (tracked files with your current edits, and new files that
are not ignored), elsewhere the whole folder, never `.git/`, `node_modules` or the other
folders push always skips. When the folder's commit is on its remote, push also saves the
remote and the commit. Pull writes the folder back at the same place in your home folder (one
that was outside it, or with a file that would land in a refused folder, goes to
`~/.agentnomad/marketplaces/<name>`), re-cloning it first when it
can and writing the saved files whatever happens, reviews each mod in it as above, then adds
the marketplace and installs its plugins. A marketplace over 5 MB is left out, and push says
why.

### Plugin data

Claude Code keeps a plugin's own state in `~/.claude/plugins/data/` and a mod's saved
choices (`$.store`) in `~/.claude/plugins/store/`, and leaves both behind when the plugin is
removed. With `--plugin-data` (or a yes to push's question), push saves them only for the
plugins the setup puts back: those it reinstalls, the plugins of saved local marketplaces,
plugins and mods in `skills/`, and saved claude.ai plugins. It looks them up by the names
Claude Code gives them and never lists those folders, so a removed plugin's leftovers are
never saved. A plugin whose data passes 5 MB is left out, and push says why. Plugins keep
installed dependencies there too (`node_modules`, virtual environments) and run them, so
neither push nor pull takes the names push always skips (in any case) or a file that can run
(a script extension, the executable flag or a `#!` first line): push leaves them out and says
how many, pull refuses them and names each one. Pull lists what was saved and puts it back
only after a yes or `--plugin-data` (`--yes` alone never: plugin data stays opt-in, as it can
be large and private), after the setup is written and its plugins installed, and only for a
plugin installed here under the same id; a file here that differs is asked about like the
setup's files, and the store keeps its permissions (only you can read it). Older agentnomad
versions skip saved plugin data with one warning per file and restore the rest.

## Security

- Your password never leaves your PC. A key derived from it (Argon2id) unlocks a random data
  key, which encrypts every setup with XChaCha20-Poly1305.
- The server stores ciphertext, a keyed hash of each project name, your username, the device
  name of each login, and a keyed pseudonym of your IP address for rate limits (see
  [SECURITY.md](SECURITY.md)). Automated tests on every OS check that nothing readable
  leaves the PC.
- Your login is kept in the OS keychain (Windows Credential Manager, macOS Keychain, Linux
  Secret Service), or in a file only you can read where there is none.
- Each account keeps at most 100 saved setups and 50 MB, so one account cannot fill the
  service for everyone.
- **There is no password recovery.** If you forget your password, your saved setups cannot
  be opened by anyone, including us.

Details: [SECURITY.md](SECURITY.md) and the [threat model](docs/security/threat-model.md).

## Roadmap

| Stage    | What                                                                                                                                                | Status          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **v1**   | Claude Code on macOS, Linux and Windows: global and project setups, plugins, memory, secrets, scripting, cross-OS tests, security review            | Released as 1.0 |
| **v1.x** | More agents: OpenCode and Codex are here; next Google Gemini CLI, Cursor, Claude Desktop and others                                                 | Started         |
| **v1.x** | Data-only agents: support a simple agent with a data file, no code                                                                                  | Planned         |
| **v1.x** | claude.ai account items: your own skills and the plugins you uploaded are saved; connectors next                                                    | Started         |
| **v2**   | **One setup, every agent:** `agentnomad convert` turns the setup of Claude Code, Codex or OpenCode into another's; every agent added later joins in | Started         |
| Later    | Password change, version history, team sharing, dashboard, background sync                                                                          | Ideas           |

The full plan is in [docs/ROADMAP.md](docs/ROADMAP.md).

## Documentation

| Document                                                       | For                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)                   | How the whole system works, and what every file does |
| [docs/ADDING-AN-AGENT.md](docs/ADDING-AN-AGENT.md)             | Adding support for a new agent                       |
| [docs/ROADMAP.md](docs/ROADMAP.md)                             | What comes next                                      |
| [SECURITY.md](SECURITY.md)                                     | The security model and how to report a vulnerability |
| [docs/security/threat-model.md](docs/security/threat-model.md) | Threats, defences, tests and accepted risks          |
| [CONTRIBUTING.md](CONTRIBUTING.md)                             | Building, testing and contributing                   |
| [docs/decisions/](docs/decisions/)                             | Recorded technical decisions                         |

## Contributing

Issues and pull requests are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md).
Questions and ideas are welcome in [Discussions](https://github.com/A1X6/agent-nomad/discussions).
Please report security issues privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 A1X6
