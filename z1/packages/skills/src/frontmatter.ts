/**
 * A frontmatter reader for `SKILL.md`, hand-rolled on purpose: the block holds
 * top-level `key: value` pairs, `>`/`|` block scalars, quotes and inline lists,
 * which is thirty lines of parsing and not worth a YAML dependency. It is also
 * the only parser, so the catalog, the prompt and the tool cannot disagree
 * about what a file says.
 */

export interface FrontmatterDiagnostic {
  /** 1-based line number inside the block: the first line after `---` is 1. */
  line: number
  text: string
}

export type FrontmatterValue = string | string[]

export interface FrontmatterParse {
  /** The file starts with a `---` line and closes it with another. */
  present: boolean
  /** Every key in file order, including the ones we accept and ignore. */
  keys: string[]
  fields: ReadonlyMap<string, FrontmatterValue>
  diagnostics: FrontmatterDiagnostic[]
  /** Everything after the closing `---`, with `\n` line endings. */
  body: string
}

const BLOCK_INDICATORS = new Set(['>', '>-', '>+', '|', '|-', '|+'])

/** `\r\n` and `\r` become `\n`: every real fixture is CRLF. */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

/** Quotes are removed, escapes are **not** interpreted: paths keep their `\`. */
function unwrapQuotes(value: string): string {
  if (value.length < 2) return value
  const first = value[0]
  const last = value[value.length - 1]
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1)
  }
  return value
}

function parseInlineList(value: string): string[] {
  const inner = value.slice(1, -1)
  return inner
    .split(',')
    .map((item) => unwrapQuotes(item.trim()))
    .filter((item) => item !== '')
}

function parseScalar(value: string): FrontmatterValue {
  if (value.startsWith('[') && value.endsWith(']')) return parseInlineList(value)
  return unwrapQuotes(value)
}

function chomp(joined: string, indicator: string): string {
  const stripped = joined.replace(/\s+$/, '')
  if (indicator.endsWith('+')) return joined
  if (indicator.endsWith('-')) return stripped
  // The default keeps one trailing newline, which the whitespace collapse in
  // the catalog then removes: `|` and `|-` yield the same description.
  return `${stripped}\n`
}

/**
 * Reads `source` into frontmatter fields plus the body. A file that does not
 * start with `---` or never closes the block is reported as `present: false`
 * rather than as a diagnostic: that is `no_frontmatter`, a skip code of its own.
 */
export function parseFrontmatter(source: string): FrontmatterParse {
  const text = normalizeNewlines(stripBom(source))
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') {
    return { present: false, keys: [], fields: new Map(), diagnostics: [], body: text }
  }
  let close = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === '---') {
      close = index
      break
    }
  }
  if (close === -1) {
    return { present: false, keys: [], fields: new Map(), diagnostics: [], body: text }
  }

  const block = lines.slice(1, close)
  const fields = new Map<string, FrontmatterValue>()
  const diagnostics: FrontmatterDiagnostic[] = []

  let index = 0
  while (index < block.length) {
    const raw = block[index] ?? ''
    const trimmed = raw.trim()
    if (trimmed === '') {
      index += 1
      continue
    }
    if (raw.startsWith('#')) {
      index += 1
      continue
    }
    if (raw.startsWith(' ') || raw.startsWith('\t')) {
      // A continuation that arrived before its key: nothing owns it.
      index += 1
      continue
    }

    const colon = raw.indexOf(':')
    if (colon <= 0) {
      diagnostics.push({ line: index + 1, text: raw })
      index += 1
      continue
    }

    const key = raw.slice(0, colon).trim()
    const value = raw.slice(colon + 1).trim()

    if (BLOCK_INDICATORS.has(value)) {
      const parts: string[] = []
      let next = index + 1
      while (next < block.length) {
        const line = block[next] ?? ''
        if (line.trim() === '') {
          parts.push('')
          next += 1
          continue
        }
        if (!line.startsWith(' ') && !line.startsWith('\t')) break
        parts.push(line.trim())
        next += 1
      }
      const separator = value.startsWith('>') ? ' ' : '\n'
      fields.set(key, chomp(parts.join(separator), value))
      index = next
      continue
    }

    if (value === '') {
      // A block list (`- read`) or a wrapped scalar. Both are read from the
      // indented lines that follow; the sequence form is what `allowed-tools`
      // uses in real packs.
      const parts: string[] = []
      let next = index + 1
      while (next < block.length) {
        const line = block[next] ?? ''
        if (line.trim() === '') {
          next += 1
          continue
        }
        if (!line.startsWith(' ') && !line.startsWith('\t')) break
        parts.push(line.trim())
        next += 1
      }
      const sequence = parts.filter((part) => /^-( |$)/.test(part))
      fields.set(
        key,
        sequence.length > 0 && sequence.length === parts.length
          ? sequence.map((part) => unwrapQuotes(part.slice(1).trim()))
          : parts.join(' '),
      )
      index = next
      continue
    }

    fields.set(key, parseScalar(value))
    index += 1
  }

  return {
    present: true,
    keys: [...fields.keys()],
    fields,
    diagnostics,
    body: lines.slice(close + 1).join('\n'),
  }
}
