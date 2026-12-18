// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  dt64Precision,
  hasNullable,
  INT_BITS,
  inner,
  isDate,
  isDateTime,
  isDateTime64,
  isDecimal,
  isFloat,
  isInt,
  isNumber,
  isStringType,
  isUnsigned,
  makeNullable,
  parseType,
  T,
  typeTimezone,
  typeToString,
} from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { byteLength, bytesString, stringBytes, valueText } from '../text'
import {
  DAY,
  DateTime64Value,
  DecimalValue,
  decimalOperand,
  decimalParts,
  dt64Ticks,
  parseDate,
  parseDateTime,
  parseDecimalScaled,
  rescaleBig,
  scaleRound,
  toNumber,
  tzOffset,
} from '../values'
import { enc, narrow, S } from './util'

const need = (a: Arg[], n = 1) => {
  if (a.length < n) throw new CHError(42, `Number of arguments doesn't match: passed ${a.length}, should be at least ${n}`)
}
const bad = (fn: string, t: CHType, n = 1) => new CHError(43, `Illegal type ${typeToString(t)} of argument #${n} of function ${fn}`)

/** Exact integer of a value, or null when it is not one (text must be a whole integer, as in ClickHouse). */
function toBig(x: unknown): bigint | null {
  if (typeof x === 'bigint') return x
  // A DateTime64 converts to the whole seconds its ticks hold (truncating).
  if (x instanceof DateTime64Value) return x.ticks / 10n ** BigInt(x.precision)
  // A Decimal converts to its integer part, truncating toward zero.
  if (x instanceof DecimalValue) return x.unscaled / 10n ** BigInt(x.scale)
  if (typeof x === 'boolean') return BigInt(x)
  if (typeof x === 'number') return Number.isFinite(x) ? BigInt(Math.trunc(x)) : null
  return typeof x === 'string' && /^[+-]?\d+$/.test(x.trim()) ? BigInt(x.trim()) : null
}

function floatBits(x: number, w: number): bigint {
  const view = new DataView(new ArrayBuffer(8))
  if (w === 4) view.setFloat32(0, x)
  else view.setFloat64(0, x)
  return w === 4 ? BigInt(view.getUint32(0)) : view.getBigUint64(0)
}

/** A Decimal value rescaled to another scale: exact shift up, truncation down. */
function rescaleDecimal(x: unknown, from: number, to: number): bigint {
  const u = decimalOperand(x, from)
  return rescaleBig(u, from, to)
}

type Mode = 'throw' | 'zero' | 'null' | 'default'

/** Result of one conversion: undefined when the value does not convert exactly, as in the OrZero/OrNull/OrDefault families. */
type Parse = (x: unknown, a: Arg[], tz: string, major: number) => unknown

/**
 * to<Type>, to<Type>OrZero, OrNull and OrDefault for one result type. OrDefault handles NULL
 * itself; toDateTimeOrDefault(x, tz[, default]) takes a timezone first.
 */
function family(name: string, t: CHType, parse: Parse, out: Record<string, ScalarDef>, modes: Mode[], zone = false, since = 0, zero: unknown = 0) {
  for (const mode of modes) {
    const isDefault = mode === 'default'
    out[`to${name}${{ throw: '', zero: 'OrZero', null: 'OrNull', default: 'OrDefault' }[mode]}`] = {
      ret: (a, env) => {
        if (!isDefault) need(a)
        // A DateTime argument keeps its time zone from 26.x on; before that the result is a plain DateTime.
        const own = zone && env && Number.parseInt(env.version, 10) >= 26 ? typeTimezone((a[0] as Arg).type) : undefined
        const tz = zone && a[1]?.konst && typeof a[1].value === 'string' ? a[1].value : (own ?? '')
        return mode === 'null' ? makeNullable(t) : tz ? T(`${name}('${tz}')`) : t
      },
      run: (v, a, _r, env) => {
        if (isDefault) {
          if (Number.parseInt(env.version, 10) < since) throw new CHError(46, `Function with name to${name}OrDefault does not exist`)
          need(a)
        }
        const tz = zone && typeof v[1] === 'string' ? v[1] : env.tz
        const r = v[0] === null ? undefined : parse(v[0], a, tz, Number.parseInt(env.version, 10))
        if (r !== undefined) return r
        if (mode === 'zero') return zero
        if (mode === 'null') return null
        if (isDefault) return v[zone && typeof v[1] === 'string' ? 2 : 1] ?? zero
        // The number readers report a broken leading sign as CANNOT_PARSE_NUMBER, other junk as text.
        if ((isInt(t) || isFloat(t)) && typeof v[0] === 'string') {
          const s = v[0].trim()
          if (/^[+-]/.test(s) && !/^[+-]?[0-9]/.test(s)) throw new CHError(72, `Cannot parse number '${v[0]}'`)
        }
        throw new CHError(6, `Cannot parse string '${String(v[0])}' as ${name}`)
      },
      nulls: isDefault ? 'skip' : undefined,
    }
  }
}

/** `strict` (OrDefault) rejects fractional floats and overflow instead of truncating and wrapping. */
function intParser(t: CHType, strict: boolean): Parse {
  const bits = INT_BITS[t.base] as number
  const uns = isUnsigned(t)
  return (x, a, _tz, major) => {
    const src = bare((a[0] as Arg).type).base
    // inf and nan have no integer value: the server refuses them (CANNOT_CONVERT_TYPE).
    if (src.startsWith('Float') && typeof x === 'number' && !Number.isFinite(x)) throw new CHError(70, `Value ${x} cannot be converted to ${t.base}`)
    if (strict && src.startsWith('Float') && !Number.isInteger(x)) return undefined
    const ip = bare((a[0] as Arg).type).base === 'IPv4' && typeof x === 'string'
    const uuid = bare((a[0] as Arg).type).base === 'UUID'
    const ip6 = src === 'IPv6'
    // Only UInt128 converts from IPv6, from 25.x on.
    if (ip6 && (major < 25 || t.base !== 'UInt128')) throw new CHError(48, 'Conversion from IPv6 is not supported')
    // Only UInt128 converts from UUID, from 24.8 on.
    if (uuid && (major < 24 || t.base !== 'UInt128')) throw new CHError(48, 'Conversion from UUID is not supported')
    const n = ip
      ? x.split('.').reduce((s, p) => s * 256n + BigInt(p), 0n)
      : ip6
        ? (ip6Bytes(String(x)) as number[]).reduce((s, p) => s * 256n + BigInt(p), 0n)
        : uuid
          ? BigInt(`0x${String(x).replace(/-/g, '')}`)
          : toBig(x)
    if (n === null) return undefined
    const w = uns ? BigInt.asUintN(bits, n) : BigInt.asIntN(bits, n)
    // Strict (OrDefault) conversions reject overflow, except from dates, which wrap.
    return !strict || w === n || src.startsWith('Date') ? narrow(w) : undefined
  }
}

