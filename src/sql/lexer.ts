import { CHError } from '../errors'

export type TokenKind = 'ident' | 'qident' | 'number' | 'string' | 'op' | 'param' | 'eof'

export interface Token {
  kind: TokenKind
  /** Identifier text (unquoted), operator, number source, or decoded string. */
  value: string
  pos: number
  /** Offset just past the token's raw text. */
  end: number
  /** For `param` tokens: `{name:Type}`. */
  param?: { name: string; type: string }
  /** For `string` tokens: written as a binary (`b`) or hex (`x`) literal. */
  binary?: 'b' | 'x'
}

const OPS = [
  '->',
  '<=>',
  '<>',
  '!=',
  '>=',
  '<=',
  '==',
  '||',
  '::',
  '(',
  ')',
  '[',
  ']',
  ',',
  '.',
  '+',
  '-',
  '*',
  '/',
  '%',
  '=',
  '<',
  '>',
  '?',
  ':',
  ';',
  '{',
  '}',
  // U+2212 MINUS SIGN is accepted as a minus from 24.8 on (the parser decides by version).
  '−',
]

/** A parse failure; the engine rewrites the message in the dialect of the target version. */
export class SyntaxFailure extends CHError {
  constructor(
    readonly position: number,
    readonly token: string,
    readonly near: string
  ) {
    super(62, `Syntax error: failed at position ${position} (${token}): ${near}`)
  }
}

function syntaxError(sql: string, pos: number): CHError {
  const near = sql.slice(pos, pos + 30)
  return new SyntaxFailure(pos + 1, near.split(/\s/)[0] || 'end of query', near)
}

/**
 * Text with \\xNN escapes at the given offsets: the server holds raw bytes, valid UTF-8 sequences
 * become characters and every other byte a lone low surrogate U+DC00+b (surrogateescape), so bytes
 * survive unchanged and stay distinct from real characters such as U+00F1.
 */
function utf8Escapes(out: string, at: Set<number>): string {
  const enc = new TextEncoder()
  const bytes: number[] = []
  for (let j = 0; j < out.length; j++) {
    if (at.has(j)) bytes.push(out.charCodeAt(j))
    else {
      const cp = out.codePointAt(j) as number
      const ch = String.fromCodePoint(cp)
      bytes.push(...enc.encode(ch))
      j += ch.length - 1
    }
  }
  let text = ''
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i] as number
    if (b < 0x80) {
      text += String.fromCharCode(b)
      i++
      continue
    }
    const extra = b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1
    if (extra > 0 && i + extra < bytes.length) {
      let cp = b & (0xff >> (extra + 2))
      let ok = true
      for (let j = 1; j <= extra; j++) {
        const c = bytes[i + j] as number
        if (c < 0x80 || c > 0xbf) {
          ok = false
          break
        }
        cp = (cp << 6) | (c & 0x3f)
      }
      const min = extra === 1 ? 0x80 : extra === 2 ? 0x800 : 0x10000
      if (ok && cp >= min && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        text += String.fromCodePoint(cp)
        i += extra + 1
        continue
      }
    }
    text += String.fromCharCode(0xdc00 + b)
    i++
  }
  return text
}

