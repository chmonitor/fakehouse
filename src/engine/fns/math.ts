// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  hasNullable,
  INT_BITS,
  intType,
  isDecimal,
  isFloat,
  isInt,
  isNumber,
  isStringType,
  isTuple,
  isUnsigned,
  makeNullable,
  supertype,
  T,
  tupleElements,
  typeToString,
} from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { bytesString, stringBytes } from '../text'
import { compareValues, toNumber } from '../values'
import { ip6Bytes, ip6Text } from './convert'
import { enc, F64, narrow } from './util'

/** Every argument must be numeric (Bool included), and there must be exactly `n` of them. */
function check(fn: string, a: Arg[], n: number) {
  if (a.length !== n) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}, should be ${n}`)
  a.forEach((x, i) => {
    if (!isNumber(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function ${fn}`)
  })
}

/** Bit operations take integers only; a Float argument is an illegal type. */
const noFloat = (fn: string, a: Arg[]) => {
  const j = a.findIndex((x) => isFloat(bare(x.type)))
  if (j >= 0) throw new CHError(43, `Illegal type ${typeToString((a[j] as Arg).type)} of argument #${j + 1} of function ${fn}`)
}

const bitsOf = (t: CHType) => (bare(t).base === 'Bool' ? 8 : isFloat(t) ? (bare(t).base === 'Float32' ? 32 : 64) : (INT_BITS[bare(t).base] as number))
const signed = (t: CHType) => isFloat(t) || (isInt(t) && !isUnsigned(t))
/** Integer type a bit operation works in: floats become signed integers of their width, Bool becomes UInt8. */
const intOf = (t: CHType, keepFloat = false) => (isInt(t) || (keepFloat && isFloat(t)) ? bare(t) : intType(signed(t), bitsOf(t)))
const big = (x: unknown): bigint => (typeof x === 'bigint' ? x : Number.isFinite(Number(x)) ? BigInt(Math.trunc(Number(x))) : 0n)
const wrap = (t: CHType, bits: number, n: bigint) => narrow(signed(t) ? BigInt.asIntN(bits, n) : BigInt.asUintN(bits, n))

// Float64 in, Float64 out. tanh and sigmoid keep Float32 like exp and log.
const rad = Math.PI * 2
// exp(-x*x) with x*x split in an exact part and a remainder, so large x keep their last digits.
const expSq = (x: number) => {
  const h = Math.round(x * 1048576) / 1048576
  const l = x - h
  return Math.exp(-h * h) * Math.exp(-(2 * h * l + l * l))
}
const erf = (x: number): number => {
  if (x < 0) return -erf(-x)
  if (x >= 2.5) return 1 - erfc(x)
  // Non-alternating series, stable for small x.
  let term = x
  let sum = x
  for (let n = 1; n < 100 && term > sum * 1e-17; n++) sum += term *= (2 * x * x) / (2 * n + 1)
  return (2 / Math.sqrt(Math.PI)) * expSq(x) * sum
}
const erfc = (x: number): number => {
  if (x < 0) return 2 - erfc(-x)
  if (x < 2.5) return 1 - erf(x)
  let f = x
  for (let k = 80; k > 0; k--) f = x + k / 2 / f
  return expSq(x) / Math.sqrt(Math.PI) / f
}
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
]
const tgamma = (x: number): number => {
  if (Number.isInteger(x)) {
    if (x === 0) return Number.POSITIVE_INFINITY
    if (x < 0) return Number.NaN
    let r = 1
    for (let i = 2; i < x && r < Number.POSITIVE_INFINITY; i++) r *= i
    return r
  }
  if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * tgamma(1 - x))
  x -= 1
  const t = x + 7.5
  let s = LANCZOS[0] as number
  for (let i = 1; i < 9; i++) s += (LANCZOS[i] as number) / (x + i)
  return Math.sqrt(rad) * t ** (x + 0.5) * Math.exp(-t) * s
}
const UNARY: Record<string, (x: number) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  // glibc's formula: Math.asinh's last digit differs between Bun releases.
  asinh: (x) => {
    const a = Math.abs(x)
    const r = a > 2 ? Math.log(2 * a + 1 / (Math.sqrt(x * x + 1) + a)) : a < 2 ** -28 ? a : Math.log1p(a + (x * x) / (1 + Math.sqrt(1 + x * x)))
    return x < 0 ? -r : r
  },
  acosh: Math.acosh,
  atanh: Math.atanh,
  log2: Math.log2,
  log1p: Math.log1p,
  exp10: (x) => 10 ** x,
  cbrt: Math.cbrt,
  erf,
  erfc,
  tgamma,
  sigmoid: (x) => 1 / (1 + Math.exp(-x)),
}
const KEEP32 = /^(tanh|sigmoid)$/
const BINARY: Record<string, (x: number, y: number) => number> = { atan2: Math.atan2, hypot: Math.hypot, min2: Math.min, max2: Math.max }