// Before 24.8 the OrDefault functions only convert text.
const dayOf: Parse = (x, a, _tz, major) => {
  if (typeof x === 'string') return parseDate(x) ?? undefined
  const n = toNumber(x)
  if (bare((a[0] as Arg).type).base.startsWith('DateTime')) return Math.floor(n / DAY)
  return /^Date/.test(bare((a[0] as Arg).type).base) || (major >= 24 && n >= 0 && n <= 65535) ? n : undefined
}

export const CONVERT_FUNCTIONS: Record<string, ScalarDef> = {
  toFixedString: {
    ret: (a) => {
      need(a, 2)
      const n = a[1]?.value
      if (a.length !== 2 || !a[1]?.konst || typeof n !== 'number' || n < 1) throw bad('toFixedString', (a[1] as Arg).type, 2)
      if (!/String$/.test(bare((a[0] as Arg).type).base)) throw bad('toFixedString', (a[0] as Arg).type)
      return T(`FixedString(${n})`)
    },
    // Values stay unpadded, like CAST to FixedString.
    run: (v) => {
      if (byteLength(v[0] as string) > (v[1] as number)) throw new CHError(131, `String too long for type FixedString(${v[1]})`)
      return v[0]
    },
  },
  toDate32: {
    ret: (a) => {
      need(a)
      return T('Date32')
    },
    run: (v, a, _r, env) => {
      const t = bare((a[0] as Arg).type)
      if (isDate(t)) return v[0]
      if (typeof v[0] === 'string') {
        const d = parseDate(v[0])
        if (d === null) throw new CHError(6, `Cannot parse string '${v[0]}' as Date32`)
        return d
      }
      const tz = typeof v[1] === 'string' ? v[1] : typeTimezone(t)
      const n = toNumber(v[0])
      if (isDateTime(t) || isDateTime64(t)) return Math.floor((n + tzOffset(n, tz ?? env.tz)) / DAY)
      // Like toDate: a small number is a day count, a large one epoch seconds (local to a given zone).
      if (tz !== undefined && n >= 65536) return Math.floor((n + tzOffset(n, tz)) / DAY)
      if (n < 65536) return Math.trunc(n)
      // 26.x saturates at the Date32 maximum; earlier versions wrap the number as Int32.
      if (Number.parseInt(env.version, 10) >= 26) return Math.min(Math.floor(n / DAY), 2932896)
      const w = typeof v[0] === 'bigint' ? Number(BigInt.asIntN(32, v[0])) : n | 0
      return Math.floor(w / DAY)
    },
  },
  bin: {
    ret: (a) => {
      need(a)
      return S
    },
    run: (v, a) => {
      const x = v[0]
      const t = bare((a[0] as Arg).type)
      let bytes: number[]
      if (typeof x === 'string' && t.base === 'IPv4') bytes = x.split('.').map(Number)
      else if (typeof x === 'string' && t.base !== 'UUID' && t.base !== 'IPv6') bytes = [...fixedBytes(x, t)]
      else if (typeof x === 'string') bytes = [...x.replace(/-/g, '').matchAll(/../g)].map((m) => Number.parseInt(m[0], 16))
      else {
        const dec = isDecimal(t)
        // A Decimal's storage width follows its precision: 32, 64, 128 or 256 bits.
        const precision = dec ? Number((bare(t).args[0] as { lit: string }).lit) : 0
        const w = isFloat(t)
          ? t.base === 'Float32'
            ? 4
            : 8
          : t.base === 'Date'
            ? 2
            : t.base === 'Date32' || t.base === 'DateTime'
              ? 4
              : t.base === 'DateTime64'
                ? 8
                : dec
                  ? precision <= 9
                    ? 4
                    : precision <= 18
                      ? 8
                      : precision <= 38
                        ? 16
                        : 32
                  : (INT_BITS[t.base] ?? 8) / 8
        // Floats and decimals come out in memory (little-endian) byte order, integers and dates most significant byte first.
        const n = isFloat(t) ? floatBits(x as number, w) : BigInt.asUintN(w * 8, toBig(dec ? (x as number) * 10 ** decimalScale(t) : x) ?? 0n)
        const le = isFloat(t) || dec
        bytes = Array.from({ length: w }, (_, i) => Number((n >> BigInt(8 * (le ? i : w - 1 - i))) & 0xffn))
        // Integers print their minimal big-endian bytes, like hex().
        if (!isFloat(t) && !dec) while (bytes.length > 1 && bytes[0] === 0) bytes.shift()
      }
      return bytes.map((b) => b.toString(2).padStart(8, '0')).join('')
    },
  },
  unhex: {
    ret: (a) => {
      need(a)
      return S
    },
    run: (v, _a, _r, env) => {
      const s = String(v[0])
      const bytes: number[] = []
      // An invalid digit is 0xFF. Up to 25 the two nibbles are added (0x30 + 0xFF wraps to 0x2F);
      // from 26 they are OR-ed (0xFF). An odd length decodes its first character alone.
      const digit = (c: string) => (/[0-9a-fA-F]/.test(c) ? Number.parseInt(c, 16) : 0xff)
      const add = Number.parseInt(env.version, 10) < 26
      let i = 0
      if (s.length % 2) {
        bytes.push(digit(s[0] as string))
        i = 1
      }
      for (; i + 1 < s.length; i += 2) {
        const hi = digit(s[i] as string)
        const lo = digit(s[i + 1] as string)
        bytes.push((add ? hi * 16 + lo : (hi << 4) | lo) & 0xff)
      }
      return bytesString(Uint8Array.from(bytes))
    },
  },
}

CONVERT_FUNCTIONS.unbin = {
  ret: (a) => {
    need(a)
    return S
  },
  run: (v) => {
    // Any character but '0' counts as a 1 bit; the digits are right-aligned to whole bytes.
    const bits = [...String(v[0])].map((c) => (c === '0' ? '0' : '1')).join('')
    const padded = bits.padStart(Math.ceil(bits.length / 8) * 8, '0')
    return bytesString(Uint8Array.from([...padded.matchAll(/.{8}/g)].map((m) => Number.parseInt(m[0], 2))))
  },
}
/** UTF-8 bytes of a string value, NUL-padded to its FixedString width. */
function fixedBytes(x: string, t: CHType): Uint8Array {
  const o = stringBytes(x)
  if (t.base !== 'FixedString') return o
  const n = Number((t.args[0] as { lit: string }).lit)
  return n === o.length ? o : Uint8Array.from({ length: n }, (_, i) => o[i] ?? 0)
}
CONVERT_FUNCTIONS.bitSlice = {
  ret: (a) => {
    need(a, 2)
    if (a.length > 3) throw new CHError(42, `Number of arguments for function bitSlice doesn't match: passed ${a.length}`)
    if (!/String$/.test(bare((a[0] as Arg).type).base)) throw bad('bitSlice', (a[0] as Arg).type)
    for (const x of a.slice(1)) if (!isInt(x.type)) throw bad('bitSlice', x.type)
    return S
  },
  run: (v, a) => {
    const bits = [...fixedBytes(String(v[0]), bare((a[0] as Arg).type))].map((b) => b.toString(2).padStart(8, '0')).join('')
    const off = Number(v[1])
    const from = off > 0 ? off - 1 : bits.length + off
    const to = v.length > 2 ? (Number(v[2]) >= 0 ? from + Number(v[2]) : bits.length + Number(v[2])) : bits.length
    const part = bits.slice(Math.max(from, 0), Math.max(to, 0))
    return bytesString(Uint8Array.from([...part.padEnd(Math.ceil(part.length / 8) * 8, '0').matchAll(/.{8}/g)].map((m) => Number.parseInt(m[0], 2))))
  },
}
/** Move a scaled integer from one scale to another, rounding halves away from zero. */
function rescale(n: bigint, from: number, to: number): bigint {
  if (to >= from) return n * 10n ** BigInt(to - from)
  const p = 10n ** BigInt(from - to)
  const r = n % p
  const half = p / 2n
  return n / p + (r >= half ? 1n : r <= -half ? -1n : 0n)
}