function decodeString(sql: string, start: number, quote: string, legacyHexEscape: boolean): { value: string; end: number } {
  let out = ''
  let esc: Set<number> | undefined
  let i = start + 1
  while (i < sql.length) {
    const c = sql[i] as string
    if (c === '\\') {
      const n = sql[i + 1] as string
      const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', f: '\f', a: '\x07', v: '\v', e: '\x1b' }
      if (n === 'x' && /^[0-9a-fA-F]{2}/.test(sql.slice(i + 2, i + 4))) {
        esc ??= new Set()
        esc.add(out.length)
        out += String.fromCharCode(Number.parseInt(sql.slice(i + 2, i + 4), 16))
        i += 4
        continue
      }
      // A single hex digit read as '?' before 25.8, and the old reader dropped the rest of the
      // literal; since 25.8 it is a syntax error.
      if (n === 'x' && /^[0-9a-fA-F]/.test(sql[i + 2] ?? '')) {
        if (!legacyHexEscape) throw syntaxError(sql, i)
        out += '?'
        i += 3
        while (i < sql.length) {
          if (sql[i] === '\\') i += 2
          else if (sql[i] === quote) break
          else i++
        }
        continue
      }
      // Like ClickHouse: known escapes decode, \\ \' " ` / = drop the backslash,
      // and any other \c keeps it (so regexes such as '\d+' work unescaped).
      out += map[n] ?? (/[\\'"`/=]/.test(n) ? n : `\\${n}`)
      i += 2
      continue
    }
    if (c === quote) {
      if (sql[i + 1] === quote) {
        out += quote
        i += 2
        continue
      }
      return { value: esc ? utf8Escapes(out, esc) : out, end: i + 1 }
    }
    out += c
    i++
  }
  throw syntaxError(sql, start)
}

export function tokenize(sql: string, legacyHexEscape = false, unicodeQuotes = false): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < sql.length) {
    const c = sql[i] as string
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      continue
    }
    if (c === '#' && (sql[i + 1] === ' ' || sql[i + 1] === '!')) {
      while (i < sql.length && sql[i] !== '\n') i++
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      if (end < 0) throw syntaxError(sql, i)
      i = end + 2
      continue
    }
    // $tag$ ... $tag$ takes the text as is; b'0101' and x'4a' are binary strings (UTF-8 when valid, else one char per byte).
    const rest = sql.slice(i, i + 4096)
    const doc = /^\$([A-Za-z_]\w*)?\$/.exec(rest)
    const bin = /^(?:([bB])'([01]*)'|[xX]'([\da-fA-F]*)')/.exec(rest)
    if (doc || bin) {
      let value: string
      let len: number
      let binary: 'b' | 'x' | undefined
      if (doc) {
        const close = sql.indexOf(doc[0], i + doc[0].length)
        if (close < 0) throw syntaxError(sql, i)
        value = sql.slice(i + doc[0].length, close)
        len = close + doc[0].length - i
      } else {
        const b = bin as RegExpExecArray
        binary = b[1] ? 'b' : 'x'
        const raw = b[1] ? (b[2] as string) : (b[3] as string)
        const size = b[1] ? 8 : 2
        // A binary literal is an integer: leading zero bits do not count toward its byte length.
        const bits = b[1] ? raw.replace(/^0+/, '') : raw
        const digits = bits.padStart(Math.ceil(bits.length / size) * size, '0') || (raw ? '0'.repeat(size) : '')
        const bytes = Uint8Array.from(digits.match(b[1] ? /.{8}/g : /../g) ?? [], (x) => Number.parseInt(x, b[1] ? 2 : 16))
        value = new TextDecoder().decode(bytes)
        if (value.includes('\ufffd')) value = String.fromCharCode(...bytes)
        len = b[0].length
      }
      tokens.push({ kind: 'string', value, pos: i, end: i + len, binary })
      i += len
      continue
    }
    if (unicodeQuotes && (c === '‘' || c === '’' || c === '“' || c === '”')) {
      // 24.8+ also reads typographic quotes: ‘…’ for strings, “…” for identifiers.
      const string = c === '‘' || c === '’'
      const close = string ? (c === '‘' ? '’' : '‘') : c === '“' ? '”' : '“'
      const { value, end } = decodeString(sql, i, close, legacyHexEscape)
      tokens.push({ kind: string ? 'string' : 'qident', value, pos: i, end })
      i = end
      continue
    }
    if (c === "'") {
      const { value, end } = decodeString(sql, i, "'", legacyHexEscape)
      tokens.push({ kind: 'string', value, pos: i, end })
      i = end
      continue
    }
    if (c === '`' || c === '"') {
      const { value, end } = decodeString(sql, i, c, legacyHexEscape)
      tokens.push({ kind: 'qident', value, pos: i, end })
      i = end
      continue
    }
    if (c === '{') {
      const m = /^\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^}]+?)\s*\}/.exec(sql.slice(i))
      if (m) {
        tokens.push({ kind: 'param', value: m[0], pos: i, end: i + m[0].length, param: { name: m[1] as string, type: m[2] as string } })
        i += m[0].length
        continue
      }
    }
    // @@name: a MySQL global variable, resolved as 0 when unknown.
    if (c === '@' && sql[i + 1] === '@') {
      const m = /^@@[A-Za-z_][A-Za-z0-9_$.]*/.exec(sql.slice(i))
      if (m) {
        tokens.push({ kind: 'ident', value: m[0], pos: i, end: i + m[0].length })
        i += m[0].length
        continue
      }
    }
    const prev = tokens[tokens.length - 1]
    const afterDot = prev?.kind === 'op' && prev.value === '.'
    const num = /^(0[xX][\da-fA-F_]+(\.[\da-fA-F_]*)?([pP][+-]?\d[\d_]*)?|0[bB][01_]+|(\d[\d_]*\.?[\d_]*|\.\d[\d_]*)([eE][+-]?\d[\d_]*)?)/.exec(sql.slice(i))
    if (
      num &&
      (/\d/.test(c) ||
        (c === '.' &&
          /\d/.test(sql[i + 1] ?? '') &&
          !(prev && (prev.kind === 'ident' || prev.kind === 'qident' || (prev.kind === 'op' && (prev.value === ')' || prev.value === ']'))))))
    ) {
      // `t.1` is a tuple element access: lex the digits alone.
      const text = afterDot ? (/^\d+/.exec(sql.slice(i)) as RegExpExecArray)[0] : num[0]
      // A stray underscore or a letter glued to a number reads as an identifier, which does not exist.
      if (!afterDot && /_\./.test(text)) throw syntaxError(sql, i)
      if (!afterDot && (/__|_$|^0[xXbB]_/.test(text) || (/^0x/i.test(text) ? /_p|p_/i : /_e|e_/i).test(text) || /[A-Za-z_]/.test(sql[i + text.length] ?? ''))) {
        throw new CHError(47, `Unknown expression identifier \`${text}\` in scope SELECT ${text}`)
      }
      tokens.push({ kind: 'number', value: text, pos: i, end: i + text.length })
      i += text.length
      continue
    }
    const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(sql.slice(i))
    if (id) {
      tokens.push({ kind: 'ident', value: id[0], pos: i, end: i + id[0].length })
      i += id[0].length
      continue
    }
    const op = OPS.find((o) => sql.startsWith(o, i))
    if (op) {
      tokens.push({ kind: 'op', value: op, pos: i, end: i + op.length })
      i += op.length
      continue
    }
    throw syntaxError(sql, i)
  }
  tokens.push({ kind: 'eof', value: '', pos: sql.length, end: sql.length })
  return tokens
}

export { syntaxError }
