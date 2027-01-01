/*
 * Line endings of text files: scripts need the ones their OS runs, and for any other text they say
 * nothing (Git changes them by itself on Windows).
 */

/** Scripts that must use LF (a CR breaks the shell) and ones Windows runs with CRLF. */
const LF_SCRIPT = /\.(sh|bash|zsh|fish|py|rb|pl|lua)$/i;
const CRLF_SCRIPT = /\.(bat|cmd)$/i;

const asLf = (text: string) => text.replace(/\r\n/g, '\n');

/** Line endings of scripts for this OS; every other file stays byte-for-byte. */
export function lineEndingsFor(
  platform: NodeJS.Platform,
  path: string,
  content: Uint8Array,
): Uint8Array {
  const crlf = platform === 'win32' && CRLF_SCRIPT.test(path);
  if (!crlf && !LF_SCRIPT.test(path)) return content;
  const lf = asLf(new TextDecoder().decode(content));
  return new TextEncoder().encode(crlf ? lf.replace(/\n/g, '\r\n') : lf);
}

/** Whether two texts are the same but for their line endings, which Git changes by itself. */
export const sameButLineEndings = (a: string, b: string): boolean => asLf(a) === asLf(b);