function scaledText(n: bigint, scale: number): string {
  const neg = n < 0n
  const digits = (neg ? -n : n).toString()
  if (scale === 0) return `${neg ? '-' : ''}${digits}`
  const padded = digits.padStart(scale + 1, '0')
  return `${neg ? '-' : ''}${padded.slice(0, -scale)}.${padded.slice(-scale)}`
}

CONVERT_FUNCTIONS.toDecimalString = {
  ret: (a) => {
    if (a.length !== 2) throw new CHError(42, `Number of arguments for function toDecimalString doesn't match: passed ${a.length}`)
    if (!isNumber((a[0] as Arg).type)) throw bad('toDecimalString', (a[0] as Arg).type)
    const t = bare((a[1] as Arg).type)
    if (!isInt(t)) throw bad('toDecimalString', (a[1] as Arg).type, 2)
    // The scale must be a constant, not a column.
    if (!(a[1] as Arg).konst) throw new CHError(44, `Illegal column ${typeToString(t)} of second argument of function toDecimalString`)
    return S
  },
  run: (v, a, _r, env) => {
    const s = Number(v[1])
    const t = bare((a[0] as Arg).type)
    if (s < 0 || s > (isFloat(t) ? 60 : 77)) throw new CHError(28, `Scale ${s} is out of bounds`)
    // Before 25.8 an integer input with scale 0 writes only the sign: the server's digit loop emits nothing.
    if (isInt(t) && s === 0 && Number.parseInt(env.version, 10) < 25) return toNumber(v[0]) < 0 ? '-' : ''
    if (isDecimal(t)) {
      const ds = decimalScale(t)
      return scaledText(rescale(decimalOperand(v[0], ds), ds, s), s)
    }
    const x = isFloat(t) && t.base === 'Float32' ? Math.fround(toNumber(v[0])) : toNumber(v[0])
    return scaledText(scaleRound(x, s), s)
  },
}
CONVERT_FUNCTIONS.isDecimalOverflow = {
  ret: (a) => {
    need(a)
    if (!isDecimal((a[0] as Arg).type)) throw bad('isDecimalOverflow', (a[0] as Arg).type)
    return T('UInt8')
  },
  run: (v, a) => {
    const t = typeToString(bare((a[0] as Arg).type))
    const precision = v.length > 1 ? Number(v[1]) : Number(/\((\d+)/.exec(t)?.[1])
    const n = decimalOperand(v[0], decimalScale(bare((a[0] as Arg).type)))
    return Number((n < 0n ? -n : n) >= 10n ** BigInt(precision))
  },
}

for (const name of ['Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64'])
  family(name, T(name), intParser(T(name), true), CONVERT_FUNCTIONS, ['default'])
for (const name of ['Int128', 'Int256', 'UInt128', 'UInt256']) {
  family(name, T(name), intParser(T(name), false), CONVERT_FUNCTIONS, ['throw', 'zero', 'null'])
  family(name, T(name), intParser(T(name), true), CONVERT_FUNCTIONS, ['default'], false, name === 'UInt128' ? 24 : 0)
}
for (const name of ['Float32', 'Float64']) {
  family(
    name,
    T(name),
    (x, a) => {
      if (typeof x === 'string') return x.trim() === '' || Number.isNaN(Number(x)) ? undefined : Number(x)
      const n = Number(x)
      // A big integer and a Float64 narrowed to Float32 must convert exactly.
      if (typeof x === 'bigint' && BigInt(n) !== x) return undefined
      if (name === 'Float32' && bare((a[0] as Arg).type).base === 'Float64' && Math.fround(n) !== n) return undefined
      return n
    },
    CONVERT_FUNCTIONS,
    ['default']
  )
}
family('Date', T('Date'), dayOf, CONVERT_FUNCTIONS, ['default'])
family(
  'DateTime',
  T('DateTime'),
  (x, a, tz, major) => {
    if (typeof x === 'string') return parseDateTime(x, tz) ?? undefined
    if (major >= 26 && isFloat(bare((a[0] as Arg).type))) return undefined
    const n = toNumber(x)
    if (major < 24 && !/^Date/.test(bare((a[0] as Arg).type).base)) return undefined
    if (bare((a[0] as Arg).type).base === 'Date') return n * DAY - tzOffset(n * DAY, tz)
    return n >= 0 && n < 2 ** 32 ? Math.floor(n) : undefined
  },
  CONVERT_FUNCTIONS,
  ['default'],
  true
)

for (const [bits, p] of [
  [32, 9],
  [64, 18],
  [128, 38],
  [256, 76],
] as const) {
  for (const [suffix, mode] of [
    ['', 'throw'],
    ['OrZero', 'zero'],
    ['OrNull', 'null'],
    ['OrDefault', 'default'],
  ] as const) {
    const fn = `toDecimal${bits}${suffix}`
    CONVERT_FUNCTIONS[fn] = {
      ret: (a) => {
        need(a, 2)
        const s = a[1]?.value
        if (!a[1]?.konst || typeof s !== 'number') throw new CHError(44, `Illegal column of second argument of function ${fn}`)
        if (mode !== 'throw' && mode !== 'default' && isFloat(bare((a[0] as Arg).type))) throw bad(fn, (a[0] as Arg).type)
        if (s < 0 || s > p) throw new CHError(69, `Scale ${s} is out of bounds`)
        const t = T(`Decimal(${p}, ${s})`)
        return mode === 'null' ? makeNullable(t) : t
      },
      run: (v, a) => {
        const from = bare((a[0] as Arg).type)
        const scale = Number(v[1])
        const fallback = mode === 'null' ? null : mode === 'zero' ? 0 : (v[2] ?? 0)
        let n: bigint
        if (typeof v[0] === 'string' && isStringType(from)) {
          const parsed = parseDecimalScaled(v[0], scale)
          if (parsed === null) {
            if (mode === 'throw') throw new CHError(72, `Cannot parse ${String(v[0])} as Decimal`)
            return fallback
          }
          // Text is checked against the declared precision, numbers against the storage.
          const limit = 10n ** BigInt(p)
          if (parsed >= limit || parsed <= -limit) {
            if (mode === 'throw') throw new CHError(69, 'Decimal value is out of range')
            return fallback
          }
          n = parsed
        } else {
          const x = toNumber(v[0])
          if (!Number.isFinite(x)) {
            if (mode === 'throw') throw new CHError(407, 'Decimal value is out of range')
            return fallback
          }
          let checked = true
          if (isDecimal(from)) {
            n = rescaleDecimal(v[0], decimalScale(from), scale)
            // 128-bit and wider Decimals wrap on rescale overflow; narrower ones are checked.
            if (bits >= 128) {
              n = BigInt.asIntN(bits, n)
              checked = false
            }
          } else if (isInt(from)) n = (toBig(v[0]) ?? BigInt(Math.trunc(x))) * 10n ** BigInt(scale)
          else {
            // Floats truncate; a Float32 source does the scaling multiply in float32, as the server does.
            const f = 10 ** scale
            const prod = from.base === 'Float32' ? Math.fround(x * Math.fround(f)) : x * f
            n = Number.isFinite(prod) ? BigInt(Math.trunc(prod)) : (x < 0 ? -1n : 1n) * 10n ** 200n
          }
          const limit = 1n << BigInt(bits - 1)
          // An integer source may be the storage minimum exactly; floats and Decimals may not reach the limit.
          if (checked && (n >= limit || (isInt(from) ? n < -limit : n <= -limit))) {
            if (mode === 'throw') throw new CHError(407, 'Decimal value is out of range')
            return fallback
          }
        }
        return new DecimalValue(n, scale)
      },
      nulls: mode === 'default' ? 'skip' : undefined,
    }
  }
}

/** Bytes a value of this type occupies (Decimals by precision). */
function widthOf(t: CHType): number {
  const b = bare(t)
  const bits = INT_BITS[b.base]
  if (bits) return bits / 8
  if (b.base.startsWith('Decimal')) {
    const p = Number((b.args[0] as { lit: string }).lit)
    return p <= 9 ? 4 : p <= 18 ? 8 : p <= 38 ? 16 : 32
  }
  if (b.base === 'FixedString') return Number((b.args[0] as { lit: string }).lit)
  return { Bool: 1, Date: 2, BFloat16: 2, Float32: 4, Date32: 4, DateTime: 4, IPv4: 4, Float64: 8, DateTime64: 8, UUID: 16 }[b.base] ?? 0
}

/** A type from text, with DecimalN(S) spelled the way ClickHouse prints it. */
const parseTarget = (s: string) =>
  parseType(s.replace(/Decimal(32|64|128|256)\((\d+)\)/g, (_, w, sc) => `Decimal(${{ 32: 9, 64: 18, 128: 38, 256: 76 }[w as '32']}, ${sc})`))

const leBytes = (n: bigint, w: number) => Array.from({ length: w }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn))
const fromLe = (b: number[], w: number) => b.slice(0, w).reduceRight((n, x) => (n << 8n) | BigInt(x), 0n)
/** UUIDs are two little-endian 64-bit words. */
const swapHalves = (b: number[]) => [...b.slice(0, 8).reverse(), ...b.slice(8).reverse()]

