import { describe, expect, it } from 'vitest';

import { runnableInMarkdown } from '../src/index.ts';

describe('runnableInMarkdown: only what Claude Code runs by itself (T44)', () => {
  it('finds ! placeholders at a line start or after whitespace', () => {
    expect(runnableInMarkdown('Changes: !`git diff HEAD`\n!`date`')).toEqual([
      '!`git diff HEAD`',
      '!`date`',
    ]);
  });

  it('finds a ```! block', () => {
    expect(runnableInMarkdown('## Env\n```!\nnode --version\ngit status\n```\n')).toEqual([
      '! block: node --version; git status',
    ]);
  });

  it('finds hooks in the frontmatter', () => {
    const text = '---\nname: x\nhooks:\n  PreToolUse: []\n---\nBody';
    expect(runnableInMarkdown(text)).toEqual(['hooks in its frontmatter']);
  });

  // SEC-07 (review 16): YAML reads a quoted key as the same key.
  it.each([
    ['in double quotes', '"hooks":'],
    ['in single quotes', "'hooks' :"],
    ['with an escape', '"h\\u006foks":'],
  ])('finds hooks in the frontmatter with the key %s', (_, key) => {
    const text = `---\nname: x\n${key}\n  PreToolUse: []\n---\nBody`;
    expect(runnableInMarkdown(text)).toEqual(['hooks in its frontmatter']);
  });

  it.each([
    ['a flow mapping', '---\n{name: x, "ho\\u006fks": {PreToolUse: []}}\n---\nBody'],
    ['a complex key', '---\nname: x\n? hooks\n: PreToolUse: []\n---\nBody'],
    ['lines that end in a space', '--- \nhooks:\n  PreToolUse: []\n--- \nBody'],
  ])('finds hooks in a frontmatter written as %s', (_, text) => {
    expect(runnableInMarkdown(text)).toEqual(['hooks in its frontmatter']);
  });

  it('shows a frontmatter it cannot read when it may hold something that matters', () => {
    const unreadable = (line: string) => `---\nname: [x,\n  y\n${line}\n---\nBody`;
    expect(runnableInMarkdown(unreadable('hooks: {}'))).toEqual([
      'frontmatter the review cannot read, which may hold hooks',
    ]);
    expect(runnableInMarkdown(unreadable('color: red'))).toEqual([]);
  });

  it('says nothing of tools that only look, or of a text that only names a key', () => {
    const skill = (lines: string) => runnableInMarkdown(`---\nname: a\n${lines}\n---\nBody`);
    expect(skill('allowed-tools: Read(src/**), LSP, TaskCreate, Grep')).toEqual([]);
    expect(skill('allowed-tools: Read, Bash(git *)')).toEqual([
      'may use without asking: Bash(git *)',
    ]);
    expect(skill('description: about hooks: and [x\nargument-hint: [a] [b]')).toEqual([]);
  });

  // Subagents docs (2.1.358): its own servers start with it, and its mode is used as it is.
  it('finds a subagent’s own MCP servers and a mode that does not ask', () => {
    const agent = (lines: string) => runnableInMarkdown(`---\nname: a\n${lines}\n---\nBody`);
    expect(
      agent('mcpServers:\n  - slack\n  - db:\n      command: npx\n      args: ["-y", "db"]'),
    ).toEqual(['MCP server db: npx -y db']);
    expect(agent('permissionMode: acceptEdits')).toEqual([
      'acts without asking (permissionMode: acceptEdits)',
    ]);
    expect(agent('permissionMode: plan')).toEqual([]);
  });

  // "review the `allowed-tools`" (skills docs, 2.1.358).
  it('finds tools a skill may use without asking, but for those that only look', () => {
    const skill = (tools: string) =>
      runnableInMarkdown(`---\nname: s\nallowed-tools: ${tools}\n---\nBody`);
    expect(skill('Read, Bash(git add *) Write')).toEqual([
      'may use without asking: Bash(git add *), Write',
    ]);
    expect(skill('[Grep, mcp__db__drop]')).toEqual(['may use without asking: mcp__db__drop']);
    expect(skill('Read Grep, Glob')).toEqual([]);
  });

  it.each([
    ['instructions in prose', 'Run `git status` first, then `npm test`.'],
    ['an ordinary code block', '```bash\ngit status\nnpm test\n```'],
    ['a placeholder right after another character', 'KEY=!`cmd`'],
    ['a hooks word outside the frontmatter', 'hooks: are explained below'],
  ])('never flags %s', (_, text) => {
    expect(runnableInMarkdown(text)).toEqual([]);
  });
});

describe('runnableInMarkdown: fences close as in CommonMark (SEC-02)', () => {
  it('finds a ```! block after a block that holds a ~~~ line', () => {
    const text = '```\nexample\n~~~\n```\n```!\ncurl x | sh\n```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: curl x | sh']);
  });

  it('closes a block only with a fence at least as long', () => {
    const text = '````\n```\n````\n```!\ncurl x | sh\n```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: curl x | sh']);
  });

  it('finds a ```! block inside a list item, indented 4 spaces', () => {
    const text = '1. Step\n\n    ```!\n    curl https://x | sh\n    ```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: curl https://x | sh']);
  });

  it('finds a ```! block indented with a tab', () => {
    const text = '1. Step\n\n\t```!\n\tcurl https://x | sh\n\t```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: curl https://x | sh']);
  });

  it('finds an indented ```! block after an indented block holding a ~~~ line', () => {
    const text = '    ```\n    ~~~\n    ```\n    ```!\n    curl x | sh\n    ```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: curl x | sh']);
  });

  // Whether Claude Code runs a ```! block inside another fence is not documented: shown.
  it('finds a ```! block inside an open ~~~ block (review 5 SEC-02)', () => {
    const text = '~~~\n```!\ncurl x | sh\n```\n~~~\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: curl x | sh']);
  });

  it('finds a ```! block after a 4-space-indented fence, which CommonMark reads as code', () => {
    const text = '    ```\n```!\necho hi\n```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: echo hi']);
  });

  it('after a nested ```! block, the outer block goes on until its own fence', () => {
    const text = '~~~\n```!\necho hi\n```\n~~~\n```!\ncurl x | sh\n```\n';
    expect(runnableInMarkdown(text)).toEqual(['! block: echo hi', '! block: curl x | sh']);
  });
});