export const MATH_FUNCTIONS: Record<string, ScalarDef> = {}

for (const [name, f] of Object.entries(UNARY)) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      check(name, a, 1)
      return KEEP32.test(name) && bare((a[0] as Arg).type).base === 'Float32' ? T('Float32') : F64
    },
    run: (v, _a, ret) => (ret.base === 'Float32' ? Math.fround(f(toNumber(v[0]))) : f(toNumber(v[0]))),
  }
}
for (const [name, f] of Object.entries(BINARY)) {
  MATH_FUNCTIONS[name] = {
    ret: (a, env) => {
      check(name, a, 2)
      // Before 24.8 these reject Decimal arguments.
      const strict = /^(atan2|hypot|min2|max2)$/.test(name) && Number.parseInt(env?.version ?? '', 10) < 24
      const dec = strict ? a.findIndex((x) => isDecimal(x.type)) : -1
      if (dec >= 0) throw new CHError(43, `Illegal type ${typeToString((a[dec] as Arg).type)} of argument #${dec + 1} of function ${name}`)
      return F64
    },
    run: (v) => f(toNumber(v[0]), toNumber(v[1])),
  }
}

// Bit operations work on the two's complement of the operands; the result is as wide as the widest one.
const BIT2: Record<string, (x: bigint, y: bigint) => bigint> = {
  bitAnd: (x, y) => x & y,
  bitOr: (x, y) => x | y,
  bitXor: (x, y) => x ^ y,
}
for (const [name, f] of Object.entries(BIT2)) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      // IPv6 operands are an error that depends on the version (see run), so type the call and let run decide.
      if (a.some((x) => bare(x.type).base === 'IPv6')) return T('IPv6')
      // FixedString operands of one width work byte by byte.
      if (a.length === 2 && a.every((x) => bare(x.type).base === 'FixedString' && typeToString(bare(x.type)) === typeToString(bare((a[0] as Arg).type))))
        return bare((a[0] as Arg).type)
      check(name, a, 2)
      noFloat(name, a)
      return intType(
        a.some((x) => signed(x.type)),
        Math.max(...a.map((x) => bitsOf(x.type)))
      )
    },
    run: (v, a, ret, env) => {
      if (ret.base === 'IPv6' || ret.base === 'FixedString') {
        const ip = ret.base === 'IPv6'
        const major = Number.parseInt(env.version, 10)
        // From 25.x on two IPv6 values combine like their 16 bytes.
        if (ip && (major < 25 || a.some((x) => bare(x.type).base !== 'IPv6')))
          throw new CHError(major < 24 ? 43 : 48, `Illegal type IPv6 of argument of function ${name}`)
        const [x, y] = v.map((s) => (ip ? ip6Bytes(s as string) : [...stringBytes(s as string)])) as [number[], number[]]
        const r = x.map((p, i) => Number(f(BigInt(p), BigInt(y[i] as number))) & 255)
        return ip ? ip6Text(r) : bytesString(Uint8Array.from(r))
      }
      return wrap(ret, bitsOf(ret), f(big(v[0]), big(v[1])))
    },
  }
}
MATH_FUNCTIONS.bitNot = {
  ret: (a) => {
    if (a.length === 1 && bare((a[0] as Arg).type).base === 'FixedString') return bare((a[0] as Arg).type)
    check('bitNot', a, 1)
    return intOf((a[0] as Arg).type)
  },
  run: (v, _a, ret) =>
    ret.base === 'FixedString' ? bytesString(Uint8Array.from([...stringBytes(v[0] as string)].map((p) => p ^ 255))) : wrap(ret, bitsOf(ret), ~big(v[0])),
}
// Shifts and rotations: the first argument gives the type, a count past its width shifts everything out.
const SHIFT: Record<string, (x: bigint, n: bigint, bits: number) => bigint> = {
  bitShiftLeft: (x, n, bits) => (n >= 0n && n < bits ? x << n : 0n),
  bitShiftRight: (x, n, bits) => (n >= 0n && n < bits ? x >> n : 0n),
  bitRotateLeft: (x, n, bits) => {
    const u = BigInt.asUintN(bits, x)
    const k = n % BigInt(bits)
    return (u << k) | (u >> (BigInt(bits) - k))
  },
  bitRotateRight: (x, n, bits) => {
    const u = BigInt.asUintN(bits, x)
    const k = n % BigInt(bits)
    return (u >> k) | (u << (BigInt(bits) - k))
  },
}
for (const [name, f] of Object.entries(SHIFT)) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      // Strings shift as one byte string and keep their type.
      if (a.length === 2 && bare((a[0] as Arg).type).base === 'String') return T('String')
      if (a.length === 2 && bare((a[0] as Arg).type).base === 'FixedString') return bare((a[0] as Arg).type)
      check(name, a, 2)
      noFloat(name, a)
      // The result is as wide as the widest operand, the shift count included.
      return intType(
        a.some((x) => signed(x.type)),
        Math.max(...a.map((x) => bitsOf(x.type)))
      )
    },
    run: (v, _a, ret, env) => {
      const n = big(v[1])
      const major = Number.parseInt(env.version, 10)
      // A negative count is an error from 24.8 on; before that it shifts everything out.
      if (n < 0n && major >= 24) throw new CHError(69, `Shift count ${n} is out of bounds`)
      if (ret.base === 'String' || ret.base === 'FixedString') {
        const bytes = [...stringBytes(v[0] as string)]
        const width = bytes.length
        const zero = ret.base === 'FixedString' ? '\0'.repeat(width) : ''
        if (n < 0n || n >= BigInt(width * 8)) return zero
        // A String shifted left grows: the high bits of each byte move to the byte before it.
        if (ret.base === 'String' && name === 'bitShiftLeft') {
          if (!width) return ''
          const whole = Number(n / 8n)
          const k = Number(n % 8n)
          const out: number[] = []
          if (k) out.push((bytes[0] as number) >> (8 - k))
          for (let i = 0; i < width; i++) out.push((((bytes[i] as number) << k) & 0xff) | (i + 1 < width ? (bytes[i + 1] as number) >> (8 - k) : 0))
          for (let i = 0; i < whole; i++) out.push(0)
          return bytesString(Uint8Array.from(out))
        }
        let x = 0n
        for (const b of bytes) x = (x << 8n) | BigInt(b)
        const bits = BigInt(width * 8)
        const right = /Right$/.test(name)
        const rotate = name.startsWith('bitRotate')
        const k = rotate ? n % bits : n
        const y = BigInt.asUintN(width * 8, rotate ? (right ? (x >> k) | (x << (bits - k)) : (x << k) | (x >> (bits - k))) : right ? x >> k : x << k)
        return bytesString(Uint8Array.from(Array.from({ length: width }, (_, i) => Number((y >> BigInt((width - 1 - i) * 8)) & 255n))))
      }
      // From 24 the shift count is bounded by the first argument's width, not the widened result's.
      const bound = major >= 24 ? bitsOf((_a[0] as Arg).type) : bitsOf(ret)
      return wrap(ret, bitsOf(ret), f(big(v[0]), n, bound))
    },
  }
}
// Test-only helpers from the server's bit tests. __bitSwapLastTwo keeps the low two
// bits with their order swapped; __bitWrapperFunc reports "no bit set" as 2 and any
// set bit as 1.
for (const [name, f] of [
  ['__bitSwapLastTwo', (x: bigint) => ((x & 1n) << 1n) | ((x >> 1n) & 1n)],
  ['__bitWrapperFunc', (x: bigint) => (x === 0n ? 2n : 1n)],
] as const) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}, should be 1`)
      const t = (a[0] as Arg).type
      if (bare(t).base === 'Nothing') return T('Nullable(Nothing)')
      if (!isNumber(t)) throw new CHError(43, `Illegal type ${typeToString(t)} of argument #1 of function ${name}`)
      return hasNullable(t) ? makeNullable(T('UInt8')) : T('UInt8')
    },
    run: (v) => Number(f(big(v[0]))),
  }
}
MATH_FUNCTIONS.bitTest = {
  ret: (a) => {
    check('bitTest', a, 2)
    noFloat('bitTest', a)
    return T('UInt8')
  },
  run: (v, a, _r, env) => {
    // Before 24.1 an out-of-bound position wrapped instead of erroring.
    if (Number.parseInt(env.version, 10) >= 24) {
      const width = BigInt(bitsOf((a[0] as Arg).type))
      const pos = big(v[1])
      if (pos < 0n || pos >= width) throw new CHError(12, `Argument index ${pos} is out of range for bitTest`)
    }
    return Number((big(v[0]) >> big(v[1])) & 1n)
  },
}