function bytesOf(v: unknown, t: CHType): number[] {
  const b = bare(t)
  const w = widthOf(b)
  if (typeof v === 'string' && isStringType(b)) return [...stringBytes(v)]
  if (Array.isArray(v)) return v.flatMap((x) => bytesOf(x, inner(b)))
  if (b.base === 'UUID') return swapHalves([...String(v).replace(/-/g, '').matchAll(/../g)].map((m) => Number.parseInt(m[0], 16)))
  let n: bigint
  if (b.base === 'IPv4') n = (v as string).split('.').reduce((s, p) => s * 256n + BigInt(p), 0n)
  else if (b.base === 'BFloat16') n = floatBits(v as number, 4) >> 16n
  else if (isFloat(b)) n = floatBits(v as number, w)
  else if (isDecimal(b))
    n = v instanceof DecimalValue ? rescaleBig(v.unscaled, v.scale, decimalScale(b)) : BigInt(Math.round(toNumber(v) * 10 ** decimalScale(b)))
  else if (b.base === 'DateTime64') n = dt64Ticks(v, dt64Precision(b))
  else n = toBig(v) ?? 0n
  return leBytes(BigInt.asUintN(w * 8, n), w)
}

function fromBytes(bytes: number[], t: CHType): unknown {
  const b = bare(t)
  const w = widthOf(b)
  if (b.base === 'String') return bytesString(Uint8Array.from(bytes)).replace(/\0+$/, '')
  if (b.base === 'FixedString') return bytesString(Uint8Array.from(Array.from({ length: w }, (_, i) => bytes[i] ?? 0)))
  if (b.base === 'UUID') {
    const hex = swapHalves(Array.from({ length: 16 }, (_, i) => bytes[i] ?? 0))
      .map((x) => x.toString(16).padStart(2, '0'))
      .join('')
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
  }
  const n = fromLe(bytes, w)
  if (isFloat(b)) {
    const view = new DataView(new ArrayBuffer(8))
    if (w === 8) view.setBigUint64(0, n)
    else view.setUint32(0, Number(n) * (w === 2 ? 65536 : 1))
    const f = w === 8 ? view.getFloat64(0) : view.getFloat32(0)
    // A JS number cannot keep a NaN's payload; the byte string keeps distinct NaNs distinct.
    return Number.isNaN(f) ? bytesString(Uint8Array.from(bytes.slice(0, w))) : f
  }
  if (b.base === 'Date' || b.base === 'DateTime') return Number(n)
  if (b.base === 'Date32') return Number(BigInt.asIntN(32, n))
  if (b.base === 'DateTime64') return new DateTime64Value(BigInt.asIntN(64, n), dt64Precision(b))
  if (isDecimal(b)) return new DecimalValue(BigInt.asIntN(w * 8, n), decimalScale(b))
  return narrow(isUnsigned(b) ? n : BigInt.asIntN(w * 8, n))
}

/** reinterpret needs a fixed-size source (text counts too) and refuses text for FixedString, whose size could not be checked. */
function reinterpretRet(fn: string, to: CHType, src: Arg) {
  const s = bare(src.type)
  if (!(widthOf(s) || isStringType(s) || s.base === 'Array') || (to.base === 'FixedString' && s.base === 'String')) throw bad(fn, src.type)
  return to
}

