/** Plain-text rendering of values (toString semantics and text formats). */

import { bare, type CHType, decimalScale, dt64Precision, enumValues, inner, isNullable, time64Scale, tupleElements, typeTimezone } from '../types'
import { DecimalValue, decimalString, formatDate, formatDateTime, formatDateTime64, formatTime, isDynamicValue, rescaleBig } from './values'

export function floatText(v: number, float32 = false): string {
  if (Number.isNaN(v)) return 'nan'
  if (v === Number.POSITIVE_INFINITY) return 'inf'
  if (v === Number.NEGATIVE_INFINITY) return '-inf'
  if (float32) {
    const f = Math.fround(v)
    for (let p = 1; p <= 9; p++) {
      const s = f.toPrecision(p)
      if (Math.fround(Number(s)) === f) return normalizeExp(String(Number(s)))
    }
  }
  return normalizeExp(String(v))
}

function normalizeExp(s: string): string {
  return s.replace('e+', 'e')
}

export function decimalText(v: unknown, scale: number): string {
  // An exact decimal keeps every digit a double would lose.
  if (v instanceof DecimalValue) return decimalString(rescaleBig(v.unscaled, v.scale, scale), scale)
  // ClickHouse trims trailing zeros of decimals in text output.
  const fixed = (v as number).toFixed(scale)
  return scale > 0 ? fixed.replace(/\.?0+$/, '') || '0' : fixed
}

/**
 * Text of a value as `toString` renders it (no escaping).
 * Inside composite values strings are quoted: ['a','b'].
 */
export function valueText(v: unknown, t: CHType, tz: string, nested = false): string {
  if (v === null || v === undefined) return nested ? 'NULL' : '\\N'
  const b = bare(t)
  switch (b.base) {
    case 'Float32':
      return floatText(Number(v), true)
    case 'Float64':
      return floatText(Number(v))
    case 'BFloat16':
      // BFloat16 is a Float32 with a short mantissa: the server prints the shortest Float32 text.
      return floatText(Number(v), true)
    case 'Decimal':
    case 'Decimal32':
    case 'Decimal64':
    case 'Decimal128':
    case 'Decimal256':
      return decimalText(v, decimalScale(b))
    case 'Date':
      // Date is a UInt16 day count: anything before the epoch saturates to 1970-01-01.
      return quoteIf(formatDate(Math.max(0, Math.min(65535, Number(v)))), nested)
    case 'Date32':
      return quoteIf(formatDate(Number(v)), nested)
    case 'DateTime':
      return quoteIf(formatDateTime(Number(v), typeTimezone(b) ?? tz), nested)
    case 'DateTime64':
      return quoteIf(formatDateTime64(v, dt64Precision(b), typeTimezone(b) ?? tz), nested)
    case 'Time':
      return quoteIf(formatTime(Number(v)), nested)
    case 'Time64':
      return quoteIf(formatTime(Number(v), time64Scale(b)), nested)
    case 'Bool':
      return v ? 'true' : 'false'
    case 'Array': {
      const el = inner(b)
      return `[${(v as unknown[]).map((x) => valueText(x, el, tz, true)).join(',')}]`
    }
    case 'Tuple': {
      const els = tupleElements(b)
      return `(${(v as unknown[]).map((x, i) => valueText(x, els[i]?.type ?? b, tz, true)).join(',')})`
    }
    case 'Map': {
      const kt = inner(b, 0)
      const vt = inner(b, 1)
      return `{${[...(v as Map<unknown, unknown>)].map(([k, x]) => `${valueText(k, kt, tz, true)}:${valueText(x, vt, tz, true)}`).join(',')}}`
    }
    case 'Dynamic':
      // A Dynamic value prints as the type it holds.
      return isDynamicValue(v) ? valueText(v.value, v.type, tz, nested) : String(v)
    case 'AggregateFunction':
      // A state prints as its serialized bytes, quoted and escaped like a String inside arrays.
      return quoteIf(String(v), nested)
    case 'String':
    case 'FixedString':
    case 'UUID':
    case 'IPv4':
    case 'IPv6':
      return quoteIf(String(v), nested)
    case 'Enum8':
    case 'Enum16': {
      // Enum values may be held as the underlying number; print the member's name.
      if (typeof v === 'number') for (const [name, n] of enumValues(b)) if (n === v) return quoteIf(name, nested)
      return quoteIf(String(v), nested)
    }
    default:
      if (typeof v === 'number' && !Number.isInteger(v)) return floatText(v)
      return String(v)
  }
}

function quoteIf(s: string, nested: boolean): string {
  if (!nested) return s
  const esc = s.replace(
    /[\\'\t\n\r\b\f\0]/g,
    (c) => ({ '\\': '\\\\', "'": "\\'", '\t': '\\t', '\n': '\\n', '\r': '\\r', '\b': '\\b', '\f': '\\f', '\0': '\\0' })[c] as string
  )
  return `'${esc}'`
}

export const isNullableType = isNullable

/**
 * Raw bytes that were not valid UTF-8 live as lone low surrogates U+DC80-U+DCFF (surrogateescape,
 * set by the lexer). The server renders each such run as one replacement character.
 */
// Lone low surrogates (bytes that were not valid UTF-8) become U+FFFD; the second half of a real pair stays.
export const INVALID_BYTES = /(?<![\uD800-\uDBFF])[\uDC80-\uDCFF]+/g

/** A string as the server renders it: runs of invalid bytes become one U+FFFD each. */
export const validText = (s: string) => s.replace(INVALID_BYTES, String.fromCharCode(0xfffd))

/**
 * Bytes of a string: UTF-8, with lone low surrogates U+DC80-U+DCFF written back as the raw
 * byte they stand for, so a string that came from bytes round-trips unchanged.
 */
export function stringBytes(s: string): Uint8Array {
  const enc = new TextEncoder()
  const out: number[] = []
  for (const ch of s) {
    const c = ch.codePointAt(0) as number
    if (c >= 0xdc80 && c <= 0xdcff) out.push(c - 0xdc00)
    else out.push(...enc.encode(ch))
  }
  return Uint8Array.from(out)
}

/** The inverse of stringBytes: bytes as text, invalid UTF-8 bytes kept as lone low surrogates. */
export function bytesString(bytes: Uint8Array): string {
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

/** Bytes in a string, counting each surrogate-escaped raw byte as one. */
export function byteLength(s: string): number {
  let n = 0
  for (const ch of s) {
    const c = ch.codePointAt(0) as number
    n += c >= 0xdc80 && c <= 0xdcff ? 1 : c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}
