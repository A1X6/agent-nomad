import type { CollectedFile, ScopeTarget, SetupItem } from './adapter.ts';

/*
 * The parts of a setup most agents share, in a form that is no agent's own. Each adapter reads
 * its things into it and writes it in its own format (`SetupTranslator`), so no agent knows
 * about another, and a new agent needs only its own half.
 */

/** Text with environment variables in it, whatever an agent's way to write one. */
export type VariableText = readonly (
  string | { readonly variable: string; readonly fallback?: string }
)[];

/** A prompt with the arguments typed after a command: all of them, or one, counted from 1. */
export type PromptText = readonly (string | { readonly argument: 'all' | number })[];

/** What an agent may do, as a permission names it. */
export type Action =
  | 'shell'
  | 'read'
  | 'edit'
  | 'glob'
  | 'grep'
  | 'web-fetch'
  | 'web-search'
  | 'agent'
  | 'skill'
  | { readonly server: string; readonly tool: string | null };

/**
 * One permission. `on`: what it is about; `null` is everything. For `shell` a command where `*`
 * is any text and a last ` *` also matches the command alone; for `read` and `edit` a path
 * pattern: `*` inside one folder, `**` through folders, from the project, `~/`, `/`, or
 * `**` + `/` for any folder; for `web-fetch` a host; for `agent` and `skill` a name.
 */
export interface PortableRule {
  readonly effect: 'allow' | 'ask' | 'deny';
  readonly action: Action;
  readonly on: string | null;
}

/** Which tools a subagent has: only these (but not `except`), or all without these; missing: all. */
export type ToolAccess =
  | {
      readonly kind: 'only';
      readonly actions: readonly Action[];
      /** Single tools of a server that is among them. */
      readonly except?: readonly Action[];
    }
  | { readonly kind: 'without'; readonly actions: readonly Action[] };

/** A file of a skill, by path from its folder. */
export interface SkillFile {
  readonly path: string;
  readonly content: Uint8Array;
  readonly executable: boolean;
}

/** A hook's command; `scripts`: the folder of the agent's own hook scripts, in quotes or not. */
export type HookCommand = readonly (string | { readonly scripts: 'plain' | 'quoted' })[];

/** One command that runs when something happens; the events and matchers more than one agent has. */
export interface PortableHook {
  readonly event: string;
  /** Tools or other names, by `|`; `null`: every time. */
  readonly matcher: string | null;
  readonly command: HookCommand;
  /** In seconds. */
  readonly timeout?: number;
  readonly message?: string;
  /** The agent goes on while it runs. */
  readonly background?: true;
}

export type PortablePart =
  /** The main instructions, read in every session. */
  | { readonly kind: 'instructions'; readonly text: string }
  /**
   * More text read in every session. `from`: the setup's own folder, the home folder or the
   * project it is in, with its path there.
   */
  | {
      readonly kind: 'document';
      readonly from: 'setup' | 'home' | 'project';
      readonly path: string;
      readonly text: string;
    }
  | { readonly kind: 'skill'; readonly name: string; readonly files: readonly SkillFile[] }
  | {
      readonly kind: 'command';
      /** With `/` for folders: `git/save`. */
      readonly name: string;
      readonly prompt: PromptText;
      readonly description?: string;
      /** The agent that runs it, and whether in a session of its own. */
      readonly agent?: string;
      readonly separate?: boolean;
    }
  | {
      readonly kind: 'agent';
      readonly name: string;
      readonly prompt: string;
      readonly description?: string;
      readonly access?: ToolAccess;
      readonly maxSteps?: number;
      /** Six hex digits: `#ff0000`. */
      readonly color?: string;
    }
  | {
      readonly kind: 'server';
      readonly name: string;
      readonly run:
        | {
            readonly kind: 'local';
            readonly command: readonly VariableText[];
            readonly environment: Readonly<Record<string, VariableText>>;
          }
        | {
            readonly kind: 'remote';
            readonly url: VariableText;
            readonly headers: Readonly<Record<string, VariableText>>;
            readonly signIn?: {
              readonly clientId?: string;
              readonly callbackPort?: number;
              readonly scopes?: string;
            };
          };
    }
  /** Git-ignored files a new worktree gets a copy of, one `.gitignore` pattern a line. */
  | { readonly kind: 'worktree-files'; readonly text: string }
  | { readonly kind: 'permissions'; readonly rules: readonly PortableRule[] }
  | {
      readonly kind: 'hooks';
      readonly hooks: readonly PortableHook[];
      /** Their scripts, by path from the folder `HookCommand` names. */
      readonly scripts: readonly SkillFile[];
    };

/** What one thing of a setup became. */
export type Reading =
  /** `lost`: what of it has no place in the shared form, each in a few plain words. */
  | {
      readonly parts: readonly PortablePart[];
      readonly lost: readonly string[];
      /** What its own files forbid or ask about that is not in `parts`: the setup's rules, repeated. */
      readonly limits?: readonly string[];
    }
  /** Nothing of it can be shared, and why. */
  | { readonly reason: string };

/** A part on its way to another agent, with the thing it is from, as shown. */
export interface NamedPart {
  readonly label: string;
  readonly part: PortablePart;
}

/** @public what a translator's `write` says of a part */
export interface WritingNote {
  readonly label: string;
  readonly reason: string;
  readonly whole?: true;
}

interface Written {
  readonly files: readonly CollectedFile[];
  /** What could not be written, or only in part, with why; `whole`: nothing of that part is there. */
  readonly lost: readonly WritingNote[];
}

/** An adapter's half of a conversion. Pure: portable files in and out, no questions. */
export interface SetupTranslator {
  /** What everyone who converts to this agent should know, e.g. what it does without asking. */
  readonly note?: string;
  /** Kinds of parts this agent has no place for at all, with why. */
  readonly lacks?: Readonly<Partial<Record<PortablePart['kind'], string>>>;
  /** `all`: every file of the setup the thing is from. */
  read(item: SetupItem, scope: ScopeTarget['kind'], all: readonly CollectedFile[]): Reading;
  /** `saved`: the files this agent has saved already, whose lists are added to. */
  write(
    parts: readonly NamedPart[],
    scope: ScopeTarget['kind'],
    saved: readonly CollectedFile[],
  ): Written;
  /** Whether `now` is `saved` with more in it that it forbids or asks about, and nothing else. */
  onlyStricter?(now: CollectedFile, saved: CollectedFile): boolean;
}