const reinterpretDef = (fn: string, target: (a: Arg[]) => CHType): ScalarDef => ({
  ret: (a) => {
    if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}, should be 1`)
    return reinterpretRet(fn, target(a), a[0] as Arg)
  },
  run: (v, a, ret) => fromBytes(bytesOf(v[0], (a[0] as Arg).type), ret),
})
for (const name of [...Object.keys(INT_BITS), 'Float32', 'Float64', 'BFloat16', 'Date', 'DateTime', 'String', 'UUID'])
  CONVERT_FUNCTIONS[`reinterpretAs${name}`] = reinterpretDef(`reinterpretAs${name}`, () => T(name))
CONVERT_FUNCTIONS.reinterpretAsFixedString = reinterpretDef('reinterpretAsFixedString', (a) => T(`FixedString(${widthOf((a[0] as Arg).type)})`))
CONVERT_FUNCTIONS.reinterpret = {
  ret: (a) => {
    need(a, 2)
    if (a.length !== 2 || !a[1]?.konst || typeof a[1].value !== 'string') throw bad('reinterpret', (a[1] as Arg).type, 2)
    return reinterpretRet('reinterpret', parseTarget(a[1].value), a[0] as Arg)
  },
  run: (v, a, ret) => fromBytes(bytesOf(v[0], (a[0] as Arg).type), ret),
}

/** Error code per target when the value does not fit: text that does not parse differs from a number out of range. */
function exact(v: unknown, from: CHType, to: CHType, env: Env): unknown {
  const t = bare(to)
  const f = bare(from)
  const text = typeof v === 'string' && isStringType(f)
  const major = Number.parseInt(env.version, 10)
  const refuse = (code: number) => new CHError(code, `Value ${String(v)} cannot be accurately converted into type ${typeToString(t)}`)
  if (isStringType(t)) {
    const s = typeof v === 'string' ? v : valueText(v, from, env.tz)
    if (t.base === 'FixedString' && enc.encode(s).length > widthOf(t)) throw new CHError(131, `String too long for type ${typeToString(t)}`)
    return s
  }
  if (t.base === 'Bool') {
    if (!text) return truthyNumber(v)
    if (!/^(true|false|1|0)$/i.test(v as string)) throw refuse(467)
    return /^(true|1)$/i.test(v as string)
  }
  // A Nullable target takes the default before 24, NULL until 26, and fails from 26 on.
  const badIp = (code: number) => {
    if (!hasNullable(to) || major >= 26) throw refuse(code)
    return major < 24 ? defaultValue(t) : null
  }
  if (t.base === 'IPv4') {
    if (typeof v === 'number') return [24, 16, 8, 0].map((s) => Math.floor(v / 2 ** s) % 256).join('.')
    if (!/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/.test(v as string)) return badIp(675)
    return v
  }
  if (t.base === 'IPv6') {
    const s = String(v)
    if (/^\d+(\.\d+){3}$/.test(s)) return `::ffff:${s}`
    if (
      !/^[\da-f:]+$/i.test(s) ||
      !s.includes(':') ||
      /:::|^:[^:]|[^:]:$/.test(s) ||
      (s.match(/::/g) ?? []).length > 1 ||
      s.split(':').some((g) => g.length > 4)
    )
      return badIp(676)
    return s.toLowerCase()
  }
  if (t.base === 'UUID') {
    if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(String(v))) throw refuse(6)
    return v
  }
  if (isDate(t) || isDateTime(t) || isDateTime64(t)) {
    if (text) {
      const r = isDate(t) ? parseDate(v as string) : parseDateTime(v as string, typeTimezone(t) ?? env.tz)
      if (r === null) throw refuse(isDate(t) ? 38 : 41)
      return t.base === 'Date' ? Math.min(r, 65535) : r
    }
    let n = toNumber(v)
    if (major < 24 && !isDate(f) && !isDateTime(f) && !isDateTime64(f)) throw refuse(70)
    if (isDate(t) && isDateTime(f)) n = Math.floor(n / DAY)
    else if (!isDate(t) && isDate(f)) n = n * DAY - tzOffset(n * DAY, typeTimezone(t) ?? env.tz)
    const [lo, hi] = isDateTime64(t) ? [-Infinity, Infinity] : isDateTime(t) ? [0, 2 ** 32 - 1] : t.base === 'Date' ? [0, 65535] : [-25567, 120529]
    if (!(n >= lo && n <= hi)) throw refuse(70)
    return isDateTime64(t) ? new DateTime64Value(scaleRound(n, dt64Precision(t)), dt64Precision(t)) : Math.floor(n)
  }
  if (isDecimal(t)) {
    const scale = decimalScale(t)
    const limit = 2n ** BigInt(8 * widthOf(t) - 1)
    let n: bigint
    if (text) {
      const parsed = parseDecimalScaled(v as string, scale)
      if (parsed === null) throw refuse(6)
      n = parsed
    } else if (v instanceof DecimalValue) n = rescaleBig(v.unscaled, v.scale, scale)
    else {
      const x = toNumber(v)
      if (Number.isNaN(x)) throw refuse(6)
      n = BigInt(Math.trunc(Number((x * 10 ** scale).toPrecision(15))))
    }
    // The limit is the storage integer, not the precision.
    if (n >= limit || n <= -limit) throw refuse(407)
    return new DecimalValue(n, scale)
  }
  if (isFloat(t)) {
    const x = text ? (/^\s*[+-]?(\d|inf|nan|\.\d)/i.test(v as string) ? Number(v) : Number.NaN) : toNumber(v)
    if (text && Number.isNaN(x) && !/nan/i.test(v as string)) throw refuse(6)
    return t.base === 'Float64' ? x : t.base === 'Float32' ? Math.fround(x) : bf16(x)
  }
  if (isInt(t)) {
    const bits = INT_BITS[t.base] as number
    const lo = isUnsigned(t) ? 0n : -(2n ** BigInt(bits - 1))
    const hi = isUnsigned(t) ? 2n ** BigInt(bits) - 1n : 2n ** BigInt(bits - 1) - 1n
    const n = f.base === 'UUID' ? BigInt(`0x${String(v).replace(/-/g, '')}`) : text ? (/^[+-]?\d+$/.test(v as string) ? BigInt(v as string) : null) : toBig(v)
    // Before 24 text wraps like a plain cast, and a minus sign on an unsigned type is a number parse error.
    if (text && major < 24 && n !== null) {
      if (n < 0n && isUnsigned(t)) throw refuse(72)
      return narrow(isUnsigned(t) ? BigInt.asUintN(bits, n) : BigInt.asIntN(bits, n))
    }
    if (f.base === 'UUID' && (major < 24 || t.base !== 'UInt128')) throw new CHError(48, 'Conversion from UUID is not supported')
    // From a float, the 128 and 256 bit types only take what fits 64 bits.
    if (n === null || n < lo || n > hi || (isFloat(f) && bits > 64 && (n >= 2n ** 64n || n <= -(2n ** 64n)))) throw refuse(text ? 6 : 70)
    return narrow(n)
  }
  throw new CHError(48, `accurateCast to ${typeToString(t)} is not supported`)
}
const truthyNumber = (v: unknown) => toNumber(v) !== 0

type CastMode = 'throw' | 'null' | 'default'
for (const [fn, mode] of [
  ['accurateCast', 'throw'],
  ['accurateCastOrNull', 'null'],
  ['accurateCastOrDefault', 'default'],
] as [string, CastMode][]) {
  CONVERT_FUNCTIONS[fn] = {
    ret: (a) => {
      if (a.length < 2 || a.length > (mode === 'default' ? 3 : 2))
        throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}`)
      if (!a[1]?.konst || typeof a[1].value !== 'string') throw bad(fn, (a[1] as Arg).type, 2)
      const t = parseTarget(a[1].value)
      return mode === 'null' ? makeNullable(t) : t
    },
    run: (v, a, ret, env) => {
      try {
        return exact(v[0], (a[0] as Arg).type, ret, env)
      } catch (e) {
        if (!(e instanceof CHError) || mode === 'throw' || (e.code === 467 && Number.parseInt(env.version, 10) < 24)) throw e
        if (mode === 'null') return null
        const d = v.length > 2 ? v[2] : defaultValue(ret)
        return d === '' && bare(ret).base === 'FixedString' ? '\0'.repeat(widthOf(ret)) : d
      }
    },
  }
}

