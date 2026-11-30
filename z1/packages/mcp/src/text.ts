/**
 * Foreign bytes becoming text z1 owns.
 *
 * A server's stderr, its JSON-RPC error messages and its tool names all arrive
 * as bytes a stranger chose, and three of them are rendered where a *terminal*
 * reads them: a model-visible error message quoted into a console line, a
 * `Z1_MCP_DEBUG=1` mirror on the host's stderr, an approval preview. A server
 * that writes `\x1b]0;title\x07` there does not colour the output — it rewrites
 * the window title of the row the user is being asked to approve in, and a
 * carriage return lets it overwrite the question it is answering.
 *
 * So there is exactly one boundary, here: printable characters survive
 * unchanged, everything a terminal may act on instead of printing becomes
 * `\u{XXXX}`. The two shapes that survive this and still cost someone something
 * are handled by the choice of the set below — a log forgery needs a line start,
 * and after this a line start cannot be manufactured from inside one line.
 *
 * What this deliberately does **not** do is filter text that only a model reads
 * as data: a tool result's own text is the server's answer and is passed through
 * unchanged, because escaping it would corrupt a legitimate payload (§C.4).
 *
 * @module @z1/mcp/text
 */

/**
 * Everything a terminal or a log reader treats as control rather than content.
 *
 * - C0 controls (`\u0000`–`\u001F`): the newline that forges a log line, the
 *   carriage return that rewrites a row, the escape that starts a sequence.
 * - DEL and C1 controls (`\u007F`–`\u009F`): the 8-bit CSI (`\u009B`) is an
 *   escape sequence on the terminals that honour it.
 * - Lone surrogates: a torn character is not printable and must not become a
 *   replacement character inside a message a person has to read.
 * - `\u2028`/`\u2029`: line separators some renderers honour as newlines.
 * - Bidi overrides and zero-width marks: they reorder or hide the text around
 *   them, which is how `evil` is made to read as `live`.
 * - The soft hyphen and the byte-order mark: invisible, and only ever a way to
 *   make two identical-looking strings differ.
 */
const NON_PRINTABLE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF\uD800-\uDFFF]/gu

/**
 * Render a foreign string so it cannot act on the terminal that shows it.
 *
 * `limit` caps the number of **source** characters, so a server cannot grow a
 * log line by sending a megabyte of escapes: the escaped form is at most eight
 * times the limit (`\u{XXXX}` for every character), and a bounded caller stays
 * bounded.
 */
export function sanitizeText(value: string, limit?: number): string {
  const cut =
    limit === undefined || value.length <= limit
      ? value
      : `${value.slice(0, Math.max(0, limit - 1))}…`
  return cut.replace(NON_PRINTABLE, (character) => escapeCharacter(character))
}

/** `\u{001B}` — the same escape syntax a JS string literal would use. */
function escapeCharacter(character: string): string {
  const code = character.codePointAt(0) ?? 0
  return `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`
}