/** Powers of two or ten as UInt64, 0 below zero and saturated at the top. */
for (const [name, base] of [
  ['intExp2', 2n],
  ['intExp10', 10n],
] as const) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      check(name, a, 1)
      return T('UInt64')
    },
    run: (v, a, _r, env) => {
      const major = Number.parseInt(env.version, 10)
      // 25.8 made NaN an argument error; earlier it fell through to the shift.
      if (Number.isNaN(toNumber(v[0])) && (major > 25 || (major === 25 && Number.parseInt(env.version.split('.')[1] ?? '0', 10) >= 8)))
        throw new CHError(36, `Argument for function ${name} cannot be NaN`)
      if (base === 10n && Number.isNaN(toNumber(v[0]))) return narrow(0n)
      const x = toNumber(v[0])
      const max = 2n ** 64n - 1n
      // +inf saturates from 25.8; before that it fell through the shift (2^0 = 1) and 10^n gave 0.
      if (!Number.isFinite(x)) {
        if (x > 0 && major >= 25) return narrow(max)
        if (base === 10n) return narrow(0n)
      }
      // A negative float is clamped to zero in every version; a negative integer still wraps before 25.
      if (x < 0 && (base === 10n || isFloat((a[0] as Arg).type))) return narrow(0n)
      const n = big(v[0])
      // 2^n: before 25 the shift count wraps modulo 64; 25.8 reads it as a signed 64-bit value and
      // saturates, and 26.10 saturates but keeps the unsigned value of a UInt64 argument.
      if (base === 2n) {
        if (major < 25) return narrow(1n << BigInt.asUintN(6, n))
        if (major === 25 ? BigInt.asIntN(64, n) < 0n : n < 0n) return narrow(0n)
        return narrow(n >= 64n ? max : 1n << n)
      }
      // 10^n reads its argument as a signed value and saturates at UInt64 from 20 up.
      return narrow(BigInt.asIntN(64, n) < 0n ? 0n : n > 19n ? max : 10n ** n)
    },
  }
}
MATH_FUNCTIONS.roundToExp2 = {
  ret: (a) => {
    check('roundToExp2', a, 1)
    return intOf((a[0] as Arg).type, true)
  },
  run: (v, _a, ret) => {
    const x = toNumber(v[0])
    if (isFloat(ret)) {
      // Largest power of two not above |x|, with x's sign (0.9 -> 0.5, -0.2 -> -0.125).
      if (x === 0 || !Number.isFinite(x)) return x || 0
      const r = 2 ** Math.floor(Math.log2(Math.abs(x)))
      return x < 0 ? -r : r
    }
    if (!(x > 0)) return 0
    return narrow(2n ** BigInt(big(v[0]).toString(2).length - 1))
  },
}

