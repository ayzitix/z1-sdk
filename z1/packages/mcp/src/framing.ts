/**
 * Newline-delimited JSON-RPC framing, and nothing else.
 *
 * stdio MCP is one JSON message per line, UTF-8, with no `Content-Length`
 * header (that is the LSP framing, not this). Three rules make a real child
 * tolerable:
 *
 * - A **partial line is buffered** until its newline, and stdout is decoded
 *   through a `StringDecoder` upstream in `stdio.ts`, so a multi-byte character
 *   split across two chunks survives.
 * - A line that does **not parse as JSON is skipped**, not fatal. Servers print
 *   banners, `npm notice` lines and stack traces to stdout; that must not kill a
 *   working connection.
 * - A line over {@link MAX_FRAME_BYTES} **does** kill the connection. Memory is
 *   the asset here, not the sequence number: the buffer is dropped as soon as
 *   the cap is passed and only the byte count keeps growing, so the message can
 *   name the real size without ever holding it.
 *
 * @module @z1/mcp/framing
 */

/** The most one line may be before the connection is killed. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024

/** Where finished lines go; `overflow` closes the connection. */
export interface FrameSink {
  /** One complete, non-blank line without its trailing newline. */
  line(text: string): void
  /** One line exceeded {@link MAX_FRAME_BYTES}; `bytes` is what it would have been. */
  overflow(bytes: number): void
}

/**
 * Split one stdout stream into lines.
 *
 * `write` may be called with any chunk boundary; a line is delivered only when
 * its newline arrives. After an overflow the framer is dead: it keeps counting
 * the offending line so the message can name the size, delivers nothing else,
 * and never retains the bytes.
 */
export class LineFramer {
  readonly #sink: FrameSink
  /** Text of the line being assembled; emptied when it overflows. */
  #pending = ''
  #pendingBytes = 0
  #overflowed = false
  /** Bytes of the offending line, still growing while it is discarded. */
  #overflowBytes = 0
  #dead = false

  constructor(sink: FrameSink) {
    this.#sink = sink
  }

  /** True once the connection can no longer carry a message. */
  get dead(): boolean {
    return this.#dead
  }

  write(chunk: string): void {
    if (this.#dead) return
    let start = 0
    for (;;) {
      const newline = chunk.indexOf('\n', start)
      if (newline < 0) {
        this.#take(chunk.slice(start))
        return
      }
      this.#take(chunk.slice(start, newline))
      this.#finishLine()
      if (this.#dead) return
      start = newline + 1
    }
  }

  /** Flush a last line a child wrote without a trailing newline. */
  end(): void {
    if (this.#dead) return
    if (this.#overflowed || this.#pending.length > 0) this.#finishLine()
  }

  #take(piece: string): void {
    if (piece.length === 0) return
    const bytes = Buffer.byteLength(piece, 'utf8')
    if (this.#overflowed) {
      this.#overflowBytes += bytes
      return
    }
    this.#pending += piece
    this.#pendingBytes += bytes
    if (this.#pendingBytes <= MAX_FRAME_BYTES) return
    // Over the cap: the bytes are dropped here, and only the count survives.
    this.#overflowed = true
    this.#overflowBytes = this.#pendingBytes
    this.#pending = ''
    this.#pendingBytes = 0
  }

  #finishLine(): void {
    if (this.#overflowed) {
      const bytes = this.#overflowBytes
      this.#reset()
      this.#dead = true
      this.#sink.overflow(bytes)
      return
    }
    let line = this.#pending
    this.#reset()
    // A `\r\n` child is fine; the carriage return is not part of the message.
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line.trim() === '') return
    this.#sink.line(line)
  }

  #reset(): void {
    this.#pending = ''
    this.#pendingBytes = 0
    this.#overflowed = false
    this.#overflowBytes = 0
  }
}

/**
 * One line as a JSON value, or `undefined` when it is not JSON at all.
 *
 * The caller decides what a non-object value means; this only answers "is this
 * a message or a banner". `1` and `"text"` are valid JSON and are returned:
 * dropping them here would hide a malformed message, and the session already
 * refuses anything that is not an object.
 */
export function parseFrame(line: string): unknown {
  try {
    return JSON.parse(line) as unknown
  } catch {
    return undefined
  }
}

/** One line of a JSON-RPC stream, ready to send. */
export function encodeFrame(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}
