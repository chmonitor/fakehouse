/**
 * Runtime value helpers. Representation:
 *   integers/floats → number (bigint only for literals beyond 2^53),
 *   Decimal → DecimalValue: a scaled integer (a double loses 128/256-bit digits)
 *   Date/Date32 → days since epoch, DateTime → epoch seconds,
 *   DateTime64 → DateTime64Value: Int64 ticks at the type's precision (a
 *     double cannot hold nanoseconds at today's epoch)
 *   Bool → boolean, Array/Tuple → JS array, Map → Map, NULL → null
 *   String/FixedString/UUID/IPv4/IPv6/Enum → string
 */

import { CHError } from '../errors'
import { bare, type CHType, decimalScale, dt64Precision, INT_BITS, isUnsigned, typeTimezone, typeToString } from '../types'

const DAY = 86400

/**
 * An exact DateTime64 value: a signed Int64 tick count at a decimal precision.
 * The sub-second digits live in the integer ticks, so every digit a
 * DateTime64(p) can hold survives arithmetic and formatting.
 */
export class DateTime64Value {
  constructor(
    readonly ticks: bigint,
    readonly precision: number
  ) {}
  /** Approximate epoch seconds, so generic numeric code keeps working. */
  valueOf(): number {
    return Number(this.ticks) / 10 ** this.precision
  }
  toString(): string {
    return String(this.valueOf())
  }
}

/**
 * An exact Decimal value: a scaled integer. The scale travels with the value
 * because the same engine value is compared, grouped and formatted without its
 * type at hand; 128- and 256-bit decimals do not fit a double.
 */
export class DecimalValue {
  constructor(
    readonly unscaled: bigint,
    readonly scale: number
  ) {}
  /** Approximate numeric value, so generic numeric code keeps working. */
  valueOf(): number {
    return Number(`${this.unscaled}e-${this.scale}`)
  }
  toString(): string {
    return decimalString(this.unscaled, this.scale)
  }
  toJSON(): string {
    return this.toString()
  }
}

export const isDecimalValue = (v: unknown): v is DecimalValue => v instanceof DecimalValue

/**
 * A Dynamic value: the runtime type travels with the value, since a Dynamic
 * column's static type says nothing about what each row holds.
 */
export class DynamicValue {
  constructor(
    readonly value: unknown,
    readonly type: CHType
  ) {}
  toString(): string {
    return this.value === null || this.value === undefined ? '' : String(this.value)
  }
  toJSON(): unknown {
    return this.value
  }
}

export const isDynamicValue = (v: unknown): v is DynamicValue => v instanceof DynamicValue

/** Move a scaled integer to another scale, truncating toward zero (bigint division does). */
export function rescaleBig(n: bigint, from: number, to: number): bigint {
  if (to === from) return n
  if (to > from) return n * 10n ** BigInt(to - from)
  return n / 10n ** BigInt(from - to)
}

/** Exact unscaled integer of a decimal-ish value at `scale`, truncating toward zero. */
export function decimalOperand(v: unknown, scale: number): bigint {
  if (v instanceof DecimalValue) return rescaleBig(v.unscaled, v.scale, scale)
  if (typeof v === 'bigint') return v * 10n ** BigInt(scale)
  if (typeof v === 'boolean') return BigInt(v) * 10n ** BigInt(scale)
  return scaleRound(toNumber(v), scale)
}

/** Decimal text with trailing zeros trimmed, as ClickHouse's toString renders it. */
export function decimalString(n: bigint, scale: number): string {
  const neg = n < 0n
  const digits = (neg ? -n : n).toString()
  const sign = neg ? '-' : ''
  if (scale <= 0) return `${sign}${digits}${'0'.repeat(-scale)}`
  const padded = digits.padStart(scale + 1, '0')
  const frac = padded.slice(-scale).replace(/0+$/, '')
  return `${sign}${padded.slice(0, -scale)}${frac ? `.${frac}` : ''}`
}