const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
// ClickHouse drops the low mantissa bits instead of rounding.
function bf16(x: number): number {
  f32[0] = x
  u32[0] = (u32[0] as number) & 0xffff0000
  return f32[0] as number
}
family(
  'BFloat16',
  T('BFloat16'),
  (x) => {
    const n = typeof x === 'string' ? (x.trim() === '' ? Number.NaN : Number(x)) : toNumber(x)
    return Number.isNaN(n) && typeof x === 'string' ? undefined : bf16(n)
  },
  CONVERT_FUNCTIONS,
  ['throw', 'zero', 'null']
)

const UNITS = ['nanosecond', 'microsecond', 'millisecond', 'second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']
CONVERT_FUNCTIONS.toInterval = {
  ret: (a) => {
    if (a.length !== 2) throw new CHError(42, `Number of arguments for function toInterval doesn't match: passed ${a.length}, should be 2`)
    const unit = a[1]?.konst && typeof a[1].value === 'string' ? a[1].value.toLowerCase() : null
    if (unit === null) throw bad('toInterval', (a[1] as Arg).type, 2)
    if (!UNITS.includes(unit)) throw new CHError(36, `Unexpected interval kind: ${a[1]?.value}`)
    return T(`Interval${unit[0]?.toUpperCase()}${unit.slice(1)}`)
  },
  run: (v) => Math.trunc(Number(v[0])),
}

const V4 = /^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/
const UUID_TEXT = /^([\da-f]{8})-?([\da-f]{4})-?([\da-f]{4})-?([\da-f]{4})-?([\da-f]{12})$/i
const v4num = (x: unknown) => (typeof x === 'string' ? x.split('.').reduce((s, p) => s * 256 + Number(p), 0) : Number(x))
const v4text = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.')
export const latin1 = (s: string) => [...s].map((c) => c.charCodeAt(0) & 255)
export const chars = (b: number[]) => String.fromCharCode(...b)
const NUL16 = '\0'.repeat(16)
const FS16 = T('FixedString(16)')
const mapped = (q: string) => [...Array(10).fill(0), 255, 255, ...q.split('.').map(Number)] as number[]

/** The 16 bytes of an IPv6 text; a dotted quad stands for its IPv4-mapped address. */
export function ip6Bytes(s: string): number[] | null {
  if (V4.test(s)) return mapped(s)
  const q = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  if (q && !V4.test(q[2] as string)) return null
  const n = q ? (q[2] as string).split('.').map(Number) : []
  const t = q ? `${q[1] + (((n[0] as number) << 8) | (n[1] as number)).toString(16)}:${(((n[2] as number) << 8) | (n[3] as number)).toString(16)}` : s
  const [head = '', tail = '', ...more] = t.split('::')
  const gapped = t.includes('::')
  if (more.length) return null
  const [h, l] = [head, tail].map((p) => (p === '' ? [] : p.split(':'))) as [string[], string[]]
  const gap = 8 - h.length - l.length
  if (gapped ? gap < 1 : gap !== 0) return null
  const groups = [...h, ...Array(gapped ? gap : 0).fill('0'), ...l]
  if (!groups.every((g) => /^[\da-f]{1,4}$/i.test(g))) return null
  return groups.flatMap((g) => [Number.parseInt(g, 16) >> 8, Number.parseInt(g, 16) & 255])
}

/** Canonical IPv6 text: the longest run of zero groups becomes "::", IPv4-mapped addresses end in a dotted quad. */
export function ip6Text(b: number[]): string {
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) return `::ffff:${b.slice(12).join('.')}`
  const g = Array.from({ length: 8 }, (_, i) => ((b[2 * i] as number) << 8) | (b[2 * i + 1] as number))
  let [from, to] = [0, 0]
  for (let i = 0; i < 8; i++) {
    let j = i
    while (g[j] === 0) j++
    if (j - i > to - from) [from, to] = [i, j]
    i = Math.max(i, j)
  }
  const f = (a: number[]) => a.map((x) => x.toString(16)).join(':')
  return to - from < 2 ? f(g) : `${f(g.slice(0, from))}::${f(g.slice(to))}`
}

const uuidOf = (x: string) => {
  const m = UUID_TEXT.exec(x)
  return m ? m.slice(1).join('-').toLowerCase() : undefined
}

