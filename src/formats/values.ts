/** Per-format value serialisation. Values follow src/engine/values.ts conventions. */

import { byteLength, decimalText, floatText, validText, valueText } from '../engine/text'
import { bare, type CHType, decimalScale, inner, isDecimal, isFloat, isInt, tupleElements, typeTimezone } from '../types'

export const NULL_GLYPH = 'ᴺᵁᴸᴸ'

const SIXTY_FOUR = /^U?Int(64|128|256)$/

/** JSON string literal as ClickHouse writes it (escapes `/`, control characters as \uXXXX). */
export function jsonString(s: string): string {
  s = validText(s)
  if (!needsJsonEscape(s)) return `"${s}"`
  let out = '"'
  for (const ch of s) {
    const c = ch.codePointAt(0) as number
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '/') out += '\\/'
    else if (ch === '\b') out += '\\b'
    else if (ch === '\f') out += '\\f'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, '0').toUpperCase()}`
    else out += ch
  }
  return `${out}"`
}

function needsJsonEscape(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20 || c === 0x22 || c === 0x2f || c === 0x5c || c === 0x7f) return true
  }
  return false
}

export interface JsonOpts {
  quote64: boolean
  tz: string
  /** Pretty-print composites at this indent (tabs) or inline when undefined. */
  indent?: number
  /** Keep arrays of scalars on one line even when pretty-printing. */
  inlineScalarArrays?: boolean
}

const isComposite = (t: CHType) => /^(Array|Tuple|Map)$/.test(bare(t).base)

export function jsonValue(v: unknown, t: CHType, o: JsonOpts): string {
  if (v === null || v === undefined) return 'null'
  const b = bare(t)
  if (b.base === 'Bool') return v ? 'true' : 'false'
  if (isInt(b)) {
    const text = typeof v === 'bigint' ? v.toString() : String(Math.trunc(Number(v)))
    return SIXTY_FOUR.test(b.base) && o.quote64 ? `"${text}"` : text
  }
  if (isFloat(b)) {
    const n = Number(v)
    return Number.isFinite(n) ? (b.base === 'BFloat16' ? floatText(n, true) : floatText(n, b.base === 'Float32')) : 'null'
  }
  if (isDecimal(b)) return decimalText(Number(v), decimalScale(b))
  if (b.base === 'Array' || b.base === 'Tuple' || b.base === 'Map') return jsonComposite(v, b, o)
  return jsonString(fixedPad(b)(valueText(v, b, typeTimezone(b) ?? o.tz)))
}

/** FixedString(N) holds N bytes: the server pads shorter values with zero bytes. */
function fixedPad(b: CHType): (s: string) => string {
  if (b.base !== 'FixedString') return (s) => s
  const n = Number((b.args[0] as { lit: string }).lit)
  return (s) => {
    const k = n - byteLength(s)
    return k > 0 ? s + '\0'.repeat(k) : s
  }
}

/**
 * jsonValue with the type resolved once: formats call this per column, then
 * the returned writer per row.
 */
export function jsonWriter(t: CHType, o: JsonOpts): (v: unknown) => string {
  const b = bare(t)
  if (b.base === 'Bool') return (v) => (v === null || v === undefined ? 'null' : v ? 'true' : 'false')
  if (isInt(b)) {
    const quote = SIXTY_FOUR.test(b.base) && o.quote64
    return (v) => {
      if (v === null || v === undefined) return 'null'
      const text = typeof v === 'bigint' ? v.toString() : String(Math.trunc(Number(v)))
      return quote ? `"${text}"` : text
    }
  }
  if (isFloat(b)) {
    const text = (n: number) => floatText(n, b.base === 'Float32' || b.base === 'BFloat16')
    return (v) => {
      if (v === null || v === undefined) return 'null'
      const n = Number(v)
      return Number.isFinite(n) ? text(n) : 'null'
    }
  }
  if (isDecimal(b)) {
    const scale = decimalScale(b)
    return (v) => (v === null || v === undefined ? 'null' : decimalText(Number(v), scale))
  }
  if (b.base === 'Array' || b.base === 'Tuple' || b.base === 'Map' || b.base === 'Nested')
    return (v) => (v === null || v === undefined ? 'null' : jsonComposite(v, b, o))
  const tz = typeTimezone(b) ?? o.tz
  const pad = fixedPad(b)
  return (v) => (v === null || v === undefined ? 'null' : jsonString(pad(valueText(v, b, tz))))
}