/** Scaled integer of decimal text (with an optional exponent), truncated toward zero; null when it does not parse. */
export function parseDecimalScaled(text: string, scale: number): bigint | null {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text.trim())
  if (!m || (!m[2] && !m[3])) return null
  const digits = BigInt((m[2] || '') + (m[3] || ''))
  const shift = (m[4] ? Number.parseInt(m[4], 10) : 0) - (m[3]?.length ?? 0) + scale
  const n = shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift)
  return m[1] === '-' ? -n : n
}

/** Unscaled integer and scale of a decimal-ish value; a plain value takes its type's scale. */
export function decimalParts(v: unknown, typeScale: number): { n: bigint; scale: number } {
  if (v instanceof DecimalValue) return { n: v.unscaled, scale: v.scale }
  if (typeof v === 'bigint') return { n: v, scale: typeScale }
  return { n: scaleRound(toNumber(v), typeScale), scale: typeScale }
}

/** Exact comparison of two scaled integers, extending both to a common scale. */
export function compareBig(a: bigint, as: number, b: bigint, bs: number): number {
  const s = Math.max(as, bs)
  const x = a * 10n ** BigInt(s - as)
  const y = b * 10n ** BigInt(s - bs)
  return x < y ? -1 : x > y ? 1 : 0
}

const pow10 = (p: number) => 10n ** BigInt(p)
/** Integer division rounding toward negative infinity. */
export const floorDivBig = (a: bigint, b: bigint): bigint => {
  const q = a / b
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q
}

/** Ticks at precision p of text read as a date/time, exact in its fraction digits. */
export function textTicks(text: string, tz: string, major: number, now: number, p: number): bigint {
  const r = parseDateTime64Text(text, tz, major, now, p)
  return 'ticks' in r ? r.ticks : scaleRound(parseDateTime(text, tz) ?? 0, p)
}

/** Exact ticks at precision p of a time-like or string value. */
export function timeTicks(val: unknown, t: CHType, p: number, tz: string, major: number, now: number): bigint {
  const b = bare(t).base
  if (b === 'DateTime64') return dt64Ticks(val, p)
  if (b === 'String' || b === 'FixedString') return textTicks(String(val), tz, major, now, p)
  // Date and DateTime are whole seconds; a number keeps its fraction as exactly as the double holds it.
  return scaleRound(toEpochSeconds(val, t, tz), p)
}

export const isDateTime64Value = (v: unknown): v is DateTime64Value => v instanceof DateTime64Value

/** Ticks of a DateTime64 value (or plain epoch seconds) at precision p; extra digits round down, like the Int64 ticks. */
export function dt64Ticks(v: unknown, p: number): bigint {
  if (v instanceof DateTime64Value) {
    if (v.precision === p) return v.ticks
    return v.precision < p ? v.ticks * pow10(p - v.precision) : floorDivBig(v.ticks, pow10(v.precision - p))
  }
  return scaleRound(Number(v), p)
}

/**
 * Ticks at precision p with the server's narrowing rule: 24.x and 25.x round a
 * positive value, every other version truncates it; negatives always round down.
 */
export function dt64Convert(v: unknown, p: number, major: number): bigint {
  const from = v instanceof DateTime64Value ? v.precision : p
  const ticks = dt64Ticks(v, from)
  if (from <= p) return ticks * pow10(p - from)
  const diff = pow10(from - p)
  if (ticks >= 0n) return major >= 24 && major < 26 ? (ticks + diff / 2n) / diff : ticks / diff
  return floorDivBig(ticks, diff)
}

/** The exact instant in nanoseconds, whatever precision the value carries. */
export function dt64Ns(v: unknown): bigint {
  if (v instanceof DateTime64Value) return v.precision <= 9 ? v.ticks * pow10(9 - v.precision) : floorDivBig(v.ticks, pow10(v.precision - 9))
  return scaleRound(Number(v), 9)
}

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    fmtCache.set(tz, f)
  }
  return f
}