/** to<Type>Or... for a type that converts from text only; any other source is an error, except in OrDefault, which answers the default. */
function textFamily(
  name: string,
  t: CHType,
  modes: Mode[],
  convert: (s: string) => unknown,
  accept: (x: unknown, b: CHType, major: number, strict: boolean) => unknown,
  zero: unknown
) {
  for (const strict of [false, true])
    family(
      name,
      t,
      (x, a, _tz, major) => {
        const src = bare((a[0] as Arg).type)
        if (typeof x === 'string' && isStringType(src)) return convert(x)
        const r = accept(x, src, major, strict)
        if (r === undefined && !strict) throw bad(`to${name}`, src)
        return r
      },
      CONVERT_FUNCTIONS,
      strict ? ['default'] : modes,
      false,
      0,
      zero
    )
}
textFamily(
  'IPv4',
  T('IPv4'),
  ['zero', 'null'],
  (s) => (V4.test(s) ? s : undefined),
  (x, b) => (b.base === 'IPv4' ? x : undefined),
  '0.0.0.0'
)
textFamily(
  'IPv6',
  T('IPv6'),
  ['throw', 'zero', 'null'],
  (s) => {
    const b = ip6Bytes(s)
    return b ? ip6Text(b) : undefined
  },
  (x, b, major, strict) => {
    if (b.base === 'IPv4') return `::ffff:${x}`
    if (b.base === 'IPv6') return x
    if (b.base !== 'UInt128') return undefined
    // UInt128 converts from 25.x on.
    if (major < 25) return strict ? undefined : fail(48, 'Conversion from UInt128 to IPv6 is not supported')
    return ip6Text(Array.from({ length: 16 }, (_, i) => Number((BigInt(x as number) >> BigInt(8 * (15 - i))) & 255n)))
  },
  '::'
)
textFamily('UUID', T('UUID'), ['zero', 'null'], uuidOf, (x, b) => (b.base === 'UUID' ? x : undefined), '00000000-0000-0000-0000-000000000000')
family(
  'Float32',
  T('Float32'),
  (x) => {
    const n = typeof x === 'string' ? (x.trim() === '' ? Number.NaN : Number(x)) : toNumber(x)
    return Number.isNaN(n) && typeof x === 'string' ? undefined : Math.fround(n)
  },
  CONVERT_FUNCTIONS,
  ['zero', 'null']
)

/** Text to a value of one conversion family: plain, OrDefault (zero value) and OrNull. */
function textConv(name: string, rt: CHType, conv: (s: string) => unknown, zero: unknown, invalid: string) {
  for (const [suffix, mode] of [
    ['', 'throw'],
    ['OrDefault', 'default'],
    ['OrNull', 'null'],
  ] as const) {
    CONVERT_FUNCTIONS[name + suffix] = {
      ret: (a) => {
        need(a)
        return mode === 'null' ? makeNullable(rt) : rt
      },
      run: (v) => {
        const r = typeof v[0] === 'string' ? conv(v[0]) : undefined
        if (r !== undefined) return r
        if (mode === 'throw') throw new CHError(676, invalid)
        return mode === 'null' ? null : zero
      },
    }
  }
}
const fail = (code: number, msg: string): never => {
  throw new CHError(code, msg)
}
textConv(
  'IPv6StringToNum',
  FS16,
  (s) => {
    const b = ip6Bytes(s)
    return b ? bytesString(Uint8Array.from(b)) : undefined
  },
  NUL16,
  'Invalid IPv6 value'
)
textConv('IPv4StringToNum', T('UInt32'), (s) => (V4.test(s) ? v4num(s) : undefined), 0, 'Invalid IPv4 value')

const ip6Of = (x: unknown, t: CHType) => (bare(t).base === 'IPv6' ? ip6Bytes(x as string) : [...stringBytes(x as string)])
const only = (fn: string, a: Arg[], n: number, ok: (t: CHType) => boolean) => {
  if (a.length !== n) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}, should be ${n}`)
  if (!ok(bare((a[0] as Arg).type))) throw bad(fn, (a[0] as Arg).type)
}
const isFs16 = (t: CHType) => t.base === 'IPv6' || (t.base === 'FixedString' && (t.args[0] as { lit: string }).lit === '16')

CONVERT_FUNCTIONS.IPv6NumToString = {
  ret: (a) => {
    only('IPv6NumToString', a, 1, isFs16)
    return S
  },
  run: (v, a) => ip6Text(ip6Of(v[0], (a[0] as Arg).type) as number[]),
}
/** Charset names convertCharset knows, normalized to the labels the platform codecs use. */
const CHARSETS: Record<string, string> = {
  utf8: 'utf-8',
  utf16le: 'utf-16le',
  utf16: 'utf-16le',
  ucs2: 'utf-16le',
  utf16be: 'utf-16be',
  latin1: 'latin1',
  iso88591: 'latin1',
  ascii: 'ascii',
  usascii: 'ascii',
}
const charsetOf = (s: string): string | undefined => CHARSETS[s.toLowerCase().replace(/[^a-z0-9]/g, '')]

CONVERT_FUNCTIONS.convertCharset = {
  ret: (a) => {
    need(a, 3)
    return S
  },
  run: (v) => {
    const [s, from, to] = v as [string, string, string]
    const [f, t] = [charsetOf(from), charsetOf(to)]
    if (!f) throw new CHError(360, `Cannot create charset converter from ${from}`)
    if (!t) throw new CHError(360, `Cannot create charset converter to ${to}`)
    let text: string
    try {
      text = new TextDecoder(f === 'latin1' ? 'iso-8859-1' : f).decode(stringBytes(s))
    } catch {
      throw new CHError(346, `Cannot convert string from ${from}`)
    }
    const code = (c: string) => c.codePointAt(0) as number
    const bytes =
      t === 'utf-8'
        ? [...stringBytes(text)]
        : t === 'latin1'
          ? [...text].map((c) => code(c) & 0xff)
          : t === 'ascii'
            ? [...text].map((c) => code(c) & 0x7f)
            : [...text].flatMap((c) => {
                const u = code(c) > 0xffff ? [0xd800 + ((code(c) - 0x10000) >> 10), 0xdc00 + ((code(c) - 0x10000) & 0x3ff)] : [code(c)]
                return u.flatMap((x) => (t === 'utf-16le' ? [x & 255, x >> 8] : [x >> 8, x & 255]))
              })
    return bytesString(Uint8Array.from(bytes))
  },
}

CONVERT_FUNCTIONS.IPv4ToIPv6 = {
  ret: (a) => {
    need(a)
    return T('IPv6')
  },
  run: (v) => ip6Text(mapped(v4text(v4num(v[0])))),
}
CONVERT_FUNCTIONS.IPv4NumToStringClassC = {
  ret: (a) => {
    need(a)
    return S
  },
  run: (v) => v4text(v4num(v[0])).replace(/\d+$/, 'xxx'),
}
CONVERT_FUNCTIONS.IPv4CIDRToRange = {
  ret: (a) => {
    need(a, 2)
    return T('Tuple(IPv4, IPv4)')
  },
  run: (v) => {
    const c = Math.min(Number(v[1]), 32)
    const mask = c ? (-1 << (32 - c)) >>> 0 : 0
    const lo = (v4num(v[0]) & mask) >>> 0
    return [v4text(lo), v4text((lo | ~mask) >>> 0)]
  },
}
CONVERT_FUNCTIONS.IPv6CIDRToRange = {
  ret: (a) => {
    need(a, 2)
    return T('Tuple(IPv6, IPv6)')
  },
  run: (v, a) => {
    const b = ip6Of(v[0], (a[0] as Arg).type) as number[]
    const bits = Math.min(Number(v[1]), 128)
    const mask = (i: number) => (bits >= 8 * i + 8 ? 255 : bits <= 8 * i ? 0 : 256 - 2 ** (8 * i + 8 - bits))
    return [ip6Text(b.map((x, i) => x & mask(i))), ip6Text(b.map((x, i) => x | (255 ^ mask(i))))]
  },
}

/** UUID bytes (FixedString(16)) and back; variant 2 stores the first three groups little-endian. */
export const swapGroups = (b: number[]) => [...b.slice(0, 4).reverse(), ...b.slice(4, 6).reverse(), ...b.slice(6, 8).reverse(), ...b.slice(8)]
CONVERT_FUNCTIONS.UUIDNumToString = {
  ret: (a, env) => {
    need(a)
    // The variant picks the byte order of the whole column, so it must be constant.
    if (a[1] && !a[1].konst)
      throw new CHError(Number.parseInt(env?.version ?? '', 10) < 24 ? 69 : 44, 'Second argument of function UUIDNumToString must be constant')
    return S
  },
  run: (v) => {
    const b = latin1(String(v[0]))
    const h = (v[1] === 2 ? swapGroups(b) : b).map((x) => x.toString(16).padStart(2, '0')).join('')
    return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-')
  },
}
CONVERT_FUNCTIONS.UUIDToNum = {
  ret: (a) => {
    need(a)
    if (a.length > 2) throw new CHError(42, `Number of arguments doesn't match: passed ${a.length}, should be 1 or 2`)
    if (bare((a[0] as Arg).type).base !== 'UUID') throw bad('UUIDToNum', (a[0] as Arg).type, 1)
    const variant = a[1] as Arg | undefined
    if (variant) {
      if (!variant.konst) throw new CHError(44, 'Second argument of function UUIDToNum must be constant')
      if (!isInt(bare(variant.type))) throw bad('UUIDToNum', variant.type, 2)
      if (toNumber(variant.value) < 1 || toNumber(variant.value) > 2) throw new CHError(69, 'Second argument of function UUIDToNum must be 1 or 2')
    }
    return FS16
  },
  run: (v) => {
    const b = ((uuidOf(String(v[0])) ?? '').replace(/-/g, '').match(/../g) ?? []).map((x) => Number.parseInt(x, 16))
    return bytesString(Uint8Array.from(v[1] === 2 ? swapGroups(b) : b))
  },
}
CONVERT_FUNCTIONS.UUIDv7ToDateTime = {
  ret: (a) => {
    need(a)
    if (a.length > 2) throw new CHError(42, `Number of arguments doesn't match: passed ${a.length}, should be 1 or 2`)
    if (bare((a[0] as Arg).type).base !== 'UUID') throw bad('UUIDv7ToDateTime', (a[0] as Arg).type, 1)
    const zone = a[1] as Arg | undefined
    if (!zone) return T('DateTime64(3)')
    // A non-string or non-constant zone is an illegal column, not a bad time zone.
    if (!isStringType(bare(zone.type)) || !zone.konst) throw new CHError(44, 'Second argument of function UUIDv7ToDateTime must be constant string')
    return T(`DateTime64(3, '${String(zone.value)}')`)
  },
  // The first 48 bits of a v7 UUID are unix milliseconds; other versions give the epoch.
  run: (v) => {
    const hex = String(v[0]).replace(/-/g, '')
    return Number.parseInt(hex[12] as string, 16) === 7 ? Number.parseInt(hex.slice(0, 12), 16) / 1000 : 0
  },
}
CONVERT_FUNCTIONS.toStringCutToZero = {
  ret: (a) => {
    need(a)
    return S
  },
  run: (v) => String(v[0]).replace(/\0.*/s, ''),
}

