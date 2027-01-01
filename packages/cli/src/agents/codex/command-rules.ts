import type { PortableRule } from '../portable.ts';

/*
 * Codex's rules for commands (`rules/*.rules`, its rules page at 0.180.0) in the shared form and
 * back. They are written in Starlark; only what is a plain list of `prefix_rule(…)` calls with
 * plain texts is read. A rule whose meaning is not certain is never guessed.
 */

type Token = { readonly text: string } | { readonly sign: string };

/** The text as names, texts and signs; `null`: it holds something else. */
function tokensOf(source: string): Token[] | null {
  const tokens: Token[] = [];
  const pattern =
    /\s+|#[^\n]*|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([A-Za-z_]\w*|[()[\],=])/y;
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (match === null) return null;
    const quoted = match[1] ?? match[2];
    if (quoted !== undefined) {
      // Only the escapes that stand for one character of a command.
      if (/\\[^"'\\]/.test(quoted)) return null;
      tokens.push({ text: quoted.replace(/\\(.)/g, '$1') });
    } else if (match[3] !== undefined) tokens.push({ sign: match[3] });
  }
  return tokens;
}

type Value = string | readonly Value[];

/** Reads the calls one after the other; throws where the text is not what it knows. */
class RulesReader {
  readonly #tokens: readonly Token[];
  #at = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  get done(): boolean {
    return this.#at >= this.#tokens.length;
  }

  #next(): Token {
    const token = this.#tokens[this.#at];
    if (token === undefined) throw new Error('the rules end too early');
    this.#at += 1;
    return token;
  }

  #is(sign: string): boolean {
    const token = this.#tokens[this.#at];
    const found = token !== undefined && 'sign' in token && token.sign === sign;
    if (found) this.#at += 1;
    return found;
  }

  #expect(sign: string): void {
    if (!this.#is(sign)) throw new Error(`"${sign}" is missing`);
  }

  #value(): Value {
    if (!this.#is('[')) {
      const token = this.#next();
      if ('text' in token) return token.text;
      throw new Error(`${token.sign} is no text`);
    }
    const list: Value[] = [];
    while (!this.#is(']')) {
      list.push(this.#value());
      if (!this.#is(',')) {
        this.#expect(']');
        break;
      }
    }
    return list;
  }

  /** The next call (`prefix_rule(…)`): its name and its arguments. */
  call(): { readonly name: string; readonly given: ReadonlyMap<string, Value> } {
    const called = this.#next();
    if ('text' in called) throw new Error('a text stands alone');
    this.#expect('(');
    const given = new Map<string, Value>();
    while (!this.#is(')')) {
      const name = this.#next();
      if ('text' in name) throw new Error('an argument has no name');
      this.#expect('=');
      given.set(name.sign, this.#value());
      if (!this.#is(',')) {
        this.#expect(')');
        break;
      }
    }
    return { name: called.sign, given };
  }
}

/**
 * What the rules of a file allow without asking: commands outside the sandbox, and hosts
 * (`network_rule`, which Codex writes when the user allows one; execpolicy at 0.180.0). `null`: the
 * file is more than a plain list, so it cannot be told.
 */
export function allowedIn(source: string): string[] | null {
  const tokens = tokensOf(source);
  if (tokens === null) return null;
  const allowed: string[] = [];
  const shown = (value: Value | undefined): string =>
    value === undefined || typeof value === 'string'
      ? (value ?? '')
      : `[${value.map(shown).join(', ')}]`;
  try {
    const reader = new RulesReader(tokens);
    while (!reader.done) {
      const { name, given } = reader.call();
      if ((given.get('decision') ?? 'allow') !== 'allow') continue;
      allowed.push(
        name === 'network_rule'
          ? `the host ${shown(given.get('host'))}`
          : shown(given.get('pattern') ?? name),
      );
    }
  } catch {
    return null;
  }
  return allowed;
}

const EFFECTS: Readonly<Record<string, PortableRule['effect']>> = {
  allow: 'allow',
  prompt: 'ask',
  forbidden: 'deny',
};
const DECISIONS = { allow: 'allow', ask: 'prompt', deny: 'forbidden' } as const;

/** A word of a command that means the same in every agent's pattern. */
const PLAIN_WORD = /^[\w@%+:,./=~-]+$/;
/** The most rules one with alternatives becomes. */
const MOST_RULES = 50;

/** `["gh", ["pr", "issue"]]` as each command it stands for; `null`: not in the shared form. */
function commandsOf(pattern: Value): string[] | null {
  if (typeof pattern === 'string' || pattern.length === 0) return null;
  let commands: string[] = [''];
  for (const place of pattern) {
    const words = typeof place === 'string' ? [place] : place;
    if (words.length === 0) return null;
    const plain = words.filter(
      (word): word is string => typeof word === 'string' && PLAIN_WORD.test(word),
    );
    if (plain.length !== words.length || plain.length * commands.length > MOST_RULES) return null;
    commands = commands.flatMap((start) => plain.map((word) => `${start} ${word}`.trim()));
  }
  return commands;
}

/** The rules of a file, and those the shared form cannot say. */
export function readRules(source: string): {
  readonly rules: readonly PortableRule[];
  readonly lost: readonly string[];
} {
  const tokens = tokensOf(source);
  const rules: PortableRule[] = [];
  const lost: string[] = [];
  try {
    if (tokens === null) throw new Error('unknown text');
    const reader = new RulesReader(tokens);
    while (!reader.done) {
      const { name, given } = reader.call();
      if (name === 'network_rule') {
        lost.push(`the rule for the host ${String(given.get('host'))}: only Codex has those`);
        continue;
      }
      if (name !== 'prefix_rule') throw new Error(`${name} is no rule`);
      const pattern = given.get('pattern') ?? '';
      const decision = given.get('decision') ?? 'allow';
      const effect = typeof decision === 'string' ? EFFECTS[decision] : undefined;
      const commands = commandsOf(pattern);
      if (commands === null || effect === undefined) {
        lost.push(`set the rule for ${JSON.stringify(pattern)} yourself there`);
        continue;
      }
      if (given.has('justification')) lost.push('left out: why a rule is there (justification)');
      // A rule is for the start of a command, whatever comes after it.
      rules.push(...commands.map((on) => ({ effect, action: 'shell' as const, on: `${on} *` })));
    }
  } catch {
    return { rules: [], lost: ['its rules are more than a plain list; set them yourself there'] };
  }
  return { rules, lost };
}

/** The start of a command as Codex's pattern; `null`: the rule is about more than its start. */
export function prefixOf(on: string): readonly string[] | null {
  const words = on.replace(/ \*$/, '').split(' ');
  return words.every((word) => PLAIN_WORD.test(word)) ? words : null;
}

export const ruleText = (effect: PortableRule['effect'], prefix: readonly string[]): string =>
  `prefix_rule(pattern = [${prefix.map((word) => JSON.stringify(word)).join(', ')}], decision = "${DECISIONS[effect]}")`;