/** Round half to even at `d` decimal places; whole numbers only change for a negative `d`. */
MATH_FUNCTIONS.roundBankers = {
  ret: (a) => {
    if (a.length < 1 || a.length > 2) throw new CHError(42, `Number of arguments for function roundBankers doesn't match: passed ${a.length}`)
    check('roundBankers', a, a.length)
    return bare((a[0] as Arg).type)
  },
  run: (v, _a, ret) => {
    const d = v.length > 1 ? Number(v[1]) : 0
    const whole = isInt(ret) || ret.base === 'Bool'
    if (whole && d >= 0) return v[0]
    const f = 10 ** Math.abs(d)
    const y = d < 0 ? toNumber(v[0]) / f : toNumber(v[0]) * f
    const r = Math.round(y)
    const e = Math.abs(y % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r
    const out = d < 0 ? e * f : e / f
    return ret.base === 'Float32' ? Math.fround(out) : whole ? narrow(BigInt(out)) : out
  },
}

/** bitTestAll / bitTestAny: do all (or any) of the listed bit positions hold a 1. */
for (const [name, all] of [
  ['bitTestAll', true],
  ['bitTestAny', false],
] as const) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      if (a.length < 2) throw new CHError(35, `Number of arguments for function ${name} doesn't match: passed ${a.length}, should be at least 2`)
      check(name, a, a.length)
      return T('UInt8')
    },
    run: (v, a, _r, env) => {
      // Before 24.1 an out-of-bound position wrapped instead of erroring.
      if (Number.parseInt(env.version, 10) >= 24) {
        const width = BigInt(bitsOf((a[0] as Arg).type))
        for (const p of v.slice(1)) {
          const pos = big(p)
          if (pos < 0n || pos >= width) throw new CHError(12, `Argument index ${pos} is out of range for ${name}`)
        }
      }
      const hit = v.slice(1).map((p) => ((big(v[0]) >> big(p)) & 1n) === 1n)
      return Number(all ? hit.every(Boolean) : hit.some(Boolean))
    },
  }
}
MATH_FUNCTIONS.bitHammingDistance = {
  ret: (a, env) => {
    // A string operand compares as bytes and gives UInt64.
    if (a.length === 2 && (isStringType((a[0] as Arg).type) || isStringType((a[1] as Arg).type))) return T('UInt64')
    check('bitHammingDistance', a, 2)
    // From 24 the result holds one bit per input bit: a 256-bit first argument needs 16 bits.
    return Number.parseInt(env?.version ?? '', 10) >= 24 && bitsOf((a[0] as Arg).type) >= 256 ? T('UInt16') : T('UInt8')
  },
  // Before 24.1 only the low 64-bit limb of a wide type is compared.
  run: (v, a, _r, env) => {
    // A string is compared byte by byte with the shorter one zero-padded.
    if (typeof v[0] === 'string' || typeof v[1] === 'string') {
      const x = enc.encode(typeof v[0] === 'string' ? v[0] : String(v[0]))
      const y = enc.encode(typeof v[1] === 'string' ? v[1] : String(v[1]))
      const n = Math.max(x.length, y.length)
      let bits = 0
      for (let i = 0; i < n; i++) {
        let z = (x[i] ?? 0) ^ (y[i] ?? 0)
        while (z) {
          bits += z & 1
          z >>= 1
        }
      }
      return bits
    }
    const wide = Number.parseInt(env.version, 10) >= 24
    if (!wide) {
      const x = BigInt.asUintN(64, big(v[0]))
      const y = BigInt.asUintN(64, big(v[1]))
      return (x ^ y).toString(2).replace(/0/g, '').length
    }
    // Both operands widen to the larger width, sign-extending a signed one, then every bit counts.
    const width = Math.max(bitsOf((a[0] as Arg).type), bitsOf((a[1] as Arg).type))
    const x = BigInt.asUintN(width, big(v[0]))
    const y = BigInt.asUintN(width, big(v[1]))
    return (x ^ y).toString(2).replace(/0/g, '').length
  },
}

