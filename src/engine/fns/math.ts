// Math, bit and number functions: trigonometry, logarithms, bit operations, roundBankers, min2/max2, ...
// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { bare, type CHType, INT_BITS, intType, isFloat, isInt, isNumber, isUnsigned, T, typeToString } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { toNumber } from '../values'
import { F64, narrow } from './util'

/** Every argument must be numeric (Bool included), and there must be exactly `n` of them. */
function check(fn: string, a: Arg[], n: number) {
  if (a.length !== n) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}, should be ${n}`)
  a.forEach((x, i) => {
    if (!isNumber(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function ${fn}`)
  })
}

const bitsOf = (t: CHType) => (bare(t).base === 'Bool' ? 8 : isFloat(t) ? (bare(t).base === 'Float32' ? 32 : 64) : (INT_BITS[bare(t).base] as number))
const signed = (t: CHType) => isFloat(t) || (isInt(t) && !isUnsigned(t))
/** Integer type a bit operation works in: floats become signed integers of their width, Bool becomes UInt8. */
const intOf = (t: CHType, keepFloat = false) => (isInt(t) || (keepFloat && isFloat(t)) ? bare(t) : intType(signed(t), bitsOf(t)))
const big = (x: unknown): bigint => (typeof x === 'bigint' ? x : Number.isFinite(Number(x)) ? BigInt(Math.trunc(Number(x))) : 0n)
const wrap = (t: CHType, bits: number, n: bigint) => narrow(signed(t) ? BigInt.asIntN(bits, n) : BigInt.asUintN(bits, n))

// Float64 in, Float64 out. tanh and sigmoid keep Float32 like exp and log.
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
    ret: (a) => {
      check(name, a, 2)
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
      check(name, a, 2)
      return intType(
        a.some((x) => signed(x.type)),
        Math.max(...a.map((x) => bitsOf(x.type)))
      )
    },
    run: (v, _a, ret, env) => {
      if (ret.base === 'IPv6') throw new CHError(Number.parseInt(env.version, 10) < 24 ? 43 : 48, `Illegal type IPv6 of argument of function ${name}`)
      return wrap(ret, bitsOf(ret), f(big(v[0]), big(v[1])))
    },
  }
}
MATH_FUNCTIONS.bitNot = {
  ret: (a) => {
    check('bitNot', a, 1)
    return intOf((a[0] as Arg).type)
  },
  run: (v, _a, ret) => wrap(ret, bitsOf(ret), ~big(v[0])),
}
// Shifts and rotations: the first argument gives the type, a count past its width shifts everything out.
const SHIFT: Record<string, (x: bigint, n: bigint, bits: number) => bigint> = {
  bitShiftLeft: (x, n, bits) => (n < bits ? x << n : 0n),
  bitShiftRight: (x, n, bits) => (n < bits ? x >> n : 0n),
}
for (const [name, f] of Object.entries(SHIFT)) {
  MATH_FUNCTIONS[name] = {
    ret: (a) => {
      check(name, a, 2)
      return intOf((a[0] as Arg).type)
    },
    run: (v, _a, ret) => wrap(ret, bitsOf(ret), f(big(v[0]), big(v[1]), bitsOf(ret))),
  }
}

MATH_FUNCTIONS.roundToExp2 = {
  ret: (a) => {
    check('roundToExp2', a, 1)
    return intOf((a[0] as Arg).type, true)
  },
  run: (v) => {
    const x = toNumber(v[0])
    if (!(x > 0)) return 0
    if (x < 1) return 1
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