// multiplyDecimal and divideDecimal compute in full precision and only then cut to the result scale (default: the larger operand scale).
for (const fn of ['multiplyDecimal', 'divideDecimal'] as const) {
  CONVERT_FUNCTIONS[fn] = {
    ret: (a) => {
      if (a.length < 2 || a.length > 3) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}`)
      a.slice(0, 2).forEach((x, i) => {
        if (!isDecimal(bare(x.type))) throw bad(fn, x.type, i + 1)
      })
      const scale = a[2] ? a[2].value : Math.max(...a.slice(0, 2).map((x) => decimalScale(bare(x.type))))
      if (typeof scale !== 'number') throw bad(fn, (a[2] as Arg).type, 3)
      return T(`Decimal(76, ${scale})`)
    },
    run: (v, a, ret) => {
      const s = decimalScale(ret)
      const x = decimalParts(v[0], decimalScale(bare((a[0] as Arg).type)))
      const y = decimalParts(v[1], decimalScale(bare((a[1] as Arg).type)))
      let n: bigint
      if (fn === 'multiplyDecimal') n = rescaleBig(x.n * y.n, x.scale + y.scale, s)
      else {
        if (y.n === 0n) throw new CHError(153, 'Division by zero')
        const e = y.scale + s - x.scale
        const num = e >= 0 ? x.n * 10n ** BigInt(e) : x.n
        const den = e >= 0 ? y.n : y.n * 10n ** BigInt(-e)
        n = num / den
      }
      const limit = 10n ** 76n
      if (n >= limit || n <= -limit) throw new CHError(407, 'Decimal math overflow')
      return new DecimalValue(n, s)
    },
  }
}

const SIZE_UNITS: Record<string, number> = { B: 1 }
;['K', 'M', 'G', 'T', 'P', 'E'].forEach((u, i) => {
  SIZE_UNITS[`${u}iB`] = 1024 ** (i + 1)
  SIZE_UNITS[`${u}B`] = 1000 ** (i + 1)
})
function parseSize(s: string): number {
  if (/^\s/.test(s)) throw new CHError(27, 'Unexpected whitespace before the number')
  const m = /^([+-]?)(nan|inf(?:inite)?|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([A-Za-z]*)/i.exec(s)
  if (!m) throw new CHError(72, `Cannot parse number in '${s}'`)
  const n = Number(m[2])
  const unit = SIZE_UNITS[m[3] as string]
  if (unit === undefined) throw new CHError(6, `Unknown readable size unit '${m[3]}'`)
  if (s.length > m[0].length) throw new CHError(632, `Unexpected data after the size in ${s}`)
  const bytes = Math.round(n * unit)
  if (!Number.isFinite(n) || (m[1] === '-' && n !== 0) || bytes >= 2 ** 64) throw new CHError(36, `Invalid expression for size: ${s}`)
  return bytes
}
for (const [suffix, mode] of [
  ['', 'throw'],
  ['OrZero', 'zero'],
  ['OrNull', 'null'],
] as const) {
  CONVERT_FUNCTIONS[`parseReadableSize${suffix}`] = {
    ret: (a) => {
      only(`parseReadableSize${suffix}`, a, 1, isStringType)
      return mode === 'null' ? makeNullable(T('UInt64')) : T('UInt64')
    },
    run: (v) => {
      try {
        return narrow(BigInt(parseSize(String(v[0]))))
      } catch (e) {
        if (mode === 'throw' || !(e instanceof CHError)) throw e
        return mode === 'null' ? null : 0
      }
    },
  }
}