const wholeType = (fn: string, a: Arg[]) => {
  if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}, should be 1`)
  const t = bare((a[0] as Arg).type)
  if (isFloat(t)) throw new CHError(48, `Argument of type ${typeToString(t)} is not supported by function ${fn}`)
  if (!(isInt(t) || t.base === 'Bool')) throw new CHError(43, `Illegal type ${typeToString(t)} of argument of function ${fn}`)
  return t
}
MATH_FUNCTIONS.byteSwap = {
  ret: (a) => intOf(wholeType('byteSwap', a)),
  run: (v, _a, ret) => {
    const bits = bitsOf(ret)
    let n = BigInt.asUintN(bits, big(v[0]))
    let r = 0n
    for (let i = 0; i < bits; i += 8, n >>= 8n) r = (r << 8n) | (n & 0xffn)
    return wrap(ret, bits, r)
  },
}
/** The set bits of an integer as values (the top bit of a signed type is negative). */
const bitmask = (v: unknown, t: CHType) => {
  const bits = bitsOf(t)
  const n = BigInt.asUintN(bits, big(v))
  return Array.from({ length: bits }, (_, i) => ((n >> BigInt(i)) & 1n ? (signed(t) && i === bits - 1 ? -(1n << BigInt(i)) : 1n << BigInt(i)) : null))
    .filter((x) => x !== null)
    .map(narrow)
}
MATH_FUNCTIONS.bitmaskToArray = {
  ret: (a) => ({ base: 'Array', args: [wholeType('bitmaskToArray', a)] }),
  run: (v, a) => (bare((a[0] as Arg).type).base === 'Bool' ? (big(v[0]) ? [true] : []) : bitmask(v[0], bare((a[0] as Arg).type))),
}
MATH_FUNCTIONS.bitmaskToList = {
  ret: (a) => {
    wholeType('bitmaskToList', a)
    return T('String')
  },
  run: (v, a) => bitmask(v[0], intOf(bare((a[0] as Arg).type))).join(','),
}

// One argument returns itself, two the mean (rounded down for integers); a NULL side yields the other.
MATH_FUNCTIONS.midpoint = {
  ret: (a) => {
    if (a.length === 0) throw new CHError(42, "Number of arguments for function midpoint doesn't match: passed 0")
    const t = a.length === 1 ? (a[0] as Arg).type : (supertype(a.map((x) => x.type)) ?? (a[0] as Arg).type)
    if (a.length > 1 && !isNumber(t) && !isNumber(bare(t))) throw new CHError(43, `Illegal type ${typeToString(t)} of argument of function midpoint`)
    return a.length > 1 && a.some((x) => x.type.base === 'Nullable') ? makeNullable(t) : t
  },
  run: (v, _a, ret) => {
    if (v.length === 1 || v[0] === null || v[1] === null) return v[0] ?? v[1] ?? null
    if (isFloat(ret) || ret.base.startsWith('Decimal') || ret.base === 'Nullable') return (toNumber(v[0]) + toNumber(v[1])) / 2
    return narrow((big(v[0]) + big(v[1])) >> 1n)
  },
  nulls: 'skip',
}

/** divide, intDiv, modulo and positiveModulo that answer NULL for a zero divisor instead of failing. */
const abs = (n: bigint) => (n < 0n ? -n : n)
const DIV: Record<string, (x: bigint, y: bigint) => bigint> = {
  moduloOrZero: (x, y) => x % y,
  intDivOrNull: (x, y) => x / y,
  moduloOrNull: (x, y) => x % y,
  positiveModuloOrNull: (x, y) => ((x % y) + abs(y)) % abs(y),
}
for (const name of ['divideOrNull', 'moduloOrZero', ...Object.keys(DIV)]) {
  const orZero = name === 'moduloOrZero'
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      check(name, a, 2)
      const [x, y] = a.map((p) => p.type) as [CHType, CHType]
      const wrapNull = (t: CHType) => (orZero ? t : makeNullable(t))
      if (name === 'divideOrNull' || !(isInt(x) && isInt(y))) return wrapNull(name === 'intDivOrNull' ? T('Int64') : F64)
      // Integer results follow the operands; modulo takes the divisor's width.
      return wrapNull(intType(signed(x) || signed(y), name === 'intDivOrNull' ? Math.max(bitsOf(x), bitsOf(y)) : bitsOf(y)))
    },
    run: (v, a, ret) => {
      const [x, y] = v as [number, number]
      if (Number(y) === 0) return orZero ? 0 : null
      const whole = isInt((a[0] as Arg).type) && isInt((a[1] as Arg).type)
      const f = DIV[name]
      if (f && whole) return wrap(bare(ret), bitsOf(ret), f(big(x), big(y)))
      const [p, q] = [Number(x), Number(y)]
      return name === 'divideOrNull'
        ? p / q
        : name === 'intDivOrNull'
          ? narrow(BigInt(Math.trunc(p / q)))
          : name === 'moduloOrNull' || orZero
            ? p % q
            : ((p % q) + Math.abs(q)) % Math.abs(q)
    },
  }
}

/** Logical xor of any number of arguments (non-zero is true). */
MATH_FUNCTIONS.xor = {
  ret: (a) => {
    if (a.length === 0) throw new CHError(35, "Number of arguments for function xor doesn't match: passed 0, should be at least 1")
    a.forEach((x, i) => {
      if (!isNumber(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function xor`)
    })
    return a.some((x) => bare(x.type).base === 'Bool') ? T('Bool') : T('UInt8')
  },
  run: (v, _a, ret) => {
    const n = v.reduce((acc: number, x) => acc ^ Number(toNumber(x) !== 0), 0)
    return ret.base === 'Bool' ? n !== 0 : n
  },
}