function jsonComposite(v: unknown, b: CHType, o: JsonOpts): string {
  let items: string[]
  let open = '['
  let close = ']'
  let scalars = false
  if (b.base === 'Array' || b.base === 'Nested') {
    // Nested values are arrays of named tuples.
    const el = b.base === 'Nested' ? ({ base: 'Tuple', args: b.args } as CHType) : inner(b)
    scalars = !isComposite(el)
    items = (v as unknown[]).map((x) => jsonValue(x, el, nested(o)))
  } else if (b.base === 'Tuple') {
    const els = tupleElements(b)
    const named = els.length > 0 && els.every((e) => e.name)
    const vals = v as unknown[]
    if (named) {
      open = '{'
      close = '}'
      items = els.map((e, i) => `${jsonString(e.name as string)}:${o.indent !== undefined ? ' ' : ''}${jsonValue(vals[i], e.type, nested(o))}`)
    } else items = els.map((e, i) => jsonValue(vals[i], e.type, nested(o)))
  } else {
    open = '{'
    close = '}'
    const kt = inner(b, 0)
    const vt = inner(b, 1)
    items = [...(v as Map<unknown, unknown>)].map(([k, x]) => {
      const key = jsonString(valueText(k, kt, o.tz))
      return `${key}:${o.indent !== undefined ? ' ' : ''}${jsonValue(x, vt, nested(o))}`
    })
  }
  if (o.indent === undefined || (scalars && o.inlineScalarArrays) || items.length === 0) return `${open}${items.join(',')}${close}`
  const pad = '\t'.repeat(o.indent + 1)
  return `${open}\n${items.map((x) => pad + x).join(',\n')}\n${'\t'.repeat(o.indent)}${close}`
}

const nested = (o: JsonOpts): JsonOpts => (o.indent === undefined ? o : { ...o, indent: o.indent + 1 })

/** TSV/Markdown cell: toString text with TSV escaping for top-level strings. */
export function tsvValue(v: unknown, t: CHType, tz: string, raw = false): string {
  if (v === null || v === undefined) return '\\N'
  const text = valueText(v, bare(t), typeTimezone(bare(t)) ?? tz)
  if (raw || !isTextual(t)) return text
  return escapeTsv(text)
}

export const escapeTsv = (s: string) =>
  s.replace(
    /[\\\t\n\r\b\f\0']/g,
    (c) => ({ '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r', '\b': '\\b', '\f': '\\f', '\0': '\\0', "'": "\\'" })[c] as string
  )

/** Types whose text form is an arbitrary string (escaped by text formats). */
export const isTextual = (t: CHType) => /^(String|FixedString|Enum8|Enum16)$/.test(bare(t).base)

/** Plain toString text (Vertical, Pretty, XML, JSONStrings). */
export function plainValue(v: unknown, t: CHType, tz: string, nullText = NULL_GLYPH): string {
  if (v === null || v === undefined) return nullText
  return valueText(v, bare(t), typeTimezone(bare(t)) ?? tz)
}

/** Values format: SQL literals. */
export function sqlValue(v: unknown, t: CHType, tz: string): string {
  if (v === null || v === undefined) return 'NULL'
  const b = bare(t)
  const text = valueText(v, b, typeTimezone(b) ?? tz, true)
  return text
}

/** CSV fields (tuples spread into several fields). */
export function csvFields(v: unknown, t: CHType, tz: string): string[] {
  if (v === null || v === undefined) return ['\\N']
  const b = bare(t)
  if (b.base === 'Tuple') return tupleElements(b).flatMap((e, i) => csvFields((v as unknown[])[i], e.type, tz))
  const text = valueText(v, b, typeTimezone(b) ?? tz)
  if (isInt(b) || isFloat(b) || isDecimal(b) || b.base === 'Bool') return [text]
  return [`"${text.replace(/"/g, '""')}"`]
}

/** Right-align numbers and time types in Pretty and Markdown. */
export function alignRight(t: CHType): boolean {
  const b = bare(t)
  return isInt(b) || isFloat(b) || isDecimal(b) || /^(Date|Date32|DateTime|DateTime64)$/.test(b.base)
}
