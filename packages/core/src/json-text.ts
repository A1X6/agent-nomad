import jsonc, { type Node, type ParseError } from 'jsonc-parser';

/*
 * JSON files people write by hand, with comments and trailing commas (JSONC, e.g. OpenCode's
 * `opencode.jsonc`): read them, and change values without losing the comments, the order or the
 * layout around them. Parsing and editing are `jsonc-parser`'s (the one VS Code uses).
 */

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Invisible character some Windows editors put at the start of text files. */
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

/** The text without a byte order mark, which no JSON parser takes. */
export const withoutMark = (text: string): string =>
  text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;

/**
 * The value of a parsed node. Built through `Object.fromEntries`, as `JSON.parse` does, so a key
 * named `__proto__` is plain data; the library's own `parse` would lose it.
 */
function valueOf(node: Node): unknown {
  if (node.type === 'array') return (node.children ?? []).map(valueOf);
  if (node.type !== 'object') return node.value as unknown;
  return Object.fromEntries(
    (node.children ?? []).flatMap(({ children }) => {
      const [key, value] = children ?? [];
      return key === undefined || value === undefined
        ? []
        : [[key.value as string, valueOf(value)]];
    }),
  );
}

/** The value of JSON text that may hold comments and trailing commas; `undefined`: it is neither. */
export function parseJsonText(text: string): unknown {
  const plain = withoutMark(text);
  try {
    return JSON.parse(plain) as unknown;
  } catch {
    const errors: ParseError[] = [];
    const root = jsonc.parseTree(plain, errors, { allowTrailingComma: true });
    return errors.length > 0 || root === undefined ? undefined : valueOf(root);
  }
}

/** Whether a file's text is JSON as it stands, a byte order mark aside: no comments to keep. */
export function isStrictJson(text: string): boolean {
  try {
    JSON.parse(withoutMark(text));
    return true;
  } catch {
    return false;
  }
}

/** Whether two JSON values are the same, whatever the order of their keys. */
export const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => same(item, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  );
};

/** The indentation the file uses: its first indented line, else two spaces. */
function layoutOf(text: string) {
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
  return {
    insertSpaces: !indent.startsWith('\t'),
    tabSize: indent.startsWith('\t') ? 1 : indent.length,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
}

/**
 * `text`, a JSON object, changed so that it says `target`: only keys that differ are added,
 * replaced or removed, and everything else in the file stays as the user wrote it. Lists are
 * replaced whole, and so is an object whose order counts (`ordered`) and is another one.
 * `undefined` when `text` is not a JSON object.
 */
export function editJsonText(
  text: string,
  target: Record<string, unknown>,
  ordered: (path: readonly string[]) => boolean = () => false,
): string | undefined {
  let edited = withoutMark(text);
  const formattingOptions = layoutOf(edited);
  const set = (path: string[], value: unknown) => {
    edited = jsonc.applyEdits(edited, jsonc.modify(edited, path, value, { formattingOptions }));
  };
  const walk = (path: string[], from: Record<string, unknown>, to: Record<string, unknown>) => {
    for (const key of Object.keys(from)) {
      if (!Object.hasOwn(to, key)) set([...path, key], undefined);
    }
    for (const [key, value] of Object.entries(to)) {
      const before = Object.hasOwn(from, key) ? from[key] : undefined;
      const at = [...path, key];
      if (isPlainObject(before) && isPlainObject(value)) {
        // Written out, two objects with their keys in another order differ.
        if (!ordered(at)) walk(at, before, value);
        else if (JSON.stringify(before) !== JSON.stringify(value)) set(at, value);
      } else if (!Object.hasOwn(from, key) || !same(before, value)) set(at, value);
    }
  };
  const start = parseJsonText(edited);
  if (!isPlainObject(start)) return undefined;
  walk([], start, target);
  // Never trusted blindly: a file it could not change as asked is left to the caller.
  return same(parseJsonText(edited), target) ? edited : undefined;
}