MATH_FUNCTIONS.tupleHammingDistance = {
  ret: (a) => {
    if (a.length !== 2) throw new CHError(42, `Number of arguments for function tupleHammingDistance doesn't match: passed ${a.length}, should be 2`)
    a.forEach((x, i) => {
      if (!isTuple(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function tupleHammingDistance`)
    })
    const xs = tupleElements(bare(a[0]!.type))
    const ys = tupleElements(bare(a[1]!.type))
    if (xs.length !== ys.length) throw new CHError(43, `Illegal type ${typeToString(a[0]!.type)} of argument #1 of function tupleHammingDistance`)
    let nullable = false
    let nothing = false
    xs.forEach((x, i) => {
      const y = ys[i]!.type
      if (!supertype([x.type, y])) throw new CHError(386, `There is no supertype for types ${typeToString(x.type)}, ${typeToString(y)}`)
      if (hasNullable(x.type) || hasNullable(y)) nullable = true
      if (bare(x.type).base === 'Nothing' || bare(y).base === 'Nothing') nothing = true
    })
    // One UInt8 per element, summed: n elements give UInt8, UInt16, UInt32, then UInt64.
    const sum = T(xs.length <= 1 ? 'UInt8' : xs.length === 2 ? 'UInt16' : xs.length === 3 ? 'UInt32' : 'UInt64')
    return nothing ? T('Nullable(Nothing)') : nullable ? makeNullable(sum) : sum
  },
  run: (v) => {
    const xs = v[0] as unknown[]
    const ys = v[1] as unknown[]
    let n = 0
    for (let i = 0; i < xs.length; i++) {
      if (xs[i] === null || xs[i] === undefined || ys[i] === null || ys[i] === undefined) return null
      if (compareValues(xs[i], ys[i]) !== 0) n++
    }
    return n
  },
}

/** The first argument that is not its type's default; the default when all are. */
MATH_FUNCTIONS.firstNonDefault = {
  ret: (a) => {
    if (a.length === 0) throw new CHError(42, "Number of arguments for function firstNonDefault doesn't match: passed 0, should be at least 1")
    const t = supertype(a.map((x) => x.type)) ?? (a[0] as Arg).type
    return a.some((x) => x.type.base === 'Nullable') ? makeNullable(t) : t
  },
  run: (v, _a, ret) =>
    v.find((x) => !(x === null || x === 0 || x === 0n || x === '' || x === false || (Array.isArray(x) && x.length === 0))) ?? defaultValue(ret),
  nulls: 'skip',
}

MATH_FUNCTIONS.isZeroOrNull = {
  ret: (a) => {
    if (bare((a[0] as Arg).type).base !== 'Nothing') check('isZeroOrNull', a, 1)
    return T('UInt8')
  },
  run: (v) => Number(v[0] === null || Number(v[0]) === 0),
  nulls: 'skip',
}

// x * x: integers double their width up to 64 bits, floats widen to Float64, decimals double their scale.
MATH_FUNCTIONS.sqr = {
  ret: (a) => {
    if (a.length !== 1) throw new CHError(42, `Number of arguments for function sqr doesn't match: passed ${a.length}, should be 1`)
    const t = bare((a[0] as Arg).type)
    if (isDecimal(t)) return T(`Decimal(${[9, 18, 38, 76].find((p) => p >= Number((t.args[0] as { lit: string }).lit))}, ${decimalScale(t) * 2})`)
    if (t.base === 'IPv4') return T('UInt64')
    check('sqr', a, 1)
    return isFloat(t) ? F64 : intType(signed(t), Math.min(bitsOf(t) * 2, Math.max(bitsOf(t), 64)))
  },
  run: (v, a, ret) => {
    const x = v[0]
    if (ret.base === 'Float64') return Number(x) ** 2
    if (isDecimal(ret)) return Number((Number(x) ** 2).toFixed(decimalScale(ret)))
    const n = big(
      bare((a[0] as Arg).type).base === 'IPv4'
        ? String(x)
            .split('.')
            .reduce((s, p) => s * 256 + Number(p), 0)
        : x
    )
    return wrap(ret, bitsOf(ret), n * n)
  },
}
