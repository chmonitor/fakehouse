/** Tokenizer for the ClickHouse SQL dialect. */

import { CHError } from '../errors'

export type TokenKind = 'ident' | 'qident' | 'number' | 'string' | 'op' | 'param' | 'eof'

export interface Token {
  kind: TokenKind
  /** Identifier text (unquoted), operator, number source, or decoded string. */
  value: string
  pos: number
  /** For `param` tokens: `{name:Type}`. */
  param?: { name: string; type: string }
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

function decodeString(sql: string, start: number, quote: string): { value: string; end: number } {
  let out = ''
  let i = start + 1
  while (i < sql.length) {
    const c = sql[i] as string
    if (c === '\\') {
      const n = sql[i + 1] as string
      const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', f: '\f', a: '\x07', v: '\v', e: '\x1b' }
      if (n === 'x' && /^[0-9a-fA-F]{2}/.test(sql.slice(i + 2, i + 4))) {
        out += String.fromCharCode(Number.parseInt(sql.slice(i + 2, i + 4), 16))
        i += 4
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
      return { value: out, end: i + 1 }
    }
    out += c
    i++
  }
  throw syntaxError(sql, start)
}

export function tokenize(sql: string): Token[] {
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
    if (c === "'") {
      const { value, end } = decodeString(sql, i, "'")
      tokens.push({ kind: 'string', value, pos: i })
      i = end
      continue
    }
    if (c === '`' || c === '"') {
      const { value, end } = decodeString(sql, i, c)
      tokens.push({ kind: 'qident', value, pos: i })
      i = end
      continue
    }
    if (c === '{') {
      const m = /^\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^}]+?)\s*\}/.exec(sql.slice(i))
      if (m) {
        tokens.push({ kind: 'param', value: m[0], pos: i, param: { name: m[1] as string, type: m[2] as string } })
        i += m[0].length
        continue
      }
    }
    const prev = tokens[tokens.length - 1]
    const afterDot = prev?.kind === 'op' && prev.value === '.'
    const num = /^(0x[0-9a-fA-F]+|0b[01]+|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)/.exec(sql.slice(i))
    if (
      num &&
      (/\d/.test(c) ||
        (c === '.' &&
          /\d/.test(sql[i + 1] ?? '') &&
          !(prev && (prev.kind === 'ident' || prev.kind === 'qident' || (prev.kind === 'op' && (prev.value === ')' || prev.value === ']'))))))
    ) {
      // `t.1` is a tuple element access: lex the digits alone.
      const text = afterDot ? (/^\d+/.exec(sql.slice(i)) as RegExpExecArray)[0] : num[0]
      tokens.push({ kind: 'number', value: text, pos: i })
      i += text.length
      continue
    }
    const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(sql.slice(i))
    if (id) {
      tokens.push({ kind: 'ident', value: id[0], pos: i })
      i += id[0].length
      continue
    }
    const op = OPS.find((o) => sql.startsWith(o, i))
    if (op) {
      tokens.push({ kind: 'op', value: op, pos: i })
      i += op.length
      continue
    }
    throw syntaxError(sql, i)
  }
  tokens.push({ kind: 'eof', value: '', pos: sql.length })
  return tokens
}

export { syntaxError }
