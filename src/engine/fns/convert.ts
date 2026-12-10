// Type conversions: toFixedString, toDecimal*, toInt128/256, toUInt128/256, *OrDefault, reinterpretAs*, makeDate*, bin, unhex.
// Import values only from ../../types and ../values; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { bare, type CHType, decimalScale, INT_BITS, isFloat, isUnsigned, makeNullable, T, typeToString } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { DAY, parseDate, parseDateTime, toNumber, tzOffset } from '../values'

const S = T('String')
const need = (a: Arg[], n = 1) => {
  if (a.length < n) throw new CHError(42, `Number of arguments doesn't match: passed ${a.length}, should be at least ${n}`)
}
const bad = (fn: string, t: CHType, n = 1) => new CHError(43, `Illegal type ${typeToString(t)} of argument #${n} of function ${fn}`)
const narrow = (n: bigint): number | bigint => (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n)

/** Exact integer of a value, or null when it is not one (text must be a whole integer, as in ClickHouse). */
function toBig(x: unknown): bigint | null {
  if (typeof x === 'bigint') return x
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

type Mode = 'throw' | 'zero' | 'null' | 'default'

/** Result of one conversion: undefined when the value does not convert exactly, as in the OrZero/OrNull/OrDefault families. */
type Parse = (x: unknown, a: Arg[], tz: string, major: number) => unknown

/**
 * to<Type>, to<Type>OrZero, OrNull and OrDefault for one result type. OrDefault handles NULL
 * itself; toDateTimeOrDefault(x, tz[, default]) takes a timezone first.
 */
function family(name: string, t: CHType, parse: Parse, out: Record<string, ScalarDef>, modes: Mode[], zone = false, since = 0) {
  for (const mode of modes) {
    const isDefault = mode === 'default'
    out[`to${name}${{ throw: '', zero: 'OrZero', null: 'OrNull', default: 'OrDefault' }[mode]}`] = {
      ret: (a) => {
        if (!isDefault) need(a)
        const tz = zone && a[1]?.konst && typeof a[1].value === 'string' ? a[1].value : ''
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
        if (mode === 'zero') return 0
        if (mode === 'null') return null
        if (isDefault) return v[zone && typeof v[1] === 'string' ? 2 : 1] ?? 0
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
    if (strict && src.startsWith('Float') && !Number.isInteger(x)) return undefined
    const ip = bare((a[0] as Arg).type).base === 'IPv4' && typeof x === 'string'
    const uuid = bare((a[0] as Arg).type).base === 'UUID'
    // Only UInt128 converts from UUID, from 24.8 on.
    if (uuid && (major < 24 || t.base !== 'UInt128')) throw new CHError(48, 'Conversion from UUID is not supported')
    const n = ip ? x.split('.').reduce((s, p) => s * 256n + BigInt(p), 0n) : uuid ? BigInt(`0x${String(x).replace(/-/g, '')}`) : toBig(x)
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
      if (new TextEncoder().encode(v[0] as string).length > (v[1] as number)) throw new CHError(131, `String too long for type FixedString(${v[1]})`)
      return v[0]
    },
  },
  toDate32: {
    ret: (a) => {
      need(a)
      return T('Date32')
    },
    run: (v, a) =>
      (typeof v[0] === 'string'
        ? parseDate(v[0])
        : bare((a[0] as Arg).type).base.startsWith('DateTime')
          ? Math.floor(toNumber(v[0]) / DAY)
          : Math.trunc(toNumber(v[0]))) ?? 0,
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
      else if (typeof x === 'string' && t.base !== 'UUID' && t.base !== 'IPv6') bytes = [...new TextEncoder().encode(x)]
      else if (typeof x === 'string') bytes = [...x.replace(/-/g, '').matchAll(/../g)].map((m) => Number.parseInt(m[0], 16))
      else {
        const dec = t.base.startsWith('Decimal')
        const w = isFloat(t)
          ? t.base === 'Float32'
            ? 4
            : 8
          : t.base === 'Date'
            ? 2
            : t.base === 'Date32' || t.base === 'DateTime' || t.base === 'Decimal32'
              ? 4
              : t.base === 'DateTime64' || dec
                ? 8
                : (INT_BITS[t.base] ?? 8) / 8
        // Floats and decimals come out in memory (little-endian) byte order, integers and dates most significant byte first.
        const n = isFloat(t) ? floatBits(x as number, w) : BigInt.asUintN(w * 8, toBig(dec ? (x as number) * 10 ** decimalScale(t) : x) ?? 0n)
        const le = isFloat(t) || dec
        bytes = Array.from({ length: w }, (_, i) => Number((n >> BigInt(8 * (le ? i : w - 1 - i))) & 0xffn))
      }
      return bytes.map((b) => b.toString(2).padStart(8, '0')).join('')
    },
  },
  unhex: {
    ret: (a) => {
      need(a)
      return S
    },
    run: (v) => {
      const s = String(v[0])
      const bytes: number[] = []
      for (let i = 0; i < s.length; i += 2) bytes.push(Number.parseInt(s.slice(i, i + 2), 16) || 0)
      return new TextDecoder().decode(new Uint8Array(bytes))
    },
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
    (x) => {
      if (typeof x === 'string') return x.trim() === '' || Number.isNaN(Number(x)) ? undefined : Number(x)
      const n = Number(x)
      // Only exactly representable values convert.
      return (name === 'Float32' ? Math.fround(n) === n : typeof x !== 'bigint' || BigInt(n) === x) ? n : undefined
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
  [128, 38],
  [256, 76],
] as const) {
  const lim = 10 ** p
  CONVERT_FUNCTIONS[`toDecimal${bits}`] = {
    ret: (a) => {
      need(a, 2)
      const s = a[1]?.value
      if (!a[1]?.konst || typeof s !== 'number') throw bad(`toDecimal${bits}`, (a[1] as Arg).type, 2)
      if (s < 0 || s > p) throw new CHError(69, `Scale ${s} is out of bounds`)
      return T(`Decimal(${p}, ${s})`)
    },
    run: (v) => {
      const f = 10 ** Number(v[1])
      const x = typeof v[0] === 'string' ? Number(v[0]) : toNumber(v[0])
      if (Number.isNaN(x)) throw new CHError(72, `Cannot parse ${String(v[0])} as Decimal`)
      // Text overflow is ARGUMENT_OUT_OF_BOUND, numeric overflow DECIMAL_OVERFLOW.
      if (Math.abs(x * f) >= lim) throw new CHError(typeof v[0] === 'string' ? 69 : 407, 'Decimal value is out of range')
      return Math.trunc(x * f) / f
    },
  }
}