/** Seconds east of UTC for an instant in a timezone. */
export function tzOffset(secs: number, tz: string): number {
  if (tz === 'UTC' || tz === 'Etc/UTC' || tz === 'GMT') return 0
  const parts = formatter(tz).formatToParts(new Date(Math.floor(secs) * 1000))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) / 1000
  return asUtc - Math.floor(secs)
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** Calendar parts of an instant in a timezone. */
export function civil(secs: number, tz = 'UTC') {
  const local = Math.floor(secs) + tzOffset(secs, tz)
  const d = new Date(local * 1000)
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    s: d.getUTCSeconds(),
    dow: ((d.getUTCDay() + 6) % 7) + 1,
    local,
  }
}

const padYear = (y: number) => String(y).padStart(4, '0')

export function formatDate(days: number): string {
  const d = new Date(days * DAY * 1000)
  return `${padYear(d.getUTCFullYear())}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

export function formatDateTime(secs: number, tz = 'UTC'): string {
  const c = civil(secs, tz)
  return `${padYear(c.y)}-${pad(c.m)}-${pad(c.d)} ${pad(c.h)}:${pad(c.mi)}:${pad(c.s)}`
}

/** DateTime64 shows the 1900..2299 range the server's date tables cover, until 26.x widened it. */
const DT64_MIN = -2208988800
const DT64_END = 10413792000
/** 26.x keeps the wide range but still prints inside years 0..9999. */
const YEAR0 = (() => {
  const d = new Date(0)
  d.setUTCFullYear(0, 0, 1)
  d.setUTCHours(0, 0, 0, 0)
  return d.getTime() / 1000
})()
const YEAR9999_END = (() => {
  const d = new Date(0)
  d.setUTCFullYear(9999, 11, 31)
  d.setUTCHours(23, 59, 59, 0)
  return d.getTime() / 1000
})()
let dt64Clamped = true
export const setDateTime64Clamped = (on: boolean): void => {
  dt64Clamped = on
}

export function formatDateTime64(v: unknown, precision: number, tz = 'UTC'): string {
  const exact = v instanceof DateTime64Value
  const p = exact ? v.precision : precision
  const scale = pow10(p)
  const ticks = exact ? v.ticks : scaleRound(Number(v), p)
  const whole = floorDivBig(ticks, scale)
  const frac = ticks - whole * scale
  // The clamp moves the date, not the time of day (a fraction survives at either end).
  const lo = dt64Clamped ? DT64_MIN : YEAR0
  const hi = dt64Clamped ? DT64_END - 1 : YEAR9999_END
  const clamped = whole < BigInt(lo) ? BigInt(lo) : whole > BigInt(hi) ? BigInt(hi) : whole
  const base = formatDateTime(Number(clamped), tz)
  return p > 0 ? `${base}.${frac.toString().padStart(p, '0')}` : base
}

/** Time of day text: [-]HHH:MM:SS[.fff], hours keeping at least two digits. */
export function formatTime(secs: number, precision = 0): string {
  const scale = 10 ** precision
  const ticks = Math.trunc(Math.abs(secs) * scale)
  const whole = Math.floor(ticks / scale)
  const frac = ticks - whole * scale
  const h = Math.floor(whole / 3600)
  const m = Math.floor(whole / 60) % 60
  const s = whole % 60
  return `${secs < 0 ? '-' : ''}${pad(h)}:${pad(m)}:${pad(s)}${precision > 0 ? `.${String(frac).padStart(precision, '0')}` : ''}`
}

/** Time text → seconds, or null: H:MM[:SS[.fff]] with an optional sign. */
export function parseTime(text: string): number | null {
  const m = /^\s*([+-]?)(\d{1,3}):(\d{1,2})(?::(\d{1,2})(\.\d+)?)?\s*$/.exec(text)
  if (!m) return null
  const secs = Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0) + Number(m[5] ?? 0)
  return m[1] === '-' ? -secs : secs
}

/** Local wall-clock text → epoch seconds in a timezone. */
export function parseDateTime(text: string, tz = 'UTC'): number | null {
  // The date part accepts '-', '/' or '.' as its separator, as the server does.
  const m = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z)?\s*$/.exec(text)
  if (!m) {
    if (/^\d+$/.test(text.trim())) return Number(text)
    return null
  }
  // The server's zero date is the epoch, not a date in year zero.
  if (+(m[1] as string) === 0 && +(m[2] as string) === 0 && +(m[3] as string) === 0) return 0
  const utc = Date.UTC(+(m[1] as string), +(m[2] as string) - 1, +(m[3] as string), +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) / 1000
  const frac = m[7] ? Number(m[7]) : 0
  if (m[8]) return utc + frac
  return utc - tzOffset(utc - tzOffset(utc, tz), tz) + frac
}

export function parseDate(text: string): number | null {
  const s = parseDateTime(text, 'UTC')
  return s === null ? null : Math.floor(s / DAY)
}

/**
 * Text → DateTime64 ticks at `precision`. Besides plain digit fractions the server
 * accepts a signed fraction: 26.x reads it as a timezone offset (`.+111` is
 * +01:11), older versions reject it. The caller turns the code into an error.
 */
export function parseDateTime64Text(text: string, tz: string, major: number, now: number, precision: number): { ticks: bigint } | { code: 6 | 41 } {
  const scale = pow10(precision)
  const at = (secs: number) => ({ ticks: scaleRound(secs, precision) })
  const whole = (secs: number, frac: bigint) => ({ ticks: BigInt(secs) * scale + frac })
  const modern = major >= 26
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})\.(.*)$/s.exec(text)
  if (!m) {
    const s = text.trim()
    if (major >= 24 && /^[+-]?\d+(?:\.\d+)?$/.test(s)) {
      if (modern) {
        if (/^[+-]/.test(s)) return { code: 41 }
        const dm = /^(\d{1,2})\.(\d{1,2})$/.exec(s)
        if (dm) {
          const [d, mo] = [Number(dm[1]), Number(dm[2])]
          if (mo < 1 || mo > 12 || d < 1 || d > 31) return { code: 41 }
          // day.month with no year is this year, or last year when that day is still ahead.
          const at = (y: number) => {
            const utc = Date.UTC(y, mo - 1, d) / 1000
            return utc - tzOffset(utc, tz)
          }
          const y = new Date(now * 1000).getUTCFullYear()
          const local = at(y)
          return whole(local > now ? at(y - 1) : local, 0n)
        }
        const year = /^(\d{1,4})$/.exec(s)
        if (year) {
          const y = Number(year[1])
          if (y === 0) return { code: 41 }
          const local = Date.UTC(y, 0, 1) / 1000
          return whole(local - tzOffset(local, tz), 0n)
        }
        return { code: 41 }
      }
      // 24.x and 25.x still read a signed or fractional number as epoch seconds.
      if (/[.+-]/.test(s)) return at(Number(s))
      return { code: 41 }
    }
    const secs = parseDateTime(text, tz)
    return secs === null ? { code: 6 } : at(secs)
  }
  const base = parseDateTime(`${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`, tz)
  if (base === null) return { code: 6 }
  const frac = m[7] as string
  if (/^\d+$/.test(frac)) {
    // 26.x reads the fraction into a 64-bit integer, so it caps at 19 digits.
    if (modern && frac.length > 19) return { code: 6 }
    // Extra digits past the type's precision are dropped, as the Int64 ticks do.
    const digits = (frac + '0'.repeat(precision)).slice(0, precision)
    return whole(base, digits ? BigInt(digits) : 0n)
  }
  if (!modern) return { code: 6 }
  if (frac[0] !== '+' && frac[0] !== '-') return { code: 6 }
  const digits = frac.slice(1)
  if (!/^\d+$/.test(digits) || digits.length > 4) return { code: 41 }
  const h = digits.length > 2 ? Number(digits.slice(0, -2)) : Number(digits)
  const mi = digits.length > 2 ? Number(digits.slice(-2)) : 0
  if (mi >= 60) return { code: 41 }
  const off = (h * 60 + mi) * 60
  return whole(base - (frac[0] === '+' ? off : -off), 0n)
}

export const timezoneOf = (t: CHType, fallback: string) => typeTimezone(t) ?? fallback

/** Epoch seconds of any time-like value of type t. */
export function toEpochSeconds(v: unknown, t: CHType, tz = 'UTC'): number {
  const b = bare(t).base
  if (b === 'Date' || b === 'Date32') return (v as number) * DAY - tzOffset((v as number) * DAY, tz)
  // An IPv4 address is a UInt32 everywhere a number is expected.
  if (b === 'IPv4') return typeof v === 'string' ? v.split('.').reduce((s, p) => s * 256 + Number(p), 0) : Number(v)
  if (typeof v === 'string') return parseDateTime(v, tz) ?? 0
  return Number(v)
}

export function dt64Text(v: unknown, t: CHType, tz: string): string {
  return formatDateTime64(v, dt64Precision(t), typeTimezone(t) ?? tz)
}

/** Total order used by ORDER BY, min/max and comparisons. NULLs sort last. */
export function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === null || a === undefined) return 1
  if (b === null || b === undefined) return -1
  // A DateTime64 compares by its exact instant, not by the approximate seconds a double holds.
  if (isDateTime64Value(a) || isDateTime64Value(b)) {
    const other = isDateTime64Value(a) ? b : a
    if (isDateTime64Value(other) || typeof other === 'number' || typeof other === 'bigint') {
      const x = dt64Ns(a)
      const y = dt64Ns(b)
      return x < y ? -1 : x > y ? 1 : 0
    }
  }
  // Decimals compare by their exact scaled integer when the other side is exact too.
  if (isDecimalValue(a) || isDecimalValue(b)) {
    if (isDecimalValue(a) && isDecimalValue(b)) return compareBig(a.unscaled, a.scale, b.unscaled, b.scale)
    const dec = (isDecimalValue(a) ? a : b) as DecimalValue
    const other = isDecimalValue(a) ? b : a
    if (typeof other === 'bigint') return compareBig(dec.unscaled, dec.scale, other, 0)
    if (typeof other === 'number') {
      if (Number.isNaN(other)) return 1
      const x = Number(dec)
      return x < other ? -1 : x > other ? 1 : 0
    }
  }
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : 1
    if (Number.isNaN(b)) return -1
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    const x = typeof a === 'bigint' ? a : BigInt(Math.trunc(Number(a)))
    const y = typeof b === 'bigint' ? b : BigInt(Math.trunc(Number(b)))
    return x < y ? -1 : x > y ? 1 : 0
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return Number(a) - Number(b)
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compareValues(a[i], b[i])
      if (c) return c
    }
    return a.length - b.length
  }
  if (a instanceof Map && b instanceof Map) {
    const ea = [...a]
    const eb = [...b]
    for (let i = 0; i < Math.min(ea.length, eb.length); i++) {
      const c =
        compareValues((ea[i] as [unknown, unknown])[0], (eb[i] as [unknown, unknown])[0]) ||
        compareValues((ea[i] as [unknown, unknown])[1], (eb[i] as [unknown, unknown])[1])
      if (c) return c
    }
    return ea.length - eb.length
  }
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0
  if (typeof a === 'number' && typeof b === 'string') return compareValues(String(a), b)
  if (typeof a === 'string' && typeof b === 'number') return compareValues(a, String(b))
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}

/** A stable key for grouping and DISTINCT. */
export function valueKey(v: unknown): string {
  if (v === null || v === undefined) return '\u0000N'
  if (v instanceof DateTime64Value) return `dt64:${dt64Ns(v)}`
  if (v instanceof DecimalValue) return decimalString(v.unscaled, v.scale)
  if (typeof v === 'bigint') return `${v}`
  if (typeof v === 'number') return Number.isNaN(v) ? 'nan' : String(v)
  if (Array.isArray(v)) return `[${v.map(valueKey).join('\u0001')}]`
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${valueKey(k)}:${valueKey(x)}`).join('\u0001')}}`
  return `${typeof v}:${String(v)}`
}

export const rowKey = (vals: unknown[]) => vals.map(valueKey).join('\u0002')

/**
 * A constant string read as a number for comparison: text that is not a number is a type
 * mismatch, and one that does not fit the number's type compares as NaN (every comparison false).
 */
export function constantStringToNumber(s: string, t: CHType): number {
  const b = bare(t)
  const text = s.trim()
  const bits = INT_BITS[b.base]
  if (bits !== undefined) {
    if (!/^[+-]?\d+$/.test(text)) throw new CHError(53, `Cannot parse string '${s}' as ${typeToString(t)}`)
    const n = Number(text)
    const [lo, hi] = isUnsigned(b) ? [0, 2 ** bits - 1] : [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1]
    return n < lo || n > hi ? Number.NaN : n
  }
  const lower = text.toLowerCase()
  if (/^[+-]?(inf|infinity)$/.test(lower)) return lower.startsWith('-') ? -Infinity : Infinity
  if (/^[+-]?nan$/.test(lower)) return Number.NaN
  const n = Number(text)
  if (Number.isNaN(n)) throw new CHError(53, `Cannot parse string '${s}' as ${typeToString(t)}`)
  return n
}

export function toNumber(v: unknown): number {
  if (typeof v === 'number') return v
  if (v instanceof DecimalValue) return v.valueOf()
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string') return Number(v)
  return Number(v)
}

/** Round x * 10^scale to the nearest integer (halves away from zero), exactly for the double x. */
export function scaleRound(x: number, scale: number): bigint {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const sign = bits >> 63n ? -1n : 1n
  const exp = Number((bits >> 52n) & 0x7ffn)
  let mant = bits & ((1n << 52n) - 1n)
  let e: number
  if (exp === 0) e = -1074
  else {
    mant |= 1n << 52n
    e = exp - 1075
  }
  let num = mant * 10n ** BigInt(scale)
  let den = 1n
  if (e >= 0) num <<= BigInt(e)
  else den <<= BigInt(-e)
  const q = num / den
  return sign * (2n * (num % den) >= den ? q + 1n : q)
}

/** A Decimal rounded, ceiled, floored or truncated at `digits`, computed on its scaled integer. */
export function roundDecimal(x: unknown, digits: number, t: CHType, op: 'round' | 'ceil' | 'floor' | 'trunc'): unknown {
  const scale = decimalScale(t)
  const u = decimalOperand(x, scale)
  const step = scale - digits
  if (step > 308) throw new CHError(69, `Precision ${digits} is out of bounds`)
  const exact = x instanceof DecimalValue
  if (step <= 0) return exact ? new DecimalValue(u, scale) : Number(`${u}e-${scale}`)
  const f = 10n ** BigInt(step)
  const q = u / f
  const r = u % f
  let out = q
  if (op === 'ceil' && r > 0n) out = q + 1n
  else if (op === 'floor' && r < 0n) out = q - 1n
  else if (op === 'round' && 2n * (r < 0n ? -r : r) >= f) out = q + (r < 0n ? -1n : 1n)
  return exact ? new DecimalValue(out * f, scale) : Number(`${out * f}e-${scale}`)
}

export function truthy(v: unknown): boolean {
  if (v === null || v === undefined) return false
  if (v instanceof DecimalValue) return v.unscaled !== 0n
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v)
  if (typeof v === 'bigint') return v !== 0n
  return Boolean(v)
}

/** Deterministic PRNG (mulberry32) so fixtures are stable. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

/** An integer compared with a decimal is converted to the decimal's precision first: past it, the server errors. */
export function checkDecimalOperand(t: CHType, v: unknown): void {
  const b = bare(t)
  if (b.base !== 'Decimal' || (typeof v !== 'number' && typeof v !== 'bigint' && !(v instanceof DecimalValue))) return
  const precision = Number((b.args[0] as { lit: string }).lit)
  const scale = decimalScale(b)
  const n = decimalOperand(v, scale)
  const limit = 10n ** BigInt(precision)
  if (n >= limit || n <= -limit) throw new CHError(69, 'Decimal value is out of range')
}

export { DAY }
