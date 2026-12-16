/**
 * Scalar functions: return-type rule + implementation for each function the
 * dashboard corpus uses (and a few common neighbours). NULL handling and
 * LowCardinality wrapping follow ClickHouse's default implementation unless a
 * function opts out.
 */

import { CHError } from '../errors'
import {
  bare,
  type CHType,
  decimalScale,
  dt64Precision,
  enumValues,
  hasNullable,
  INT_BITS,
  inner,
  intType,
  isArray,
  isDate,
  isDateTime,
  isDateTime64,
  isDecimal,
  isFloat,
  isInt,
  isMap,
  isNothing,
  isNumber,
  isStringType,
  isTimeLike,
  isTuple,
  isUnsigned,
  makeNullable,
  stripLC,
  stripNullable,
  supertype,
  T,
  tupleElements,
  typeTimezone,
  typeToString,
} from '../types'
import { CONSTANTS_FUNCTIONS } from './fns/constants'
import { CONVERT_FUNCTIONS } from './fns/convert'
import { DATES_FUNCTIONS } from './fns/dates'
import { HASH_FUNCTIONS } from './fns/hash'
import { MATH_FUNCTIONS } from './fns/math'
import { MISC_FUNCTIONS } from './fns/misc'
import { SHINGLE_FUNCTIONS } from './fns/shingle'
import { SIMILARITY_FUNCTIONS } from './fns/similarity'
import { groupsOf, normalizeQueryText, TEXT_FUNCTIONS } from './fns/text'
import { floatText, stringBytes, valueText } from './text'
import {
  civil,
  compareValues,
  DAY,
  parseDate,
  parseDateTime,
  parseDateTime64Text,
  roundDecimal,
  scaleRound,
  toEpochSeconds,
  toNumber,
  truthy,
  tzOffset,
} from './values'

export interface Arg {
  type: CHType
  konst: boolean
  value?: unknown
}

export interface Env {
  tz: string
  /** Query start, epoch seconds. */
  now: number
  hostName: string
  version: string
  uptime: number
  errorName: (code: number) => string
  zkSessionUptime: number
  /** X-ClickHouse-Query-Id of the request (queryID()). */
  queryId: string
  /** Server revision (revision()), per version. */
  revision: number
}

export interface ScalarDef {
  /** The result type; env gives the server version for types that changed between releases. */
  ret: (a: Arg[], env?: Env) => CHType
  run: (v: unknown[], a: Arg[], ret: CHType, env: Env) => unknown
  /**
   * Builds the evaluator of one call site for a function that keeps state
   * across rows (runningDifference): the state must not be shared with other
   * call sites and never folded as a constant.
   */
  stateful?: () => (v: unknown[], a: Arg[], ret: CHType, env: Env) => unknown
  /** 'skip': the function handles NULL arguments itself. */
  nulls?: 'skip'
  /** Result is LowCardinality when every non-constant argument is. */
  lc?: boolean
  args?: [number, number]
}

const S = T('String')
const U8 = T('UInt8')
const U32 = T('UInt32')
const U64 = T('UInt64')
const I64 = T('Int64')
const F64 = T('Float64')

const illegal = (fn: string, t: CHType, n = 1) => new CHError(43, `Illegal type ${typeToString(t)} of argument #${n} of function ${fn}`)
const cannotParseDate = (v: string, t: string): never => {
  throw new CHError(6, `Cannot parse string '${v}' as ${t}`)
}

/** splitByChar/splitByString: max_substrings keeps the first pieces; 0 or less keeps all. */
const splitText = (fn: string, split: (s: string, sep: string) => string[]): ScalarDef => ({
  args: [2, 3],
  ret: (a) => {
    a.forEach((x, i) => {
      const ok = i < 2 ? isStringType : isInt
      if (!isNothing(x.type) && !ok(x.type)) throw illegal(fn, x.type, i + 1)
    })
    return T('Array(String)')
  },
  run: (v) => {
    const out = split(str(v[1]), str(v[0]))
    const max = v[2] === undefined ? 0 : toNumber(v[2])
    return max > 0 ? out.slice(0, max) : out
  },
})

const fixed =
  (t: CHType): ScalarDef['ret'] =>
  () =>
    t

function bits(t: CHType): number {
  const b = bare(t)
  if (b.base === 'Bool') return 8
  if (isFloat(b)) return b.base === 'Float32' ? 32 : 64
  return INT_BITS[b.base] ?? 64
}

/** toTypeName() of 24.1+ prints a named tuple one element per line; the wire type name stays single-line. */
function typeNameMultiline(t: CHType): string {
  if (!t.args.length) return t.base === 'Tuple' ? 'Tuple()' : t.base
  const arg = (a: (typeof t.args)[number]): string => ('base' in a ? typeNameMultiline(a) : 'lit' in a ? a.lit : `${a.field} ${typeNameMultiline(a.type)}`)
  if (t.base === 'Tuple' && t.args.some((a) => !('base' in a) && 'field' in a)) return `Tuple(\n${t.args.map((a) => `    ${arg(a)}`).join(',\n')})`
  return `${t.base}(${t.args.map(arg).join(', ')})`
}

/** The type of -x: floats, decimals and intervals keep theirs, integers widen to signed. */
function negateType(t: CHType): CHType {
  const b = bare(t)
  if (b.base === 'Nothing') return T('Nullable(Nothing)')
  if (isFloat(b) || isDecimal(b)) return b
  if (b.base.startsWith('Interval')) return b
  return intType(true, isUnsigned(b) ? Math.min(bits(b) * 2, 64) : bits(b))
}

/** Storage width in bits of a Decimal type (its precision picks Decimal32/64/128/256). */
const decimalStorageBits = (t: CHType) => {
  const p = Number((bare(t).args[0] as { lit: string }).lit)
  return p <= 9 ? 32 : p <= 18 ? 64 : p <= 38 ? 128 : 256
}
const decimalPrecision = (t: CHType) => Number((bare(t).args[0] as { lit: string }).lit)

/** ClickHouse arithmetic result types. */
export function arithmeticType(op: string, a: CHType, b: CHType, major = 99): CHType {
  const x = bare(a)
  const y = bare(b)
  if (x.base === 'Nothing' || y.base === 'Nothing') return T('Nullable(Nothing)')
  // A date or time is modulo-ed as the unsigned integer it is stored as.
  if (op === 'modulo' && (isTimeLike(x) || isTimeLike(y))) {
    const asNum = (t: CHType) =>
      t.base === 'Date' ? T('UInt16') : t.base === 'Date32' ? T('Int32') : t.base === 'DateTime' ? T('UInt32') : isTimeLike(t) ? T('Int64') : t
    return arithmeticType(op, asNum(x), asNum(y), major)
  }
  const isIv = (t: CHType) => t.base.startsWith('Interval')
  // A string plus an interval reads the string as DateTime64(3); sub-second units widen it.
  const ivPrec = (t: CHType) => (t.base === 'IntervalNanosecond' ? 9 : t.base === 'IntervalMicrosecond' ? 6 : 3)
  if (op === 'plus' || op === 'minus') {
    // 24.1 added string operands to interval arithmetic.
    if (major >= 24 && isStringType(x) && isIv(y)) return T(`DateTime64(${ivPrec(y)})`)
    if (major >= 24 && op === 'plus' && isStringType(y) && isIv(x)) return T(`DateTime64(${ivPrec(x)})`)
    if (isTimeLike(x) && (isIv(y) || isInt(y))) {
      if (isDate(x) && isIv(y) && !/Day|Week|Month|Quarter|Year/.test(y.base)) return T('DateTime')
      return x
    }
    if (op === 'plus' && isTimeLike(y) && (isIv(x) || isInt(x))) return y
    if (op === 'minus' && isTimeLike(x) && isTimeLike(y)) return isDate(x) && isDate(y) ? T('Int32') : T('Int32')
    if (isIv(x) && isIv(y) && x.base === y.base) return x
    if (isIv(x) && isIv(y)) return { base: 'Tuple', args: [x, y] }
  }
  if (op === 'multiply' && (isIv(x) || isIv(y))) return isIv(x) ? x : y
  if (x.base === 'Tuple' || y.base === 'Tuple') {
    // Tuple modulo only exists from 24.1 on.
    if (op === 'modulo' && major < 24) throw illegal(op, b, 2)
    const tx = x.base === 'Tuple' ? tupleElements(x) : null
    const ty = y.base === 'Tuple' ? tupleElements(y) : null
    if (tx && ty && tx.length !== ty.length) throw illegal(op, b, 2)
    // Two tuples multiplied are their dot product; every other tuple case is element-wise.
    if (op === 'multiply' && tx && ty)
      return tx
        .slice(1)
        .reduce(
          (acc, e, i) => arithmeticType('plus', acc, arithmeticType('multiply', e.type, (ty[i + 1] as { type: CHType }).type, major), major),
          arithmeticType('multiply', (tx[0] as { type: CHType }).type, (ty[0] as { type: CHType }).type, major)
        )
    if (op === 'divide' && !tx) throw illegal(op, a, 1)
    // A tuple plus an interval merges into its last matching element, or appends one.
    if (tx && !ty && isIv(y) && (op === 'plus' || op === 'minus')) {
      const last = tx[tx.length - 1]
      const args = tx.map((e) => e.type)
      if (!last || bare(last.type).base !== y.base) args.push(y)
      return { base: 'Tuple', args }
    }
    // A date with a tuple of intervals: every interval is applied in turn.
    if (tx && !ty && isTimeLike(y) && (op === 'plus' || op === 'minus')) {
      if (op === 'minus') throw illegal(op, a, 1)
      return tx.reduce((acc, e) => arithmeticType(op, acc, e.type, major), y)
    }
    if (ty && !tx && isTimeLike(x) && (op === 'plus' || op === 'minus')) return ty.reduce((acc, e) => arithmeticType(op, acc, e.type, major), x)
    // plus and minus take a tuple only as the first argument, except for the date cases above.
    if (ty && !tx && op !== 'multiply') throw illegal(op, a, 1)
    const n = (tx ?? ty)?.length ?? 0
    return {
      base: 'Tuple',
      args: Array.from({ length: n }, (_, i) =>
        arithmeticType(op, tx ? (tx[i] as { type: CHType }).type : x, ty ? (ty[i] as { type: CHType }).type : y, major)
      ),
    }
  }
  if (isDecimal(x) || isDecimal(y)) {
    // intDiv keeps the first argument's integer width (a Decimal's storage width); before 24.8 decimals kept the old type.
    if (op === 'intDiv' && major >= 24) {
      const first = isDecimal(x) ? decimalStorageBits(x) : isFloat(x) ? 64 : bits(x)
      return intType(true, first)
    }
    if (op === 'divide' && (isFloat(x) || isFloat(y))) return F64
    const sx = isDecimal(x) ? decimalScale(x) : 0
    const sy = isDecimal(y) ? decimalScale(y) : 0
    if (isFloat(x) || isFloat(y)) return F64
    const scale = op === 'multiply' ? sx + sy : op === 'divide' ? sx : Math.max(sx, sy)
    // Multiplication keeps the widest operand's precision (as does intDiv before 24.8); the others keep their old rule.
    const widest = Math.max(isDecimal(x) ? decimalPrecision(x) : 0, isDecimal(y) ? decimalPrecision(y) : 0)
    const prec = op === 'multiply' || (op === 'intDiv' && major < 24) ? widest : [x, y].some((t) => /128|256|Decimal\(3[89]/.test(typeToString(t))) ? 38 : 18
    return T(`Decimal(${prec}, ${scale})`)
  }
  const num = (t: CHType) => isInt(t) || isFloat(t) || t.base === 'Bool'
  if (!num(x)) throw illegal(op, a, 1)
  if (!num(y)) throw illegal(op, b, 2)
  const anyFloat = isFloat(x) || isFloat(y)
  const signedX = !isUnsigned(x) && x.base !== 'Bool'
  const signedY = !isUnsigned(y) && y.base !== 'Bool'
  const size = Math.max(bits(x), bits(y))
  const next = (n: number) => (n >= 64 ? n : n * 2)
  switch (op) {
    case 'divide':
      return F64
    case 'intDiv':
      if (anyFloat) return intType(signedX || signedY, 64)
      return intType(signedX || signedY, bits(x))
    case 'modulo':
      if (anyFloat) return F64
      // The result takes the right operand's width, doubled to keep the sign when the left one is signed.
      return intType(signedX, Math.min(64, bits(y) * (signedX ? 2 : 1)))
    case 'minus':
      if (anyFloat) return T(size >= 64 || !(isFloat(x) && isFloat(y)) ? 'Float64' : 'Float64')
      return intType(true, next(size))
    default:
      if (anyFloat) return F64
      return intType(signedX || signedY, next(size))
  }
}

function intervalSeconds(t: CHType): number {
  const m: Record<string, number> = {
    IntervalNanosecond: 1e-9,
    IntervalMicrosecond: 1e-6,
    IntervalMillisecond: 1e-3,
    IntervalSecond: 1,
    IntervalMinute: 60,
    IntervalHour: 3600,
    IntervalDay: DAY,
    IntervalWeek: 7 * DAY,
  }
  return m[bare(t).base] ?? 0
}

const CAL_UNITS = new Set(['Year', 'Quarter', 'Month', 'Week'])
const intervalKind = (a: Arg[]) => bare((a[1] as Arg).type).base.replace(/^Interval/, '')
/**
 * toStartOfInterval over calendar units on a day number. The server anchors
 * month-based grids at 1900-01 and week grids at 1970-01-05 (a Monday).
 */
function startOfIntervalDay(d: number, kind: string, count: number): number {
  if (kind === 'Week') {
    const step = 7 * count
    return 4 + Math.floor((d - 4) / step) * step
  }
  const t = new Date(d * DAY * 1000)
  const y = t.getUTCFullYear()
  if (kind === 'Year') return Date.UTC(y - (((y % count) + count) % count), 0, 1) / 1000 / DAY
  const step = kind === 'Quarter' ? 3 * count : count
  const total = (y - 1900) * 12 + t.getUTCMonth()
  const aligned = Math.floor(total / step) * step
  const ay = 1900 + Math.floor(aligned / 12)
  return Date.UTC(ay, aligned - Math.floor(aligned / 12) * 12, 1) / 1000 / DAY
}

function addInterval(v: number, vt: CHType, n: number, it: CHType, sign: number, rt: CHType, tz: string): number {
  const unit = bare(it).base
  const isDays = isDate(vt)
  if (unit === 'IntervalMonth' || unit === 'IntervalQuarter' || unit === 'IntervalYear') {
    const months = n * sign * (unit === 'IntervalYear' ? 12 : unit === 'IntervalQuarter' ? 3 : 1)
    const secs = isDays ? v * DAY : v
    const c = civil(secs, isDays ? 'UTC' : tz)
    const d = new Date(Date.UTC(c.y, c.m - 1 + months, 1))
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    // civil() drops sub-second ticks; keep them so DateTime64 keeps its fraction.
    const out = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), Math.min(c.d, lastDay), c.h, c.mi, c.s) / 1000 + (secs - Math.floor(secs))
    return isDays && isDate(rt) ? Math.floor(out / DAY) : out - (isDays ? 0 : tzOffset(out, tz))
  }
  if (isDays && isDate(rt)) return v + (n * sign * intervalSeconds(it)) / DAY
  const base = isDays ? v * DAY : v
  return base + n * sign * intervalSeconds(it)
}

function arithOne(op: string, x: unknown, xt: CHType, y: unknown, yt: CHType, ret: CHType, env: Env, a: Arg[]): unknown {
  if (x === null || y === null) return null
  if (op === 'plus' || op === 'minus') {
    if (isTimeLike(xt) && yt.base.startsWith('Interval')) return addInterval(Number(x), xt, toNumber(y), yt, op === 'plus' ? 1 : -1, ret, env.tz)
    if (isTimeLike(yt) && xt.base.startsWith('Interval')) return addInterval(Number(y), yt, toNumber(x), xt, 1, ret, env.tz)
    // A string operand reads as DateTime64(3) from 24.1 on.
    if (Number.parseInt(env.version, 10) >= 24) {
      const strT = T('DateTime64(3)')
      if (isStringType(xt) && yt.base.startsWith('Interval'))
        return addInterval(parseDateTime(String(x), env.tz) ?? 0, strT, toNumber(y), yt, op === 'plus' ? 1 : -1, ret, env.tz)
      if (op === 'plus' && isStringType(yt) && xt.base.startsWith('Interval'))
        return addInterval(parseDateTime(String(y), env.tz) ?? 0, strT, toNumber(x), xt, 1, ret, env.tz)
    }
    if (isTimeLike(xt) && isInt(yt)) return Number(x) + (op === 'plus' ? 1 : -1) * toNumber(y)
    if (op === 'minus' && isTimeLike(xt) && isTimeLike(yt)) return toNumber(x) - toNumber(y)
  }
  // Exact 64-bit integer arithmetic when doubles would round.
  if (isInt(ret) && isIntegral(x) && isIntegral(y) && (op === 'plus' || op === 'minus' || op === 'multiply')) {
    const approx = op === 'plus' ? toNumber(x) + toNumber(y) : op === 'minus' ? toNumber(x) - toNumber(y) : toNumber(x) * toNumber(y)
    if (typeof x === 'bigint' || typeof y === 'bigint' || !Number.isSafeInteger(approx)) {
      const bx = BigInt(x as number | bigint)
      const by = BigInt(y as number | bigint)
      return wrapBig(op === 'plus' ? bx + by : op === 'minus' ? bx - by : bx * by, ret)
    }
  }
  const p = toNumber(x)
  const q = toNumber(y)
  let r: number
  switch (op) {
    case 'plus':
      r = p + q
      break
    case 'minus':
      r = p - q
      break
    case 'multiply':
      r = p * q
      break
    case 'divide':
      // Decimal division keeps exactly the result scale, truncating the rest.
      if (isDecimal(ret)) {
        const f = 10 ** decimalScale(ret)
        return Math.trunc((p / q) * f) / f
      }
      return p / q
    case 'intDiv':
      if (q === 0) throw new CHError(153, 'Division by zero')
      // Before 24.8 a Decimal intDiv result is a truncated decimal division, or a plain one with a float.
      if (isDecimal(ret)) {
        const f = 10 ** decimalScale(ret)
        return Math.trunc((p / q) * f) / f
      }
      if (Number.parseInt(env.version, 10) < 24 && a.some((t) => isDecimal(t.type))) return p / q
      return Math.trunc(p / q)
    case 'modulo':
      if (q === 0 && !isFloat(ret)) throw new CHError(153, 'Division by zero')
      return p % q
    default:
      r = Number.NaN
  }
  if (isInt(ret)) return wrapInt(r, ret)
  return r
}

/** A tuple function that applies `op` element-wise, broadcasting a scalar second argument. */
function tupleElementwise(op: string, fn: string): ScalarDef {
  return {
    ret: (a, env) => {
      const major = Number.parseInt(env?.version ?? '', 10)
      const tx = bare(a[0]?.type as CHType)
      const ty = bare(a[1]?.type as CHType)
      if (tx.base !== 'Tuple') throw illegal(fn, tx, 1)
      const ex = tupleElements(tx)
      const ey = ty.base === 'Tuple' ? tupleElements(ty) : null
      if (ey && ey.length !== ex.length) throw illegal(fn, ty, 2)
      return { base: 'Tuple', args: ex.map((e, i) => arithmeticType(op, e.type, ey ? (ey[i] as { type: CHType }).type : ty, major)) }
    },
    run: (v, a, ret, env) => {
      const tx = bare((a[0] as Arg).type)
      const ty = bare((a[1] as Arg).type)
      const xs = v[0] as unknown[]
      const ys = ty.base === 'Tuple' ? (v[1] as unknown[]) : null
      const ex = tupleElements(tx)
      const ey = ys ? tupleElements(ty) : null
      const els = tupleElements(ret)
      return ex.map((e, i) =>
        arithOne(op, xs[i], bare(e.type), ys ? ys[i] : v[1], bare(ey ? (ey[i] as { type: CHType }).type : ty), (els[i] as { type: CHType }).type, env, a)
      )
    },
  }
}

/** dotProduct/scalarProduct: the sum of the element-wise products of two tuples. */
function dotProductDef(name: string): ScalarDef {
  return {
    ret: (a, env) => {
      const major = Number.parseInt(env?.version ?? '', 10)
      const tx = bare(a[0]?.type as CHType)
      const ty = bare(a[1]?.type as CHType)
      if (tx.base !== 'Tuple') throw illegal(name, tx, 1)
      if (ty.base !== 'Tuple') throw illegal(name, ty, 2)
      const ex = tupleElements(tx)
      const ey = tupleElements(ty)
      if (ex.length !== ey.length) throw illegal(name, ty, 2)
      return ex
        .slice(1)
        .reduce(
          (acc, e, i) => arithmeticType('plus', acc, arithmeticType('multiply', e.type, (ey[i + 1] as { type: CHType }).type, major), major),
          arithmeticType('multiply', (ex[0] as { type: CHType }).type, (ey[0] as { type: CHType }).type, major)
        )
    },
    run: (v) => {
      const xs = v[0] as unknown[]
      const ys = v[1] as unknown[]
      if (xs.some((e) => e === null) || ys.some((e) => e === null)) return null
      return xs.reduce((s: number, e, i) => s + toNumber(e) * toNumber(ys[i]), 0)
    },
  }
}

/** addInterval/subtractInterval: a time plus an interval, or a tuple with the interval added to matching elements. */
function intervalTupleDef(name: string, sign: number): ScalarDef {
  return {
    args: [2, 2],
    ret: (a) => {
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      if (!yt.base.startsWith('Interval')) throw new CHError(43, `Illegal types of arguments of function ${name}`)
      if (xt.base === 'Tuple') return { base: 'Tuple', args: tupleElements(xt).map((e) => (bare(e.type).base === yt.base ? yt : e.type)) }
      if (!isTimeLike(xt)) throw new CHError(43, `Illegal types of arguments of function ${name}`)
      return xt
    },
    run: (v, a, r, env) => {
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      if (xt.base === 'Tuple') {
        const els = tupleElements(xt)
        const out = tupleElements(r)
        return (v[0] as unknown[]).map((x, i) => {
          const et = bare((els[i] as { type: CHType }).type)
          if (et.base !== yt.base) return x
          return arithOne(sign > 0 ? 'plus' : 'minus', x, et, v[1], yt, (out[i] as { type: CHType }).type, env, a)
        })
      }
      return addInterval(Number(toNumber(v[0])), xt, toNumber(v[1]), yt, sign, r, env.tz)
    },
  }
}

/** addTupleOfIntervals/subtractTupleOfIntervals: fold every interval of a tuple into a time value. */
function tupleOfIntervalsDef(name: string, sign: number): ScalarDef {
  return {
    args: [2, 2],
    ret: (a) => {
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      if (!isTimeLike(xt) || yt.base !== 'Tuple') throw new CHError(43, `Illegal types of arguments of function ${name}`)
      let cur = xt
      for (const e of tupleElements(yt)) {
        const et = bare(e.type)
        if (!et.base.startsWith('Interval')) throw new CHError(43, `Illegal types of arguments of function ${name}`)
        cur = arithmeticType(sign > 0 ? 'plus' : 'minus', cur, et)
      }
      return cur
    },
    run: (v, a, _r, env) => {
      let cur = v[0]
      let curT = bare((a[0] as Arg).type)
      const ys = v[1] as unknown[]
      tupleElements(bare((a[1] as Arg).type)).forEach((e, i) => {
        const et = bare(e.type)
        const nt = arithmeticType(sign > 0 ? 'plus' : 'minus', curT, et)
        cur = addInterval(Number(cur), curT, toNumber(ys[i]), et, sign, nt, env.tz)
        curT = nt
      })
      return cur
    },
  }
}

function arith(op: string): ScalarDef {
  return {
    ret: (a, env) => arithmeticType(op, a[0]?.type as CHType, a[1]?.type as CHType, Number.parseInt(env?.version ?? '', 10)),
    run: (v, a, ret, env) => {
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      const isTup = (t: CHType) => t.base === 'Tuple'
      if (xt.base.startsWith('Interval') && yt.base.startsWith('Interval') && xt.base !== yt.base && ret.base === 'Tuple')
        return op === 'minus' ? [v[0], -toNumber(v[1])] : [v[0], v[1]]
      if (isTup(xt) || isTup(yt)) {
        const xs = isTup(xt) ? (v[0] as unknown[]) : null
        const ys = isTup(yt) ? (v[1] as unknown[]) : null
        const ex = xs ? tupleElements(xt) : null
        const ey = ys ? tupleElements(yt) : null
        // A tuple with an interval merges into its last matching element, or appends one.
        if (ex && !ey && yt.base.startsWith('Interval') && (op === 'plus' || op === 'minus')) {
          const vals = [...xs!]
          const last = ex[ex.length - 1]
          const els = ret.base === 'Tuple' ? tupleElements(ret) : ex
          if (!last || bare(last.type).base !== yt.base) {
            if (vals.length < els.length) vals.push(op === 'minus' ? -toNumber(v[1]) : v[1])
          } else vals[vals.length - 1] = arithOne(op, vals[vals.length - 1], bare(last.type), v[1], yt, (els[vals.length - 1] as { type: CHType }).type, env, a)
          return vals
        }
        // A date folds a tuple of intervals into itself.
        if (ex && !ey && isTimeLike(yt) && (op === 'plus' || op === 'minus')) {
          let cur = v[1]
          let curT = yt
          for (let i = 0; i < ex.length; i++) {
            const et = bare((ex[i] as { type: CHType }).type)
            const nt = arithmeticType(op, curT, et)
            cur = addInterval(Number(cur), curT, toNumber(xs![i]), et, op === 'plus' ? 1 : -1, nt, env.tz)
            curT = nt
          }
          return cur
        }
        if (ey && !ex && isTimeLike(xt) && (op === 'plus' || op === 'minus')) {
          let cur = v[0]
          let curT = xt
          for (let i = 0; i < ey.length; i++) {
            const et = bare((ey[i] as { type: CHType }).type)
            const nt = arithmeticType(op, curT, et)
            cur = addInterval(Number(cur), curT, toNumber(ys![i]), et, op === 'plus' ? 1 : -1, nt, env.tz)
            curT = nt
          }
          return cur
        }
        if (op === 'multiply' && ex && ey && ret.base !== 'Tuple') {
          // Dot product; a NULL element makes it NULL.
          if (xs!.some((e) => e === null) || ys!.some((e) => e === null)) return null
          return xs!.reduce((s: number, e, i) => s + toNumber(e) * toNumber(ys![i]), 0)
        }
        const n = (ex ?? ey)!.length
        const els = ret.base === 'Tuple' ? tupleElements(ret) : null
        return Array.from({ length: n }, (_, i) => {
          const xi = xs ? xs[i] : v[0]
          const yi = ys ? ys[i] : v[1]
          const xti = ex ? (ex[i] as { type: CHType }).type : xt
          const yti = ey ? (ey[i] as { type: CHType }).type : yt
          const r = els ? (els[i] as { type: CHType }).type : ret
          return arithOne(op, xi, bare(xti), yi, bare(yti), r, env, a)
        })
      }
      return arithOne(op, v[0], xt, v[1], yt, ret, env, a)
    },
  }
}

/** A BigInt result back to a number when it fits exactly. */
const narrow = (n: bigint): number | bigint => (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n)

/** Wrap an exact integer to the width of an integer type (overflow like ClickHouse). */
function wrapBig(r: bigint, t: CHType): number | bigint {
  const b = INT_BITS[bare(t).base] ?? 64
  return narrow(isUnsigned(t) ? BigInt.asUintN(b, r) : BigInt.asIntN(b, r))
}

const isIntegral = (v: unknown) => typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))

function wrapInt(r: number, t: CHType): number | bigint {
  const b = INT_BITS[bare(t).base] ?? 64
  if (b >= 64) {
    const x = Math.trunc(r)
    if (Number.isSafeInteger(x) && (x >= 0 || !isUnsigned(t))) return x
    return Number.isFinite(x) ? wrapBig(BigInt(x), t) : 0
  }
  const m = 2 ** b
  let x = ((Math.trunc(r) % m) + m) % m
  if (!isUnsigned(t) && x >= m / 2) x -= m
  return x
}

/** Interval units in nanoseconds (fixed-length ones) and in months (calendar ones). */
const INTERVAL_NS: Record<string, number> = {
  IntervalNanosecond: 1,
  IntervalMicrosecond: 1e3,
  IntervalMillisecond: 1e6,
  IntervalSecond: 1e9,
  IntervalMinute: 6e10,
  IntervalHour: 3.6e12,
  IntervalDay: 8.64e13,
  IntervalWeek: 6.048e14,
}
const INTERVAL_MONTHS: Record<string, number> = { IntervalMonth: 1, IntervalQuarter: 3, IntervalYear: 12 }

function comparable(a: unknown, at: CHType, b: unknown, bt: CHType, tz: string, version = ''): [unknown, unknown] {
  // Two intervals: 23.x compares the raw counts, 24.x rejects differing units, 25.x on compares
  // in a shared unit (nanoseconds for fixed-length ones, months for calendar ones).
  const ia = bare(at).base
  const ib = bare(bt).base
  if (ia.startsWith('Interval') && ib.startsWith('Interval')) {
    const major = Number.parseInt(version, 10) || 99
    if (major < 24) return [toNumber(a), toNumber(b)]
    if (major < 25) {
      if (ia !== ib) throw new CHError(386, `There is no supertype for types ${typeToString(at)}, ${typeToString(bt)}`)
      return [toNumber(a), toNumber(b)]
    }
    const fa = INTERVAL_NS[ia]
    const fb = INTERVAL_NS[ib]
    if ((fa === undefined) !== (fb === undefined)) throw new CHError(386, `There is no supertype for types ${typeToString(at)}, ${typeToString(bt)}`)
    const ma = fa === undefined ? INTERVAL_MONTHS[ia] : undefined
    const mb = fa === undefined ? INTERVAL_MONTHS[ib] : undefined
    return [toNumber(a) * (fa ?? (ma as number)), toNumber(b) * (fb ?? (mb as number))]
  }
  // Strings compared to dates are parsed as dates.
  if (isTimeLike(at) && typeof b === 'string') return [toEpochSeconds(a, at, tz), toEpochSeconds(b, isDate(at) ? T('DateTime') : at, tz)]
  if (isTimeLike(bt) && typeof a === 'string') return [toEpochSeconds(a, isDate(bt) ? T('DateTime') : bt, tz), toEpochSeconds(b, bt, tz)]
  if (isTimeLike(at) && isTimeLike(bt) && isDate(at) !== isDate(bt)) return [toEpochSeconds(a, at, tz), toEpochSeconds(b, bt, tz)]
  if (typeof a === 'boolean') a = a ? 1 : 0
  if (typeof b === 'boolean') b = b ? 1 : 0
  if (typeof a === 'string' && typeof b === 'number') return [Number(a), b]
  if (typeof a === 'number' && typeof b === 'string') return [a, Number(b)]
  return [a, b]
}

/** Comparison of a tuple pair: lexicographic, and NULL when an element pair compared is NULL. */
function tupleCompare(x: unknown, xt: CHType, y: unknown, yt: CHType, tz: string, version = ''): number | null {
  const xtb = bare(xt)
  const ytb = bare(yt)
  if (xtb.base === 'Tuple' && ytb.base === 'Tuple') {
    const ex = tupleElements(xtb)
    const ey = tupleElements(ytb)
    const ax = x as unknown[]
    const ay = y as unknown[]
    for (let i = 0; i < Math.min(ex.length, ey.length); i++) {
      const r = tupleCompare(ax[i], (ex[i] as { type: CHType }).type, ay[i], (ey[i] as { type: CHType }).type, tz, version)
      if (r === null || r !== 0) return r
    }
    return 0
  }
  if (x === null || y === null) return null
  const [cx, cy] = comparable(x, xt, y, yt, tz, version)
  return compareValues(cx, cy)
}

/** A comparison of these types is NULL-able: a Nullable argument, or a Tuple holding one. */
function cmpNullable(t: CHType): boolean {
  const b = bare(t)
  return hasNullable(t) || (b.base === 'Tuple' && tupleElements(b).some((e) => cmpNullable(e.type)))
}

/** `(1, 3)` or `(1, 'a')` as a tuple value; null when the text is not one. */
function parseTupleText(s: string): unknown[] | null {
  const t = s.trim()
  if (!/^\(.*\)$/s.test(t)) return null
  const body = t.slice(1, -1).trim()
  if (!body) return []
  const out: unknown[] = []
  let cur = ''
  let depth = 0
  let quote: string | null = null
  for (const c of `${body},`) {
    if (quote) {
      cur += c
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      cur += c
      continue
    }
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    if (c === ',' && depth === 0) {
      const e = cur.trim()
      if (/^'.*'$/s.test(e) || /^".*"$/s.test(e)) out.push(e.slice(1, -1))
      else if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(e)) out.push(Number(e))
      else if (/^NULL$/i.test(e)) out.push(null)
      else {
        const nested = parseTupleText(e)
        if (!nested) return null
        out.push(nested)
      }
      cur = ''
    } else cur += c
  }
  return out
}

function cmp(pred: (c: number) => boolean): ScalarDef {
  return {
    ret: (a) => {
      const ta = bare((a[0] as Arg).type)
      const tb = bare((a[1] as Arg).type)
      const strIdx = isStringType(ta) ? 0 : isStringType(tb) ? 1 : -1
      if (isTuple(ta) !== isTuple(tb) && strIdx >= 0) {
        const s = a[strIdx] as Arg
        // A non-constant string has no common type with a tuple; a constant one must parse.
        if (!s.konst) throw new CHError(386, `There is no supertype for types ${typeToString(a[0]!.type)}, ${typeToString(a[1]!.type)}`)
        if (!parseTupleText(String(s.value))) throw new CHError(27, `Cannot parse tuple from string ${String(s.value)}`)
      }
      return a.some((x) => cmpNullable(x.type)) ? makeNullable(U8) : U8
    },
    run: (v, a, _r, env) => {
      const ta = (a[0] as Arg).type
      const tb = (a[1] as Arg).type
      let x = v[0]
      let y = v[1]
      if (isTuple(ta) && isStringType(tb)) y = parseTupleText(String(y)) ?? y
      else if (isStringType(ta) && isTuple(tb)) x = parseTupleText(String(x)) ?? x
      if (isTuple(ta) || isTuple(tb)) {
        const c = tupleCompare(x, ta, y, tb, env.tz, env.version)
        return c === null ? null : pred(c) ? 1 : 0
      }
      const [cx, cy] = comparable(x, ta, y, tb, env.tz, env.version)
      if (typeof cx === 'number' && typeof cy === 'number' && (Number.isNaN(cx) || Number.isNaN(cy))) return pred(Number.NaN) ? 1 : 0
      return pred(compareValues(cx, cy)) ? 1 : 0
    },
  }
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))

/** Non-empty regular expression matches in a string. */
function countMatches(flags: string): ScalarDef {
  return {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function countMatches doesn't match: passed ${a.length}, should be 2`)
      return U64
    },
    run: (v: unknown[]) => {
      const re = likeCache.get(`re${flags}:${str(v[1])}`) ?? new RegExp(str(v[1]), `g${flags}`)
      likeCache.set(`re${flags}:${str(v[1])}`, re)
      return [...str(v[0]).matchAll(re)].filter((m) => m[0]).length
    },
  }
}

const likeCache = new Map<string, RegExp>()
function likeToRegex(pattern: string, flags = ''): RegExp {
  const key = `${flags}:${pattern}`
  let hit = likeCache.get(key)
  if (!hit) {
    hit = compileLike(pattern, flags)
    if (likeCache.size >= 500) likeCache.clear()
    likeCache.set(key, hit)
  }
  return hit
}

function compileLike(pattern: string, flags: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string
    if (c === '\\' && i + 1 < pattern.length) {
      re += (pattern[++i] as string).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    } else if (c === '%') re += '[\\s\\S]*'
    else if (c === '_') re += '[\\s\\S]'
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, flags)
}

const reCache = new Map<string, RegExp>()
/** RE2 pattern → JS RegExp (handles the inline flags RE2 allows). */
export function re2(pattern: string, global = false): RegExp {
  const key = `${global}:${pattern}`
  let r = reCache.get(key)
  if (!r) {
    let flags = global ? 'gu' : 'u'
    let p = pattern
    const m = /^\(\?([imsU]+)\)/.exec(p)
    if (m) {
      p = p.slice(m[0].length)
      if ((m[1] as string).includes('i')) flags += 'i'
      if ((m[1] as string).includes('s')) flags += 's'
      if ((m[1] as string).includes('m')) flags += 'm'
    }
    p = p
      .replace(/\\x([0-9a-fA-F]{2})/g, '\\x$1')
      .replace(/\\z/g, '$')
      .replace(/\\A/g, '^')
      .replace(/\(\?P</g, '(?<')
    try {
      r = new RegExp(p, flags)
    } catch {
      try {
        r = new RegExp(p, flags.replace('u', ''))
      } catch (e) {
        throw new CHError(427, `OptimizedRegularExpression: cannot compile re2: ${pattern}, error: ${(e as Error).message}`)
      }
    }
    reCache.set(key, r)
  }
  r.lastIndex = 0
  return r
}

/** RE2 replacement string (\\0..\\9) → JS function. */
function re2Replace(re: RegExp, s: string, repl: string, all: boolean): string {
  const fn = (...m: unknown[]) => repl.replace(/\\(\d)/g, (_x, d: string) => str(m[Number(d)]))
  if (all) return s.replace(re, fn as never)
  const one = new RegExp(re.source, re.flags.replace('g', ''))
  return s.replace(one, fn as never)
}

const SIZE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB']
export function formatReadableSize(x: number): string {
  if (!Number.isFinite(x)) return floatText(x)
  let i = 0
  let v = x
  while (Math.abs(v) >= 1024 && i < SIZE_UNITS.length - 1) {
    v /= 1024
    i++
  }
  return `${roundHalf(v, 2)} ${SIZE_UNITS[i]}`
}

function roundHalf(v: number, digits: number): string {
  // ClickHouse prints with fixed precision then drops trailing zeros.
  const s = v.toFixed(digits)
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s
}

const QTY_UNITS = ['', ' thousand', ' million', ' billion', ' trillion', ' quadrillion']
export function formatReadableQuantity(x: number): string {
  if (!Number.isFinite(x)) return floatText(x)
  let i = 0
  let v = x
  while (Math.abs(v) >= 1000 && i < QTY_UNITS.length - 1) {
    v /= 1000
    i++
  }
  return `${roundHalf(v, 2)}${QTY_UNITS[i]}`
}

const DELTA_UNITS: [string, number][] = [
  ['years', 365 * DAY],
  ['months', 30.5 * DAY],
  ['days', DAY],
  ['hours', 3600],
  ['minutes', 60],
  ['seconds', 1],
  ['milliseconds', 1e-3],
  ['microseconds', 1e-6],
  ['nanoseconds', 1e-9],
]
export function formatReadableTimeDelta(x: number, maxUnit = 'years', minUnit = 'seconds'): string {
  if (!Number.isFinite(x)) return floatText(x)
  const neg = x < 0
  let rest = Math.abs(x)
  const start = DELTA_UNITS.findIndex(([u]) => u === maxUnit)
  const end = DELTA_UNITS.findIndex(([u]) => u === minUnit)
  const parts: string[] = []
  for (let i = Math.max(start, 0); i <= (end < 0 ? 5 : end); i++) {
    const [unit, size] = DELTA_UNITS[i] as [string, number]
    const last = i === (end < 0 ? 5 : end)
    const n = last ? Math.floor(rest / size + 1e-9) : Math.floor(rest / size + 1e-9)
    rest -= n * size
    if (n === 0) continue
    const name = n === 1 ? unit.slice(0, -1) : unit
    parts.push(`${n} ${name}`)
  }
  if (!parts.length) return `0 ${minUnit}`
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : (parts[0] as string)
  return neg ? `-${text}` : text
}

function startOf(seconds: number): ScalarDef {
  return {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (!isTimeLike(t)) throw illegal('toStartOf', t)
      const given = argText(a[1])
      if (given === '') throw new CHError(43, 'An empty time zone is not allowed')
      const tz = given ?? typeTimezone(t)
      return T(tz ? `DateTime('${tz}')` : 'DateTime')
    },
    run: (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const tz = argText(a[1]) ?? typeTimezone(t) ?? env.tz
      const secs = Math.floor(toEpochSeconds(v[0], t, tz))
      const off = tzOffset(secs, tz)
      // DateTime is unsigned: a result before the epoch saturates at 0.
      return Math.max(0, Math.floor((secs + off) / seconds) * seconds - off)
    },
  }
}

function toInt(name: string, mode: 'throw' | 'zero' | 'null'): ScalarDef {
  const t = T(name)
  return {
    ret: () => (mode === 'null' ? makeNullable(t) : t),
    run: (v, a) => {
      const x = v[0]
      const at = bare((a[0] as Arg).type)
      let n: number
      if (isDecimal(at)) {
        // A Decimal converts by its integer part, which must fit the target.
        const scale = decimalScale(at)
        const value = toNumber(x)
        const ip = scaleRound(value, scale) / 10n ** BigInt(scale)
        const bits = INT_BITS[t.base] as number
        const lo = isUnsigned(t) ? 0n : -(2n ** BigInt(bits - 1))
        const hi = isUnsigned(t) ? 2n ** BigInt(bits) - 1n : 2n ** BigInt(bits - 1) - 1n
        if (ip < lo || ip > hi) {
          if (mode === 'zero') return 0
          if (mode === 'null') return null
          throw new CHError(407, 'Decimal value is out of range')
        }
        return narrow(ip)
      }
      if (typeof x === 'bigint') return wrapBig(x, t)
      if (typeof x === 'string' && at.base.startsWith('Enum')) n = enumValues(at).get(x) ?? 0
      else if (typeof x === 'string') {
        const s = x.trim()
        if (/^[+-]?\d+$/.test(s) && !Number.isSafeInteger(Number(s))) return wrapBig(BigInt(s), t)
        n = /^[+-]?\d+$/.test(s) ? Number(s) : Number.NaN
        if (Number.isNaN(n)) {
          if (mode === 'zero') return 0
          if (mode === 'null') return null
          throw new CHError(6, `Cannot parse string '${x}' as ${name}`)
        }
      } else if (isDate(at)) n = Number(x)
      else n = toNumber(x)
      if (!Number.isFinite(n)) {
        if (mode === 'null') return null
        if (mode === 'zero') return 0
        throw new CHError(70, `Value ${n} cannot be converted to ${name}`)
      }
      return wrapInt(Math.trunc(n), t)
    },
  }
}

const toDT64 = () => FUNCTIONS.toDateTime64 as ScalarDef

function cumSum(nonNeg: boolean): ScalarDef {
  return {
    ret: (a, env) => {
      const e = inner(bare((a[0] as Arg).type))
      // 23.3's array functions take 64-bit elements only.
      if ((INT_BITS[bare(e).base] ?? 0) > 64 && env && Number.parseInt(env.version, 10) < 24)
        throw new CHError(43, `Illegal type ${typeToString(e)} of argument #1 of function ${nonNeg ? 'arrayCumSumNonNegative' : 'arrayCumSum'}`)
      return { base: 'Array', args: [sumType(e)] }
    },
    run: (v) => {
      let s = 0
      return (v[0] as unknown[]).map((x) => {
        s += toNumber(x)
        if (nonNeg && s < 0) s = 0
        return s
      })
    },
  }
}

function lcString(fn: (v: unknown[], a: Arg[], env: Env) => unknown): ScalarDef {
  return { ret: fixed(S), run: (v, a, _r, env) => fn(v, a, env), lc: true }
}

/**
 * runningDifference(x) and runningDifferenceStartingWithFirstValue(x): the
 * difference from the previous row, 0 on the first one (the server returns 0
 * for both, whatever the docs say). The result widens to the next signed size:
 * Int16 for 8-bit values, Int32 for 16-bit and Date, Int64 for 32/64-bit and
 * DateTime, Float64 for floats. A Nullable argument gives NULL on the first row.
 */
function runningDifference(): ScalarDef {
  // One state per call site; a stateless call sees a single row.
  const step = () => {
    let prev: unknown
    let first = true
    return (v: unknown[], a: Arg[]): unknown => {
      const nullable = hasNullable((a[0] as Arg).type)
      const x = v[0]
      if (x === null) {
        first = true
        prev = undefined
        return nullable ? null : 0
      }
      let out: unknown
      if (first) {
        first = false
        out = nullable ? null : 0
      } else out = toNumber(x) - toNumber(prev)
      prev = x
      return out
    }
  }
  return {
    args: [1, 1],
    nulls: 'skip',
    ret: (a) => {
      const t = (a[0] as Arg).type
      const b = bare(t)
      const bits = INT_BITS[b.base] ?? 0
      const r = isFloat(b)
        ? T('Float64')
        : isDate(b)
          ? T('Int32')
          : isDateTime(b) || isDateTime64(b)
            ? T('Int64')
            : b.base === 'Bool' || bits <= 8
              ? T('Int16')
              : bits <= 16
                ? T('Int32')
                : T('Int64')
      return hasNullable(t) ? makeNullable(r) : r
    },
    stateful: step,
    run: (v, a) => step()(v, a),
  }
}

function jsonPath(json: unknown, keys: unknown[]): unknown {
  let cur: unknown
  try {
    cur = JSON.parse(str(json))
  } catch {
    return undefined
  }
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object') return undefined
    if (typeof k === 'number') cur = Array.isArray(cur) ? cur[k > 0 ? k - 1 : cur.length + k] : Object.values(cur)[k - 1]
    else cur = (cur as Record<string, unknown>)[String(k)]
  }
  return cur
}

function formatPattern(pattern: string, args: string[]): string {
  let auto = 0
  return pattern.replace(/\{(\d*)\}|\{\{|\}\}/g, (m, d: string | undefined) => {
    if (m === '{{') return '{'
    if (m === '}}') return '}'
    return args[d ? Number(d) : auto++] ?? ''
  })
}

function _sqlLiteralText(v: unknown, t: CHType, tz: string): string {
  return valueText(v, t, tz, false)
}

const hexBytes = (b: ArrayLike<number>) =>
  Array.from(b, (n) => n.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()

/** hex() prints integers as their value and floats/decimals as their little-endian memory bytes. */
function hexText(x: unknown, t: CHType): string {
  const b = bare(t)
  const s = b.base
  if (s === 'String' || s === 'FixedString' || s === 'AggregateFunction') return hexBytes(stringBytes(String(x)))
  if (s === 'UUID') return String(x).replace(/-/g, '').toUpperCase()
  if (s === 'IPv4') return hexBytes(String(x).split('.').map(Number))
  if (s === 'Float32' || s === 'Float64') {
    const o = new Uint8Array(s === 'Float32' ? 4 : 8)
    const dv = new DataView(o.buffer)
    if (s === 'Float32') dv.setFloat32(0, Number(x), true)
    else dv.setFloat64(0, Number(x), true)
    return hexBytes(o)
  }
  const precision = s.startsWith('Decimal') ? (s === 'Decimal' ? Number((b.args[0] as { lit: string }).lit) : Number(s.slice(7))) : 0
  const w =
    s === 'Bool'
      ? 1
      : s === 'Date' || s === 'Enum8'
        ? 2
        : s === 'Date32' || s === 'DateTime' || s === 'Enum16'
          ? 4
          : s === 'DateTime64' || s === 'Float64'
            ? 8
            : precision
              ? precision <= 9
                ? 4
                : precision <= 18
                  ? 8
                  : precision <= 38
                    ? 16
                    : 32
              : (INT_BITS[s] ?? 64) / 8
  let n: bigint
  if (precision) n = BigInt(Math.round(Number(x) * 10 ** decimalScale(b)))
  else if (s === 'DateTime64') n = BigInt(Math.round(Number(x) * 10 ** dt64Precision(b)))
  else if (s.startsWith('Enum')) n = BigInt(enumValues(b).get(String(x)) ?? 0)
  else n = BigInt(typeof x === 'boolean' ? +x : (x as number | bigint))
  const v = BigInt.asUintN(w * 8, n)
  if (precision || s === 'DateTime64') {
    const o = new Uint8Array(w)
    for (let i = 0, r = v; i < w; i++, r >>= 8n) o[i] = Number(r & 255n)
    return hexBytes(o)
  }
  // Integers print their minimal big-endian bytes (no leading zeros, at least one byte).
  const bytes: number[] = []
  for (let r = v; r > 0n; r >>= 8n) bytes.unshift(Number(r & 255n))
  return hexBytes(bytes.length ? bytes : [0])
}

const argText = (a: Arg | undefined): string | undefined => (a && typeof a.value === 'string' ? a.value : undefined)
/** Time zone of a date-part value: the explicit argument, the type's zone, then the session's. */
const partTz = (a: Arg[], env: Env): string => argText(a[1]) ?? typeTimezone((a[0] as Arg).type) ?? env.tz

/** Modulo whose result has the sign of the divisor. */
function positiveModulo(name: string): ScalarDef {
  const modRet = (t1: CHType, t2: CHType): CHType => {
    const [x, y] = [bare(t1), bare(t2)]
    if (x.base === 'Array') return { base: 'Array', args: [modRet(inner(x), y)] }
    if (isFloat(x) || isFloat(y) || isDecimal(x) || isDecimal(y)) return F64
    if (isDate(x) || isDateTime(x) || isDate(y) || isDateTime(y)) return U8
    return intType(false, Math.max(INT_BITS[x.base] ?? 8, INT_BITS[y.base] ?? 8))
  }
  const mod = (x: number, y: number) => ((x % y) + y) % y
  return {
    args: [2, 2],
    ret: (a) => {
      if (a.length < 2) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      return modRet((a[0] as Arg).type, (a[1] as Arg).type)
    },
    run: (v) => {
      const y = toNumber(v[1])
      return Array.isArray(v[0]) ? (v[0] as unknown[]).map((x) => mod(toNumber(x), y)) : mod(toNumber(v[0]), y)
    },
  }
}

/** Common type of least/greatest: Nothing arguments do not drag it down, but a NULL makes it Nullable. */
const leastGreatestType = (a: Arg[]): CHType => {
  const types = a.map((x) => x.type)
  const real = types.filter((t) => bare(t).base !== 'Nothing' && !(isArray(t) && inner(t).base === 'Nothing'))
  const st = supertype(real.length ? real : types) ?? (a[0] as Arg).type
  return types.some((t) => hasNullable(t) || bare(t).base === 'Nothing') && !hasNullable(st) ? makeNullable(st) : st
}

/** 10^d, rejecting precisions whose scale does not fit a Float64 (the server raises code 69). */
const pow10 = (d: number): number => {
  if (d > 308 || d < -308) throw new CHError(69, `Precision ${d} is out of bounds`)
  return 10 ** d
}

const intValue = (x: unknown): bigint => (typeof x === 'bigint' ? x : BigInt(Math.trunc(Number(x))))

/** Round a whole number at a step `p` (a power of ten), keeping the sign rules of each mode. */
const roundWhole = (q: bigint, p: number, mode: 'round' | 'floor' | 'ceil'): bigint => {
  const step = BigInt(p)
  const neg = q < 0n
  const a = neg ? -q : q
  const down = (a / step) * step
  const up = ((a + step - 1n) / step) * step
  const r = mode === 'round' ? ((a + step / 2n) / step) * step : mode === 'floor' ? (neg ? up : down) : neg ? down : up
  return neg ? -r : r
}

/** floor/ceil of a float at `d` digits. Float32 does the scaling in float32, so 0.7f * 10 is exactly 7. */
const directed = (x: number, d: number, t: CHType, op: (n: number) => number): number => {
  if (t.base === 'Float32') {
    const f = Math.fround(pow10(d))
    return Math.fround(op(Math.fround(x * f)) / f)
  }
  const f = pow10(d)
  return op(x * f) / f
}

export const FUNCTIONS: Record<string, ScalarDef> = {
  // Families in their own modules; definitions below take precedence.
  ...CONSTANTS_FUNCTIONS,
  ...CONVERT_FUNCTIONS,
  ...HASH_FUNCTIONS,
  ...DATES_FUNCTIONS,
  ...TEXT_FUNCTIONS,
  ...SHINGLE_FUNCTIONS,
  ...SIMILARITY_FUNCTIONS,
  ...MATH_FUNCTIONS,
  ...MISC_FUNCTIONS,
  plus: arith('plus'),
  minus: arith('minus'),
  multiply: arith('multiply'),
  divide: arith('divide'),
  intDiv: arith('intDiv'),
  modulo: arith('modulo'),
  negate: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (t.base === 'Tuple')
        return {
          base: 'Tuple',
          args: tupleElements(t).map((e) => {
            const b = bare(e.type)
            if (!(isNumber(b) || b.base.startsWith('Interval') || b.base === 'Nothing')) throw illegal('negate', e.type, 1)
            return negateType(e.type)
          }),
        }
      return negateType(t)
    },
    run: (v, a) => {
      if (bare((a[0] as Arg).type).base === 'Tuple') return (v[0] as unknown[]).map((x) => (x === null ? null : -toNumber(x)))
      // A wide value is negated as the integer it is, not as its rounded double.
      if (typeof v[0] === 'bigint') {
        const t = bare((a[0] as Arg).type)
        return narrow(-BigInt.asIntN(isUnsigned(t) ? bits(t) : 64, v[0]))
      }
      return -toNumber(v[0])
    },
  },
  abs: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      return t.base === 'Bool' ? U8 : isInt(t) ? intType(false, bits(t)) : t
    },
    run: (v) => (typeof v[0] === 'bigint' ? (v[0] < 0n ? -v[0] : v[0]) : Math.abs(toNumber(v[0]))),
  },
  equals: cmp((c) => c === 0),
  notEquals: cmp((c) => c !== 0 || Number.isNaN(c)),
  less: cmp((c) => c < 0),
  greater: cmp((c) => c > 0),
  lessOrEquals: cmp((c) => c <= 0),
  greaterOrEquals: cmp((c) => c >= 0),
  not: {
    ret: (a, env) => {
      // A call with no argument is an arity error until 26.10, an illegal type there.
      if (!a.length) throw new CHError(Number.parseInt(env?.version ?? '', 10) >= 26 ? 43 : 42, "Number of arguments for function not doesn't match: passed 0")
      return bare(a[0]?.type ?? U8).base === 'Bool' ? T('Bool') : U8
    },
    run: (v, a) => {
      const b = truthy(v[0])
      return bare(a[0]?.type ?? U8).base === 'Bool' ? !b : b ? 0 : 1
    },
  },
  queryID: { ret: fixed(S), run: (_v, _a, _r, env) => env.queryId },
  revision: { ret: fixed(T('UInt32')), run: (_v, _a, _r, env) => env.revision },
  displayName: { ret: fixed(S), run: (_v, _a, _r, env) => env.hostName },
  initialQueryID: { ret: fixed(S), run: (_v, _a, _r, env) => env.queryId },
  like: { ret: fixed(U8), run: (v) => (likeToRegex(str(v[1]), 's').test(str(v[0])) ? 1 : 0) },
  notLike: { ret: fixed(U8), run: (v) => (likeToRegex(str(v[1]), 's').test(str(v[0])) ? 0 : 1) },
  ilike: { ret: fixed(U8), run: (v) => (likeToRegex(str(v[1]), 'is').test(str(v[0])) ? 1 : 0) },
  notILike: { ret: fixed(U8), run: (v) => (likeToRegex(str(v[1]), 'is').test(str(v[0])) ? 0 : 1) },
  match: { ret: fixed(U8), run: (v) => (re2(str(v[1])).test(str(v[0])) ? 1 : 0) },
  isNull: { ret: fixed(U8), run: (v) => (v[0] === null ? 1 : 0), nulls: 'skip' },
  isNotNull: { ret: fixed(U8), run: (v) => (v[0] === null ? 0 : 1), nulls: 'skip' },
  isFinite: { ret: fixed(U8), run: (v) => (Number.isFinite(toNumber(v[0])) ? 1 : 0) },
  isNaN: { ret: fixed(U8), run: (v) => (Number.isNaN(toNumber(v[0])) ? 1 : 0) },
  ifNotFinite: {
    ret: (a) => supertype([(a[0] as Arg).type, (a[1] as Arg).type]) ?? F64,
    run: (v) => (Number.isFinite(toNumber(v[0])) ? v[0] : v[1]),
  },
  nullIf: {
    ret: (a) => makeNullable((a[0] as Arg).type),
    run: (v, a, _r, env) => {
      if (v[0] === null) return null
      const [x, y] = comparable(v[0], (a[0] as Arg).type, v[1], (a[1] as Arg).type, env.tz, env.version)
      return v[1] !== null && compareValues(x, y) === 0 ? null : v[0]
    },
    nulls: 'skip',
  },
  ifNull: {
    ret: (a) => {
      const x = (a[0] as Arg).type
      const y = (a[1] as Arg).type
      if (bare(x).base === 'Nothing') return y
      return supertype([stripNullable(x), y]) ?? stripNullable(x)
    },
    run: (v) => (v[0] === null ? v[1] : v[0]),
    nulls: 'skip',
  },
  coalesce: {
    ret: (a) => {
      const types = a.map((x) => x.type).filter((t) => bare(t).base !== 'Nothing')
      if (!types.length) return makeNullable(T('Nothing'))
      const allNullable = types.every((t) => bare(t) !== t && (t.base === 'Nullable' || (t.base === 'LowCardinality' && inner(t).base === 'Nullable')))
      const st = supertype(types.map(stripNullable)) ?? stripNullable(types[0] as CHType)
      return allNullable ? makeNullable(st) : st
    },
    run: (v) => v.find((x) => x !== null) ?? null,
    nulls: 'skip',
  },
  assumeNotNull: { ret: (a) => stripNullable((a[0] as Arg).type), run: (v, _a) => v[0] ?? null, nulls: 'skip' },
  toNullable: { ret: (a) => makeNullable((a[0] as Arg).type), run: (v) => v[0], nulls: 'skip' },
  clamp: {
    ret: (a) => {
      if (a.length !== 3) throw new CHError(42, `Number of arguments for function clamp doesn't match: passed ${a.length}, should be 3`)
      const st = supertype(a.map((x) => x.type))
      if (!st) throw new CHError(386, 'There is no supertype for the arguments of clamp')
      return st
    },
    run: (v) => {
      const [x, lo, hi] = v
      if (compareValues(lo, hi) > 0) throw new CHError(36, 'The lowest bound must not be greater than the highest one')
      if (compareValues(x, lo) < 0) return lo
      return compareValues(x, hi) > 0 ? hi : x
    },
  },
  least: {
    ret: (a) => leastGreatestType(a),
    run: (v) => v.reduce((m, x) => (compareValues(x, m) < 0 ? x : m)),
  },
  greatest: {
    ret: (a) => leastGreatestType(a),
    run: (v) => v.reduce((m, x) => (compareValues(x, m) > 0 ? x : m)),
  },
  round: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const x = toNumber(v[0])
      const d = v.length > 1 ? toNumber(v[1]) : 0
      const t = bare((a[0] as Arg).type)
      if (isDecimal(t)) return roundDecimal(x, d, t, 'round')
      if (isInt(t) || t.base === 'Bool') {
        if (d >= 0) return v[0]
        return narrow(roundWhole(intValue(v[0]), pow10(-d), 'round'))
      }
      const f = pow10(d)
      // Banker's rounding for floats, as ClickHouse does.
      const y = x * f
      const r = Math.round(y)
      const out = Math.abs(y % 1) === 0.5 ? (r % 2 === 0 ? r : r - 1) / f : r / f
      return t.base === 'Float32' ? Math.fround(out) : out
    },
  },
  floor: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      const d = toNumber(v[1] ?? 0)
      if (isDecimal(t)) return roundDecimal(toNumber(v[0]), d, t, 'floor')
      if (isInt(t) || t.base === 'Bool') return d >= 0 ? v[0] : narrow(roundWhole(intValue(v[0]), pow10(-d), 'floor'))
      return directed(toNumber(v[0]), d, t, Math.floor)
    },
  },
  ceil: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      const d = toNumber(v[1] ?? 0)
      if (isDecimal(t)) return roundDecimal(toNumber(v[0]), d, t, 'ceil')
      if (isInt(t) || t.base === 'Bool') return d >= 0 ? v[0] : narrow(roundWhole(intValue(v[0]), pow10(-d), 'ceil'))
      return directed(toNumber(v[0]), d, t, Math.ceil)
    },
  },
  log10: { ret: fixed(F64), run: (v) => Math.log10(toNumber(v[0])) },
  log: { ret: fixed(F64), run: (v) => Math.log(toNumber(v[0])) },
  ln: { ret: fixed(F64), run: (v) => Math.log(toNumber(v[0])) },
  sqrt: { ret: fixed(F64), run: (v) => Math.sqrt(toNumber(v[0])) },
  exp: {
    args: [1, 1],
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function exp doesn't match: passed ${a.length}, should be 1`)
      return bare((a[0] as Arg).type).base === 'Float32' ? T('Float32') : F64
    },
    run: (v, _a, ret) => (ret.base === 'Float32' ? Math.fround(Math.exp(toNumber(v[0]))) : Math.exp(toNumber(v[0]))),
  },
  pow: {
    ret: (a, env) => {
      // Before 24.8 pow rejects Decimal arguments.
      const dec = a.findIndex((x) => isDecimal(x.type))
      if (dec >= 0 && Number.parseInt(env?.version ?? '', 10) < 24) throw illegal('pow', (a[dec] as Arg).type, dec + 1)
      return F64
    },
    run: (v) => toNumber(v[0]) ** toNumber(v[1]),
  },
  toString: {
    ret: () => S,
    run: (v: unknown[], a: Arg[], _r: CHType, env: Env) => valueText(v[0], (a[0] as Arg).type, typeTimezone((a[0] as Arg).type) ?? (str(v[1]) || env.tz)),
    lc: true,
  },
  toFloat64: { ret: fixed(F64), run: (v) => (typeof v[0] === 'string' ? Number(v[0]) : toNumber(v[0])) },
  toFloat32: { ret: fixed(T('Float32')), run: (v) => Math.fround(toNumber(v[0])) },
  toFloat64OrZero: {
    ret: fixed(F64),
    run: (v) => {
      const n = Number(v[0])
      return Number.isNaN(n) ? 0 : n
    },
  },
  toFloat64OrNull: {
    ret: fixed(makeNullable(F64)),
    run: (v) => {
      const n = Number(v[0])
      return Number.isNaN(n) || str(v[0]).trim() === '' ? null : n
    },
  },
  toBool: {
    ret: fixed(T('Bool')),
    run: (v) => {
      if (typeof v[0] !== 'string') return truthy(v[0])
      const s = v[0].trim().toLowerCase()
      if (['false', 'no', 'disabled', 'disable', 'off', 'n', 'f', '0'].includes(s)) return false
      return true
    },
  },
  toDate: {
    ret: fixed(T('Date')),
    run: (v, a, _r, env) => {
      const t = bare((a[0] as Arg).type)
      if (isDate(t)) return v[0]
      if (typeof v[0] === 'string') return parseDate(v[0]) ?? cannotParseDate(v[0], 'Date')
      if (isDateTime(t) || isDateTime64(t)) {
        const tz = argText(a[1]) ?? typeTimezone(t) ?? env.tz
        const s = toNumber(v[0])
        return Math.floor((s + tzOffset(s, tz)) / DAY)
      }
      const n = toNumber(v[0])
      // A time zone argument makes an epoch-seconds number a local date.
      const tz = argText(a[1])
      if (tz !== undefined && n >= 65536) return Math.floor((n + tzOffset(n, tz)) / DAY)
      return n < 65536 ? n : Math.floor(n / DAY)
    },
  },
  toDateTime: {
    // toDateTime(x, scale[, tz]) is toDateTime64.
    ret: (a) => (a[1] && !isStringType(a[1].type) ? toDT64().ret(a) : a[1]?.value ? T(`DateTime('${a[1].value}')`) : T('DateTime')),
    run: (v, a, r, env) => {
      if (a[1] && !isStringType(a[1].type)) return toDT64().run(v, a, r, env)
      const t = bare((a[0] as Arg).type)
      const tz = v[1] ? str(v[1]) : env.tz
      if (typeof v[0] === 'string') return parseDateTime(v[0], tz) ?? 0
      if (isDate(t)) return toEpochSeconds(v[0], t, tz)
      return Math.floor(toNumber(v[0]))
    },
  },
  toDateTime64: {
    ret: (a) => T(a[2]?.value ? `DateTime64(${a[1]?.value}, '${a[2].value}')` : `DateTime64(${a[1]?.value ?? 3})`),
    run: (v, a, _r, env) => {
      const precision = Number(v[1] ?? 3)
      if (precision > 9) throw new CHError(69, `DateTime64 precision is too big: ${precision}`)
      if (typeof v[0] !== 'string') return toEpochSeconds(v[0], (a[0] as Arg).type, env.tz)
      const r = parseDateTime64Text(v[0], v[2] ? str(v[2]) : env.tz, Number.parseInt(env.version, 10) >= 26)
      if ('secs' in r) return r.secs
      if (r.code === 6) throw new CHError(6, `Cannot parse string '${v[0]}' as DateTime64`)
      throw new CHError(41, `Cannot parse datetime '${v[0]}'`)
    },
  },
  // The optional second argument overrides the time zone of the value.
  toUnixTimestamp: {
    // 23.3 does not accept a Date, and a Date has no time of day for a time zone to change.
    ret: (a, env) => {
      if (isDate((a[0] as Arg).type) && env && Number.parseInt(env.version, 10) < 24)
        throw new CHError(44, 'Illegal column of argument of function toUnixTimestamp')
      return U32
    },
    // The result is UInt32, so it wraps: negative offsets and values past 2106 come back mod 2^32.
    run: (v, a, _r, env) => {
      const x = v[0]
      const n = toEpochSeconds(x, (a[0] as Arg).type, isDate((a[0] as Arg).type) ? env.tz : partTz(a, env))
      const exact = typeof x === 'bigint' ? x : Number.isFinite(n) ? BigInt(Math.trunc(n)) : 0n
      return Number(BigInt.asUintN(32, exact))
    },
  },
  toHour: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env)).h },
  toMinute: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env)).mi },
  toSecond: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env)).s },
  toDayOfWeek: {
    ret: fixed(U8),
    run: (v, a, _r, env) => {
      const tz = argText(a[1]) ?? (isDate((a[0] as Arg).type) ? 'UTC' : (typeTimezone((a[0] as Arg).type) ?? env.tz))
      return civil(toEpochSeconds(v[0], (a[0] as Arg).type, tz), tz).dow
    },
  },
  toDayOfMonth: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env)).d },
  toMonth: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env)).m },
  toYear: { ret: fixed(T('UInt16')), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env)).y },
  toYYYYMM: {
    ret: fixed(U32),
    run: (v, a, _r, env) => {
      const c = civil(toEpochSeconds(v[0], (a[0] as Arg).type, partTz(a, env)), partTz(a, env))
      return c.y * 100 + c.m
    },
  },
  toStartOfMinute: startOf(60),
  toStartOfFiveMinutes: startOf(300),
  toStartOfFiveMinute: startOf(300),
  toStartOfTenMinutes: startOf(600),
  toStartOfFifteenMinutes: startOf(900),
  toStartOfHour: startOf(3600),
  toStartOfDay: startOf(DAY),
  toStartOfInterval: {
    ret: (a, env) => {
      const t = (a[0] as Arg).type
      const kind = intervalKind(a)
      // Date32 became a toStartOfInterval argument in 25.x.
      if (isDate(t) && bare(t).base === 'Date32' && env && Number.parseInt(env.version, 10) < 25)
        throw new CHError(43, 'Illegal type of argument #1 of function toStartOfInterval')
      // Calendar units always yield a Date, even from a DateTime.
      if (CAL_UNITS.has(kind)) return T('Date')
      if (!isDate(t)) {
        // A sub-second interval truncates a DateTime64 to the interval's own precision.
        const pm: Record<string, number> = { Nanosecond: 9, Microsecond: 6, Millisecond: 3 }
        const p = pm[kind] ?? 0
        if (p && bare(t).base === 'DateTime64') {
          const tz = typeTimezone(t) ?? (a[2]?.value as string)
          return T(`DateTime64(${p}${tz ? `, '${tz}'` : ''})`)
        }
        return bare(t)
      }
      if (kind === 'Day') return T('DateTime')
      throw new CHError(43, 'Illegal type of argument #2 of function toStartOfInterval')
    },
    run: (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const kind = intervalKind(a)
      const count = toNumber(v[1])
      if (isDate(t)) {
        const d = toNumber(v[0])
        if (CAL_UNITS.has(kind)) return startOfIntervalDay(d, kind, count)
        if (kind === 'Day') {
          const day = Math.floor(d / count) * count
          const tz = argText(a[2]) ?? env.tz
          return day * DAY - tzOffset(day * DAY, tz)
        }
        const step = intervalSeconds((a[1] as Arg).type) * count
        return Math.floor(d / (step / DAY)) * (step / DAY)
      }
      const tz = argText(a[2]) ?? typeTimezone(t) ?? env.tz
      const secs = toEpochSeconds(v[0], t, tz)
      if (CAL_UNITS.has(kind)) return startOfIntervalDay(Math.floor((secs + tzOffset(secs, tz)) / DAY), kind, count)
      const step = intervalSeconds((a[1] as Arg).type) * count
      // Sub-second intervals truncate a DateTime64 to the interval's precision.
      if (bare(t).base === 'DateTime64' && step < 1) {
        const k = 10 ** (kind === 'Nanosecond' ? 9 : kind === 'Microsecond' ? 6 : 3)
        return (Math.floor((secs * k) / count) * count) / k
      }
      // Hours align within the local day, not from the epoch: 03:58 with an 11-hour
      // interval is 00:00. The aligned wall time goes back through the timezone,
      // which resolves an hour skipped or repeated by DST the way the server does.
      if (kind === 'Hour') {
        const local = secs + tzOffset(secs, tz)
        const day = Math.floor(local / DAY) * DAY
        const wall = day + Math.floor((local - day) / step) * step
        return wall - tzOffset(wall - tzOffset(wall, tz), tz)
      }
      const off = tzOffset(secs, tz)
      return Math.floor((secs + off) / step) * step - off
    },
  },
  toMonday: {
    ret: (a) => {
      if (isDate((a[0] as Arg).type) && a[1] && isStringType(a[1].type)) throw new CHError(43, 'Illegal type of argument of function toMonday')
      return T('Date')
    },
    run: (v, a, _r, env) => {
      const d = FUNCTIONS.toDate?.run(v, a, T('Date'), env) as number
      return d - ((d + 3) % 7)
    },
  },
  toStartOfMonth: {
    ret: (a) => {
      if (isDate((a[0] as Arg).type) && a[1] && isStringType(a[1].type)) throw new CHError(43, 'Illegal type of argument of function toStartOfMonth')
      return T('Date')
    },
    run: (v, a, _r, env) => {
      const c = civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), env.tz)
      return Date.UTC(c.y, c.m - 1, 1) / 1000 / DAY
    },
  },
  now: {
    ret: (a) => (a[0]?.value ? T(`DateTime('${a[0].value}')`) : T('DateTime')),
    run: (_v, _a, _r, env) => Math.floor(env.now),
  },
  now64: { ret: (a) => T(`DateTime64(${a[0]?.value ?? 3})`), run: (_v, _a, _r, env) => env.now },
  today: { ret: fixed(T('Date')), run: (_v, _a, _r, env) => Math.floor((env.now + tzOffset(env.now, env.tz)) / DAY) },
  yesterday: { ret: fixed(T('Date')), run: (_v, _a, _r, env) => Math.floor((env.now + tzOffset(env.now, env.tz)) / DAY) - 1 },
  dateDiff: {
    ret: fixed(I64),
    run: (v, a, _r, env) => {
      const raw = str(v[0])
      // 23.3 only knows the singular unit names.
      if (env && Number.parseInt(env.version, 10) < 24 && raw.length > 1 && /s$/i.test(raw))
        throw new CHError(36, `Function dateDiff does not support '${raw}' unit`)
      const unit = raw.toLowerCase().replace(/s$/, '')
      const xt = (a[1] as Arg).type
      const yt = (a[2] as Arg).type
      const tz = (a[3]?.value as string) ?? typeTimezone(xt) ?? env.tz
      const x = toEpochSeconds(v[1], xt, tz)
      const y = toEpochSeconds(v[2], yt, tz)
      const sizes: Record<string, number> = {
        nanosecond: 1e-9,
        microsecond: 1e-6,
        millisecond: 1e-3,
        second: 1,
        minute: 60,
        hour: 3600,
        day: DAY,
        week: 7 * DAY,
      }
      if (unit === 'month' || unit === 'year' || unit === 'quarter') {
        const cx = civil(x, tz)
        const cy = civil(y, tz)
        // Quarter counts quarter boundaries, like month counts month boundaries.
        if (unit === 'quarter') return cy.y * 4 + Math.floor((cy.m - 1) / 3) - (cx.y * 4 + Math.floor((cx.m - 1) / 3))
        const months = (cy.y - cx.y) * 12 + cy.m - cx.m
        return unit === 'month' ? months : cy.y - cx.y
      }
      const size = sizes[unit]
      if (!size) throw new CHError(36, `Function dateDiff does not support '${raw}' unit`)
      if (unit === 'week' || unit === 'day') {
        const day = (s: number) => Math.floor((s + tzOffset(s, tz)) / DAY)
        const dx = day(x)
        const dy = day(y)
        // Weeks start on Monday. Before 1970 the week counter behaves like the plain epoch grid.
        if (unit === 'week')
          return dx < 0 || dy < 0
            ? Math.floor((y + tzOffset(y, tz)) / (7 * DAY)) - Math.floor((x + tzOffset(x, tz)) / (7 * DAY))
            : Math.floor((dy + 3) / 7) - Math.floor((dx + 3) / 7)
        return dy - dx
      }
      if (size >= 1) return Math.floor(y / size) - Math.floor(x / size)
      return Math.round((y - x) * (unit === 'nanosecond' ? 1e9 : unit === 'microsecond' ? 1e6 : 1e3))
    },
  },
  timezone: { ret: fixed(S), run: (_v, _a, _r, env) => env.tz },
  timeZone: { ret: fixed(S), run: (_v, _a, _r, env) => env.tz },
  serverTimezone: { ret: fixed(S), run: () => 'UTC' },
  version: { ret: fixed(S), run: (_v, _a, _r, env) => env.version },
  hostName: { ret: fixed(S), run: (_v, _a, _r, env) => env.hostName },
  hostname: { ret: fixed(S), run: (_v, _a, _r, env) => env.hostName },
  fqdn: { ret: fixed(S), run: (_v, _a, _r, env) => env.hostName },
  uptime: { ret: fixed(U32), run: (_v, _a, _r, env) => env.uptime },
  // Not constant, even with no arguments: the scale argument of toDecimal must stay non-constant.
  rowNumberInBlock: { ret: fixed(U64), run: () => 0, args: [0, 0] },
  currentDatabase: { ret: fixed(S), run: () => 'default' },
  currentUser: { ret: fixed(S), run: () => 'default' },
  zookeeperSessionUptime: { ret: fixed(U32), run: (_v, _a, _r, env) => env.zkSessionUptime },
  // Floats truncate to an integer code; other types are looked up as they are (a Decimal finds nothing).
  errorCodeToName: {
    ret: fixed(T('LowCardinality(String)')),
    run: (v, a, _r, env) => env.errorName(isFloat(bare((a[0] as Arg).type)) ? Math.trunc(toNumber(v[0])) : toNumber(v[0])),
  },
  formatReadableSize: { ret: fixed(S), run: (v) => formatReadableSize(toNumber(v[0])) },
  formatReadableDecimalSize: { ret: fixed(S), run: (v) => formatReadableSize(toNumber(v[0])) },
  formatReadableQuantity: { ret: fixed(S), run: (v) => formatReadableQuantity(toNumber(v[0])) },
  formatReadableTimeDelta: {
    ret: fixed(S),
    run: (v) => formatReadableTimeDelta(toNumber(v[0]), v[1] === undefined ? 'years' : str(v[1]), v[2] === undefined ? 'seconds' : str(v[2])),
  },
  length: {
    ret: fixed(U64),
    run: (v) => (Array.isArray(v[0]) ? v[0].length : v[0] instanceof Map ? v[0].size : new TextEncoder().encode(str(v[0])).length),
  },
  lengthUTF8: { ret: fixed(U64), run: (v) => [...str(v[0])].length },
  empty: { ret: fixed(U8), run: (v) => ((Array.isArray(v[0]) ? v[0].length : str(v[0]).length) === 0 ? 1 : 0) },
  notEmpty: { ret: fixed(U8), run: (v) => ((Array.isArray(v[0]) ? v[0].length : str(v[0]).length) === 0 ? 0 : 1) },
  concat: { ret: fixed(S), run: (v, a, _r, env) => v.map((x, i) => (typeof x === 'string' ? x : valueText(x, (a[i] as Arg).type, env.tz))).join(''), lc: true },
  substring: lcString((v) => {
    const s = str(v[0])
    const bytes = new TextEncoder().encode(s)
    let off = toNumber(v[1])
    const len = v[2] === undefined ? undefined : toNumber(v[2])
    // An offset of 0 selects nothing, whatever the length.
    if (off === 0) return ''
    off = off > 0 ? off - 1 : bytes.length + off
    const end = len === undefined ? bytes.length : len >= 0 ? off + len : bytes.length + len
    return new TextDecoder().decode(bytes.slice(Math.max(off, 0), Math.max(end, 0)))
  }),
  substringUTF8: lcString((v) => {
    const s = [...str(v[0])]
    const off = toNumber(v[1])
    const start = off > 0 ? off - 1 : off < 0 ? Math.max(s.length + off, 0) : 0
    const end = v[2] === undefined ? undefined : toNumber(v[2]) >= 0 ? start + toNumber(v[2]) : s.length + toNumber(v[2])
    return s.slice(start, end).join('')
  }),
  // left/right are byte-based (like substring): a negative count drops bytes from the other end.
  left: lcString((v) => {
    const bytes = new TextEncoder().encode(str(v[0]))
    const n = toNumber(v[1])
    return new TextDecoder().decode(bytes.slice(0, n >= 0 ? n : Math.max(bytes.length + n, 0)))
  }),
  right: lcString((v, a, env) => {
    const s = str(v[0])
    const n = toNumber(v[1])
    // Before 25.8, right() with a const negative offset on a materialized string returned the whole string.
    if (n < 0 && !a[0]!.konst && a[1]!.konst && Number.parseInt(env.version, 10) < 25) return s
    const bytes = new TextEncoder().encode(s)
    return new TextDecoder().decode(n >= 0 ? bytes.slice(Math.max(bytes.length - n, 0)) : bytes.slice(-n))
  }),
  lower: lcString((v) => str(v[0]).replace(/[A-Z]/g, (c) => c.toLowerCase())),
  upper: lcString((v) => str(v[0]).replace(/[a-z]/g, (c) => c.toUpperCase())),
  lowerUTF8: lcString((v) => str(v[0]).toLowerCase()),
  upperUTF8: lcString((v) => str(v[0]).toUpperCase()),
  reverse: lcString((v) => [...str(v[0])].reverse().join('')),
  trimBoth: lcString((v) => trimChars(str(v[0]), v[1] === undefined ? ' ' : str(v[1]), true, true)),
  trimLeft: lcString((v) => trimChars(str(v[0]), v[1] === undefined ? ' ' : str(v[1]), true, false)),
  trimRight: lcString((v) => trimChars(str(v[0]), v[1] === undefined ? ' ' : str(v[1]), false, true)),
  replaceOne: lcString((v) => (str(v[1]) ? str(v[0]).replace(str(v[1]), () => str(v[2])) : str(v[0]))),
  replaceAll: lcString((v) => (str(v[1]) ? str(v[0]).split(str(v[1])).join(str(v[2])) : str(v[0]))),
  replaceRegexpOne: lcString((v) => re2Replace(re2(str(v[1])), str(v[0]), str(v[2]), false)),
  replaceRegexpAll: lcString((v) => re2Replace(re2(str(v[1]), true), str(v[0]), str(v[2]), true)),
  position: { ret: fixed(U64), run: (v) => bytePos(str(v[0]), str(v[1]), false) },
  positionCaseInsensitive: { ret: fixed(U64), run: (v) => bytePos(str(v[0]), str(v[1]), true) },
  startsWith: { ret: fixed(U8), run: (v) => (str(v[0]).startsWith(str(v[1])) ? 1 : 0) },
  endsWith: { ret: fixed(U8), run: (v) => (str(v[0]).endsWith(str(v[1])) ? 1 : 0) },
  extract: {
    ret: fixed(S),
    run: (v) => {
      const m = re2(str(v[1])).exec(str(v[0]))
      if (!m) return ''
      return m.length > 1 ? (m[1] ?? '') : m[0]
    },
  },
  extractAll: {
    ret: fixed(T('Array(String)')),
    run: (v) => [...str(v[0]).matchAll(re2(str(v[1]), true))].map((m) => (m.length > 1 ? (m[1] ?? '') : m[0])),
  },
  extractAllGroups: {
    args: [2, 2],
    ret: (a) => {
      groupsOf('extractAllGroups', a)
      return T('Array(Array(String))')
    },
    run: (v) => [...str(v[0]).matchAll(re2(str(v[1]), true))].map((m) => m.slice(1).map((x) => x ?? '')),
  },
  splitByChar: splitText('splitByChar', (s, sep) => s.split(sep)),
  splitByString: splitText('splitByString', (s, sep) => (sep ? s.split(sep) : [...s])),
  arrayStringConcat: {
    ret: fixed(S),
    run: (v, a, _r, env) => {
      const el = inner(bare((a[0] as Arg).type))
      // NULL elements of a Nullable array are skipped, not printed.
      return (v[0] as unknown[])
        .filter((x) => x !== null && x !== undefined)
        .map((x) => (typeof x === 'string' ? x : valueText(x, el, env.tz)))
        .join(v[1] === undefined ? '' : str(v[1]))
    },
  },
  format: {
    ret: fixed(S),
    run: (v, a, _r, env) =>
      formatPattern(
        str(v[0]),
        v.slice(1).map((x, i) => (typeof x === 'string' ? x : valueText(x, (a[i + 1] as Arg).type, env.tz)))
      ),
  },
  encodeURLComponent: { ret: fixed(S), run: (v) => encodeURIComponent(str(v[0])) },
  decodeURLComponent: { ret: fixed(S), run: (v) => decodeURIComponent(str(v[0])) },
  hex: {
    args: [1, 1],
    ret: fixed(S),
    run: (v, a) => hexText(v[0], (a[0] as Arg).type),
  },
  ULIDStringToDateTime: {
    args: [1, 2],
    ret: (a) => {
      if (a.length < 1 || a.length > 2) throw new CHError(42, `Number of arguments for function ULIDStringToDateTime doesn't match: passed ${a.length}`)
      return typeof (a[1] as Arg | undefined)?.value === 'string' ? T(`DateTime64(3, '${(a[1] as Arg).value}')`) : T('DateTime64(3)')
    },
    run: (v) => {
      const s = String(v[0]).toUpperCase()
      const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
      let n = 0n
      for (let i = 0; i < 10; i++) n = (n << 5n) | BigInt(Math.max(0, alphabet.indexOf(s[i] ?? '')))
      return Number(n & ((1n << 48n) - 1n)) / 1000
    },
  },
  caseWithExpression: {
    nulls: 'skip',
    ret: (a) => {
      if (!a.length) throw new CHError(35, "Number of arguments for function caseWithExpression doesn't match: passed 0")
      if (a.length === 1) return (a[0] as Arg).type
      const results: CHType[] = []
      for (let i = 2; i < a.length; i += 2) results.push((a[i] as Arg).type)
      if (a.length % 2 === 0) results.push((a[a.length - 1] as Arg).type)
      const out = supertype(results)
      if (!out) throw new CHError(386, 'There is no supertype for types of caseWithExpression results')
      return a.length % 2 === 0 ? out : makeNullable(out)
    },
    run: (v) => {
      if (v.length === 1) return v[0]
      for (let i = 1; i + 1 < v.length; i += 2) if (compareValues(v[0], v[i]) === 0) return v[i + 1]
      return v.length % 2 === 0 ? v[v.length - 1] : null
    },
  },
  MACNumToString: {
    args: [1, 1],
    ret: fixed(S),
    run: (v) => {
      let n = BigInt(v[0] as number) & 0xffffffffffffn
      const bytes: number[] = []
      for (let i = 0; i < 6; i++, n >>= 8n) bytes.unshift(Number(n & 255n))
      return bytes.map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
    },
  },
  __scalarSubqueryResult: {
    args: [1, 1],
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function __scalarSubqueryResult doesn't match: passed 0")
      return (a[0] as Arg).type
    },
    run: (v) => v[0],
  },
  positiveModulo: positiveModulo('positiveModulo'),
  positive_modulo: positiveModulo('positive_modulo'),
  addInterval: intervalTupleDef('addInterval', 1),
  subtractInterval: intervalTupleDef('subtractInterval', -1),
  addTupleOfIntervals: tupleOfIntervalsDef('addTupleOfIntervals', 1),
  subtractTupleOfIntervals: tupleOfIntervalsDef('subtractTupleOfIntervals', -1),
  normalizeQuery: {
    ret: fixed(S),
    run: (v, _a, _r, env) => normalizeQueryText(str(v[0]), false, Number.parseInt(env.version, 10) >= 24),
  },
  normalizeQueryKeepNames: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function normalizeQueryKeepNames doesn't match: passed 0")
      return S
    },
    run: (v) => normalizeQueryText(str(v[0]), true),
  },
  normalizedQueryHash: { ret: fixed(U64), run: (v) => hash64(str(v[0])) },
  demangle: { ret: fixed(S), run: (v) => str(v[0]) },
  addressToSymbol: { ret: fixed(S), run: (v) => `fakehouse::symbol_${toNumber(v[0]).toString(16)}` },
  addressToLine: { ret: fixed(S), run: (v) => `/src/fakehouse.cpp:${toNumber(v[0]) % 1000}` },
  bar: {
    ret: fixed(S),
    run: (v) => {
      const [x, lo, hi, w] = v.map(toNumber) as [number, number, number, number]
      const width = w ?? 80
      const frac = Math.max(0, Math.min(1, (x - lo) / (hi - lo || 1))) * width
      const full = Math.floor(frac)
      const parts = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']
      return '█'.repeat(full) + (parts[Math.floor((frac - full) * 8)] ?? '')
    },
  },
  transform: {
    ret: (a, env) => {
      // Before 24.8 a NULL anywhere makes the result Nullable(Nothing), whatever the other arguments.
      if (Number.parseInt(env?.version ?? '', 10) < 24 && a.some((x) => bare(x.type).base === 'Nothing')) return T('Nullable(Nothing)')
      if (a.length < 3 || a.length > 4) throw new CHError(42, `Number of arguments for function transform doesn't match: passed ${a.length}, should be 3 or 4`)
      for (const i of [1, 2]) if (!isArray((a[i] as Arg).type)) throw illegal('transform', (a[i] as Arg).type, i + 1)
      if (a.length === 4) return supertype([inner(bare((a[2] as Arg).type)), (a[3] as Arg).type]) ?? (a[3] as Arg).type
      // Without a default the result type is the common type of the source and
      // the replacement values; no common type means ClickHouse rejects the call.
      const tx = (a[0] as Arg).type
      if (isDecimal(tx)) return tx
      const common = supertype([inner(bare((a[2] as Arg).type)), tx])
      if (!common) throw illegal('transform', tx, 1)
      return common
    },
    run: (v, a, _r, env) => {
      // A Decimal result needs a Decimal (23.3) or an integer narrower than 64 bits to replace; the code depends on the version.
      const x = bare((a[0] as Arg).type)
      if (v.length === 3 && bare(inner(bare((a[2] as Arg).type))).base.startsWith('Decimal') && !x.base.startsWith('Decimal')) {
        const major = Number.parseInt(env.version, 10)
        if (major < 24) throw new CHError(44, 'Illegal type of argument of function transform')
        if (/^U?Int(64|128|256)$/.test(x.base)) throw new CHError(major < 26 ? 36 : 48, 'There is no supertype for the transform arguments')
      }
      // Before 24.8 a NULL argument makes the whole result NULL, even when a branch matches.
      if (Number.parseInt(env.version, 10) < 24 ? v.some((x) => x === null) : v[0] === null) return null
      const from = v[1] as unknown[]
      const to = v[2] as unknown[]
      const i = from.findIndex((x) => compareValues(x, v[0]) === 0)
      if (i >= 0) return to[i]
      return v.length === 4 ? v[3] : v[0]
    },
    nulls: 'skip',
  },
  JSONExtractString: {
    ret: fixed(S),
    run: (v) => {
      const x = jsonPath(v[0], v.slice(1))
      return typeof x === 'string' ? x : ''
    },
  },
  JSONExtractRaw: {
    ret: fixed(S),
    run: (v) => {
      const x = jsonPath(v[0], v.slice(1))
      return x === undefined ? '' : JSON.stringify(x)
    },
  },
  JSONExtractInt: { ret: fixed(I64), run: (v) => Math.trunc(Number(jsonPath(v[0], v.slice(1)) ?? 0)) || 0 },
  JSONExtractUInt: { ret: fixed(U64), run: (v) => Math.trunc(Number(jsonPath(v[0], v.slice(1)) ?? 0)) || 0 },
  JSONExtractFloat: { ret: fixed(F64), run: (v) => Number(jsonPath(v[0], v.slice(1)) ?? 0) || 0 },
  JSONExtractBool: { ret: fixed(U8), run: (v) => (jsonPath(v[0], v.slice(1)) === true ? 1 : 0) },
  JSONHas: { ret: fixed(U8), run: (v) => (jsonPath(v[0], v.slice(1)) === undefined ? 0 : 1) },
  JSONExtractKeysAndValues: {
    ret: (a) => T(`Array(Tuple(String, ${String(a[a.length - 1]?.value ?? 'String')}))`),
    run: (v) => {
      const obj = jsonPath(v[0], v.slice(1, -1))
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return []
      return Object.entries(obj).map(([k, x]) => [k, typeof x === 'string' ? x : String(x)])
    },
  },
  formatRowNoNewline: {
    ret: fixed(S),
    run: (v, a, _r, env) =>
      v
        .slice(1)
        .map((x, i) => valueText(x, (a[i + 1] as Arg).type, env.tz))
        .join('\t'),
  },
  arrayElement: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (isMap(t)) {
        const vt = inner(t, 1)
        return vt
      }
      if (!isArray(t)) throw illegal('arrayElement', (a[0] as Arg).type)
      return stripLC(inner(t))
    },
    run: (v, a, ret) => {
      const t = bare((a[0] as Arg).type)
      if (isMap(t)) {
        const m = v[0] as Map<unknown, unknown>
        for (const [k, x] of m) if (compareValues(k, v[1]) === 0) return x
        return defaultFor(ret)
      }
      const arr = v[0] as unknown[]
      const i = toNumber(v[1])
      const x = i > 0 ? arr[i - 1] : i < 0 ? arr[arr.length + i] : undefined
      return x === undefined ? defaultFor(ret) : x
    },
  },
  tupleElement: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      const idx = (a[1] as Arg).value
      const pick = (els: { name?: string; type: CHType }[]) => (typeof idx === 'number' ? els[idx - 1] : els.find((e) => e.name === idx))
      if (a.length >= 3) {
        if (isArray(t)) {
          const el = pick(tupleElements(inner(t)))
          return el ? { base: 'Array', args: [el.type] } : (a[2] as Arg).type
        }
        const el = pick(tupleElements(t))
        return el ? el.type : (a[2] as Arg).type
      }
      const el = pick(tupleElements(t))
      if (!el) throw new CHError(10, `Tuple doesn't have element ${String(idx)}`)
      return el.type
    },
    run: (v, a, ret) => {
      const t = bare((a[0] as Arg).type)
      const idx = v[1]
      const pick = (els: { name?: string; type: CHType }[]) => (typeof idx === 'number' ? idx - 1 : els.findIndex((e) => e.name === idx))
      if (a.length >= 3) {
        if (isArray(t)) {
          const i = pick(tupleElements(inner(t)))
          if (i < 0 || bare(ret).base !== 'Array') return v[2]
          return (v[0] as unknown[][]).map((tt) => tt[i])
        }
        const i = pick(tupleElements(t))
        return i < 0 || i >= (v[0] as unknown[]).length ? v[2] : (v[0] as unknown[])[i]
      }
      return (v[0] as unknown[])[pick(tupleElements(t))]
    },
  },
  has: {
    ret: fixed(U8),
    run: (v) => ((v[0] instanceof Map ? [...v[0].keys()] : (v[0] as unknown[])).some((x) => compareValues(x, v[1]) === 0) ? 1 : 0),
    nulls: 'skip',
  },
  hasAny: {
    ret: (a) => {
      for (const i of [0, 1])
        if (!isArray((a[i] as Arg).type)) throw new CHError(43, `Illegal type ${typeToString((a[i] as Arg).type)} of argument #${i + 1} of function hasAny`)
      const x = inner(bare((a[0] as Arg).type))
      const y = inner(bare((a[1] as Arg).type))
      if (!supertype([x, y])) throw new CHError(386, `There is no supertype for types ${typeToString(x)}, ${typeToString(y)}`)
      return U8
    },
    run: (v) => ((v[0] as unknown[]).some((x) => (v[1] as unknown[]).some((y) => compareValues(x, y) === 0)) ? 1 : 0),
  },
  indexOf: { ret: fixed(U64), run: (v) => (v[0] as unknown[]).findIndex((x) => compareValues(x, v[1]) === 0) + 1 },
  countEqual: { ret: fixed(U64), run: (v) => (v[0] as unknown[]).filter((x) => compareValues(x, v[1]) === 0).length },
  countMatches: countMatches(''),
  countMatchesCaseInsensitive: countMatches('i'),
  arrayFlatten: {
    ret: (a) => {
      let t = bare((a[0] as Arg).type)
      while (isArray(inner(t))) t = inner(t)
      return t
    },
    run: (v) => (v[0] as unknown[]).flat(Number.POSITIVE_INFINITY),
  },
  arrayMax: {
    ret: (a) => inner(bare((a[0] as Arg).type)),
    run: (v) => (v[0] as unknown[]).reduce((m: unknown, x) => (m === undefined || compareValues(x, m) > 0 ? x : m), undefined) ?? 0,
  },
  arrayMin: {
    ret: (a) => inner(bare((a[0] as Arg).type)),
    run: (v) => (v[0] as unknown[]).reduce((m: unknown, x) => (m === undefined || compareValues(x, m) < 0 ? x : m), undefined) ?? 0,
  },
  arraySum: { ret: (a) => sumType(inner(bare((a[0] as Arg).type))), run: (v) => (v[0] as unknown[]).reduce((s: number, x) => s + toNumber(x), 0) },
  arrayCumSum: cumSum(false),
  arrayCumSumNonNegative: cumSum(true),
  runningDifference: runningDifference(),
  runningDifferenceStartingWithFirstValue: runningDifference(),
  arraySort: { ret: (a) => bare((a[0] as Arg).type), run: (v) => [...(v[0] as unknown[])].sort(compareValues) },
  arrayReverseSort: { ret: (a) => bare((a[0] as Arg).type), run: (v) => [...(v[0] as unknown[])].sort((x, y) => compareValues(y, x)) },
  arrayReverse: { ret: (a) => bare((a[0] as Arg).type), run: (v) => [...(v[0] as unknown[])].reverse() },
  arrayDistinct: { ret: (a) => bare((a[0] as Arg).type), run: (v) => uniqueValues(v[0] as unknown[]) },
  arraySlice: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v) => {
      const arr = v[0] as unknown[]
      const o = toNumber(v[1])
      const s = o > 0 ? o - 1 : arr.length + o
      return arr.slice(s, v[2] === undefined ? undefined : s + toNumber(v[2]))
    },
  },
  arrayConcat: { ret: (a) => bare((a[0] as Arg).type), run: (v) => (v as unknown[][]).flat(1) },
  arrayZip: {
    ret: (a) => ({ base: 'Array', args: [{ base: 'Tuple', args: a.map((x) => inner(bare(x.type))) }] }),
    run: (v, _a, _r, env) => {
      // arrayZip() is an error before 25.8: too few arguments (42) up to 23.x, too many (35) in 24.x.
      const major = Number.parseInt(env.version, 10)
      if (v.length === 0 && major < 25) throw new CHError(major < 24 ? 42 : 35, "Number of arguments for function arrayZip doesn't match: passed 0")
      if (v.some((x) => (x as unknown[]).length !== (v[0] as unknown[]).length)) throw new CHError(190, 'Arguments of function arrayZip must have equal sizes')
      return (v[0] as unknown[] | undefined)?.map((_, i) => (v as unknown[][]).map((arr) => arr[i])) ?? []
    },
  },
  timeSeriesRange: {
    args: [3, 3],
    ret: (a) => {
      for (const i of [0, 1])
        if (!isDateTime64((a[i] as Arg).type))
          throw new CHError(43, `Illegal type ${typeToString((a[i] as Arg).type)} of argument #${i + 1} of function timeSeriesRange`)
      return T('Array(DateTime64(3))')
    },
    run: (v, a) => {
      const tz = typeTimezone((a[0] as Arg).type) ?? 'UTC'
      const start = toEpochSeconds(v[0], (a[0] as Arg).type, tz)
      const end = toEpochSeconds(v[1], (a[1] as Arg).type, tz)
      const step = toNumber(v[2])
      if (start > end || step < 0 || (step === 0 && start !== end))
        throw new CHError(36, `Invalid arguments for function timeSeriesRange: start ${start}, end ${end}, step ${step}`)
      if (step === 0) return [start]
      const n = Math.floor((end - start) / step + 1e-9) + 1
      return Array.from({ length: n }, (_, i) => start + i * step)
    },
  },
  timeSeriesFromGrid: {
    args: [4, 4],
    ret: (a) => {
      for (const i of [0, 1])
        if (!isDateTime64((a[i] as Arg).type))
          throw new CHError(43, `Illegal type ${typeToString((a[i] as Arg).type)} of argument #${i + 1} of function timeSeriesFromGrid`)
      if (!isArray((a[3] as Arg).type)) throw new CHError(43, `Illegal type ${typeToString((a[3] as Arg).type)} of argument #4 of function timeSeriesFromGrid`)
      return { base: 'Array', args: [{ base: 'Tuple', args: [T('DateTime64(3)'), stripNullable(inner(bare((a[3] as Arg).type)))] }] }
    },
    run: (v, a) => {
      const tz = typeTimezone((a[0] as Arg).type) ?? 'UTC'
      const start = toEpochSeconds(v[0], (a[0] as Arg).type, tz)
      const end = toEpochSeconds(v[1], (a[1] as Arg).type, tz)
      const step = toNumber(v[2])
      if (start > end || step <= 0) throw new CHError(36, `Invalid arguments for function timeSeriesFromGrid: start ${start}, end ${end}, step ${step}`)
      const n = Math.floor((end - start) / step + 1e-9) + 1
      const vals = v[3] as unknown[]
      if (vals.length !== n) throw new CHError(36, `The size of values array ${vals.length} does not match the number of points in the grid ${n}`)
      return Array.from({ length: n }, (_, i) => [start + i * step, vals[i]]).filter(([, x]) => x !== null)
    },
  },
  range: {
    ret: (a) => {
      // Only integers up to 64 bits are accepted; 128/256-bit arguments are an illegal column.
      if (a.some((x) => /^U?Int(128|256)$/.test(bare(x.type).base))) throw new CHError(44, 'Illegal type of argument of function range')
      const t = supertype(a.map((x) => bare(x.type)))
      if (!t || !a.every((x) => isInt(x.type) || bare(x.type).base === 'Bool')) throw illegal('range', (a.find((x) => !isInt(x.type)) ?? (a[0] as Arg)).type)
      return { base: 'Array', args: [t] }
    },
    run: (v, _a, ret) => {
      const [s, e, step] = (v.length === 1 ? [0, v[0], 1] : [v[0], v[1], v[2] ?? 1]).map((x) => BigInt(x as bigint))
      if (!step) throw new CHError(36, 'The third argument of function range must not be zero')
      const n = (e as bigint) > (s as bigint) ? ((e as bigint) - (s as bigint) + (step as bigint) - 1n) / (step as bigint) : 0n
      if (n > 100000000n)
        throw new CHError(69, `A call to function range would produce ${n} array elements, which is greater than the allowed maximum of 100000000`)
      const bool = bare(inner(bare(ret))).base === 'Bool'
      return Array.from({ length: Number(n) }, (_, i) => (bool ? i > 0 : narrow((s as bigint) + BigInt(i) * (step as bigint))))
    },
  },
  tuple: { ret: (a) => ({ base: 'Tuple', args: a.map((x) => x.type) }), run: (v) => v, nulls: 'skip' },
  tuplePlus: tupleElementwise('plus', 'tuplePlus'),
  tupleMinus: tupleElementwise('minus', 'tupleMinus'),
  tupleMultiply: tupleElementwise('multiply', 'tupleMultiply'),
  tupleDivide: tupleElementwise('divide', 'tupleDivide'),
  tupleMultiplyByNumber: tupleElementwise('multiply', 'tupleMultiplyByNumber'),
  tupleDivideByNumber: tupleElementwise('divide', 'tupleDivideByNumber'),
  vectorSum: tupleElementwise('plus', 'vectorSum'),
  vectorDifference: tupleElementwise('minus', 'vectorDifference'),
  dotProduct: dotProductDef('dotProduct'),
  scalarProduct: dotProductDef('scalarProduct'),
  tupleNegate: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (t.base !== 'Tuple') throw illegal('tupleNegate', t, 1)
      return {
        base: 'Tuple',
        args: tupleElements(t).map((e) => {
          const b = bare(e.type)
          if (!(isNumber(b) || b.base.startsWith('Interval') || b.base === 'Nothing')) throw illegal('tupleNegate', e.type, 1)
          return negateType(e.type)
        }),
      }
    },
    run: (v) => (v[0] as unknown[]).map((x) => (x === null ? null : -toNumber(x))),
  },
  array: { ret: (a) => ({ base: 'Array', args: [supertype(a.map((x) => x.type)) ?? S] }), run: (v) => v, nulls: 'skip' },
  map: {
    // A NULL value is a NULL map element, not a NULL map.
    nulls: 'skip',
    ret: (a) => ({
      base: 'Map',
      args: [supertype(a.filter((_, i) => i % 2 === 0).map((x) => x.type)) ?? S, supertype(a.filter((_, i) => i % 2 === 1).map((x) => x.type)) ?? S],
    }),
    run: (v) => {
      const m = new Map()
      for (let i = 0; i + 1 < v.length; i += 2) m.set(v[i], v[i + 1])
      return m
    },
  },
  mapKeys: { ret: (a) => ({ base: 'Array', args: [inner(bare((a[0] as Arg).type), 0)] }), run: (v) => [...(v[0] as Map<unknown, unknown>).keys()] },
  mapValues: { ret: (a) => ({ base: 'Array', args: [inner(bare((a[0] as Arg).type), 1)] }), run: (v) => [...(v[0] as Map<unknown, unknown>).values()] },
  toTypeName: {
    ret: fixed(S),
    run: (_v, a, _r, env) => (Number.parseInt(env.version, 10) >= 24 ? typeNameMultiline((a[0] as Arg).type) : typeToString((a[0] as Arg).type)),
    nulls: 'skip',
  },
  toLowCardinality: { ret: (a) => ({ base: 'LowCardinality', args: [(a[0] as Arg).type] }), run: (v) => v[0] },
  toUUID: { ret: fixed(T('UUID')), run: (v) => str(v[0]) },
  // IPv4 values are dotted text, so a number is rendered as its four bytes.
  toIPv4: {
    ret: fixed(T('IPv4')),
    run: (v) => {
      const x = v[0]
      if (typeof x === 'string') return x
      const n = typeof x === 'bigint' ? Number(BigInt.asUintN(32, x)) : toNumber(x) >>> 0
      return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')
    },
  },
  IPv4NumToString: {
    ret: fixed(S),
    run: (v) => {
      const x = v[0]
      const n = typeof x === 'string' && x.includes('.') ? x.split('.').reduce((s, p) => s * 256 + Number(p), 0) : toNumber(x)
      return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')
    },
  },
  sleep: { ret: fixed(U8), run: () => 0 },
  throwIf: {
    ret: fixed(U8),
    run: (v) => {
      if (truthy(v[0])) throw new CHError(395, str(v[1] ?? "Value passed to 'throwIf' function is non-zero"))
      return 0
    },
  },
  ignore: { ret: fixed(U8), run: () => 0, nulls: 'skip' },
  identity: { ret: (a) => (a[0] as Arg).type, run: (v) => v[0], nulls: 'skip' },
  char: { ret: fixed(S), run: (v) => String.fromCharCode(...v.map((x) => toNumber(x) & 0xff)) },
  materialize: { ret: (a) => (a[0] as Arg).type, run: (v) => v[0], nulls: 'skip' },
}

// The old planner names these aliases after the function they share, not the name written.
FUNCTIONS.vectorSum = FUNCTIONS.tuplePlus as ScalarDef
FUNCTIONS.vectorDifference = FUNCTIONS.tupleMinus as ScalarDef
FUNCTIONS.scalarProduct = FUNCTIONS.dotProduct as ScalarDef

// intDivOrZero gains tuple support; before 24.1 a tuple argument divides as Float64 (or NULL by zero).
const intDivOrZeroBase = TEXT_FUNCTIONS.intDivOrZero as ScalarDef
FUNCTIONS.intDivOrZero = {
  ret: (a, env) => {
    if (!isTuple(a[0]?.type as CHType)) return intDivOrZeroBase.ret(a, env)
    if (Number.parseInt(env?.version ?? '', 10) < 24) return { base: 'Tuple', args: tupleElements(bare((a[0] as Arg).type)).map(() => F64) }
    return tupleElementwise('intDiv', 'intDivOrZero').ret(a, env)
  },
  run: (v, a, r, env) => {
    if (!isTuple((a[0] as Arg).type)) return intDivOrZeroBase.run(v, a, r, env)
    const xs = v[0] as unknown[]
    const y = v[1]
    return xs.map((x, i) => {
      const n = toNumber(Array.isArray(y) ? y[i] : y)
      if (Number.parseInt(env.version, 10) < 24) return n === 0 ? null : toNumber(x) / n
      return n === 0 ? 0 : Math.trunc(toNumber(x) / n)
    })
  },
}

/**
 * [min, max, array positions] of functions whose result-type rule would crash on a missing or mistyped argument; the check
 * runs first and reports ClickHouse's errors: 42 for the wrong count, 43 for a non-array (a Map for has/arrayElement).
 */
const SHAPE: [string, number, number, number[]?][] = [
  ['abs', 1, 1],
  ['range', 1, 3],
  ['toString', 1, 2],
  ['tupleElement', 2, 3],
  ['greatest', 1, Infinity],
  ['arrayMax', 1, Infinity],
  ['arrayMin', 1, Infinity],
  ['arraySort', 1, Infinity],
  ['arrayReverseSort', 1, Infinity],
  ['arrayDistinct', 1, 1, [0]],
  ['arrayFlatten', 1, 1, [0]],
  ['arrayReverse', 1, 1, [0]],
  ['arraySlice', 2, 3, [0]],
  ['arrayStringConcat', 1, 2, [0]],
  ['arrayElement', 2, 2, [0]],
  ['has', 2, 2, [0]],
  ['arrayConcat', 1, Infinity, [0, 1, 2, 3, 4, 5, 6, 7]],
  ['arrayZip', 0, Infinity, [0, 1, 2, 3, 4, 5, 6, 7]],
]
for (const [name, lo, hi, arrays = []] of SHAPE) {
  const def = FUNCTIONS[name] as ScalarDef
  const ret = def.ret
  def.ret = (a, env) => {
    if (a.length < lo || a.length > hi) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    for (const i of arrays) {
      const t = a[i]?.type
      if (t && !isArray(t) && !isNothing(t) && !(isMap(t) && (name === 'has' || name === 'arrayElement'))) throw illegal(name, t, i + 1)
    }
    return ret(a, env)
  }
}

// Functions that opt out of ClickHouse's default LowCardinality handling.
for (const name of [
  'isNull',
  'isNotNull',
  'ifNull',
  'coalesce',
  'assumeNotNull',
  'toTypeName',
  'toColumnTypeName',
  'toLowCardinality',
  'nullIf',
  'CAST',
  '_CAST',
  'arrayElement',
  'tupleElement',
  'in',
  'notIn',
  'has',
  'hasAny',
  'indexOf',
]) {
  const def = FUNCTIONS[name]
  if (def) def.lc = false
}

for (const [name, sz] of [
  ['UInt8', 8],
  ['UInt16', 16],
  ['UInt32', 32],
  ['UInt64', 64],
  ['Int8', 8],
  ['Int16', 16],
  ['Int32', 32],
  ['Int64', 64],
] as const) {
  void sz
  FUNCTIONS[`to${name}`] = toInt(name, 'throw')
  FUNCTIONS[`to${name}OrZero`] = toInt(name, 'zero')
  FUNCTIONS[`to${name}OrNull`] = toInt(name, 'null')
}
for (const unit of ['Nanosecond', 'Microsecond', 'Millisecond', 'Second', 'Minute', 'Hour', 'Day', 'Week', 'Month', 'Quarter', 'Year']) {
  // The count is an Int64: floats truncate toward zero and wide unsigned values wrap like a bit cast.
  FUNCTIONS[`toInterval${unit}`] = {
    ret: fixed(T(`Interval${unit}`)),
    run: (v) => {
      const x = v[0]
      if (typeof x === 'bigint') return narrow(BigInt.asIntN(64, x))
      const n = toNumber(x)
      return Number.isFinite(n) ? narrow(BigInt.asIntN(64, BigInt(Math.trunc(n)))) : 0
    },
  }
}
FUNCTIONS.substr = FUNCTIONS.substring as ScalarDef
FUNCTIONS.mid = FUNCTIONS.substring as ScalarDef
FUNCTIONS.lcase = FUNCTIONS.lower as ScalarDef
FUNCTIONS.ucase = FUNCTIONS.upper as ScalarDef
FUNCTIONS.replace = FUNCTIONS.replaceAll as ScalarDef
FUNCTIONS.trim = FUNCTIONS.trimBoth as ScalarDef
FUNCTIONS.ltrim = FUNCTIONS.trimLeft as ScalarDef
FUNCTIONS.rtrim = FUNCTIONS.trimRight as ScalarDef
FUNCTIONS.locate = FUNCTIONS.position as ScalarDef
FUNCTIONS.date_diff = FUNCTIONS.dateDiff as ScalarDef
FUNCTIONS.DATE_DIFF = FUNCTIONS.dateDiff as ScalarDef
FUNCTIONS.timestamp_diff = FUNCTIONS.dateDiff as ScalarDef
FUNCTIONS.current_database = FUNCTIONS.currentDatabase as ScalarDef
FUNCTIONS.database = FUNCTIONS.currentDatabase as ScalarDef
FUNCTIONS.uptime = FUNCTIONS.uptime as ScalarDef
FUNCTIONS.notILike = FUNCTIONS.notILike as ScalarDef

/** Functions the server resolves in any letter case (it lists them in lower case). */
export const CASE_INSENSITIVE = new Set([
  'round',
  'nullif',
  'coalesce',
  'ifnull',
  'concat',
  'substring',
  'substr',
  'lower',
  'upper',
  'length',
  'abs',
  'floor',
  'ceil',
  'least',
  'greatest',
  'now',
  'today',
  'yesterday',
  'position',
  'replace',
  'trim',
  'ltrim',
  'rtrim',
  'lcase',
  'ucase',
  'locate',
  'datediff',
  'log10',
  'log',
  'sqrt',
  'exp',
  'pow',
  'version',
  'timezone',
  'hostname',
  'tostring',
  'date_diff',
  'timestamp_diff',
  'current_database',
  'database',
  'left',
  'right',
  'reverse',
  'mid',
  'if',
  'multiif',
  // NOT (x) and friends parse as function calls.
  'not',
  'and',
  'or',
  'xor',
])
const LOWER = new Map(Object.keys(FUNCTIONS).map((k) => [k.toLowerCase(), k]))

/**
 * ClickHouse rejects an empty argument list for these functions. Their
 * implementations are variadic, so the arity lives here rather than in each
 * definition. Functions that legitimately take no arguments are left out.
 */
const ONE_OR_MORE = [
  'bar',
  'decodeURLComponent',
  'empty',
  'encodeURLComponent',
  'endsWith',
  'errorCodeToName',
  'extract',
  'extractAll',
  'ilike',
  'IPv4NumToString',
  'isFinite',
  'isNaN',
  'isNotNull',
  'isNull',
  'JSONExtractBool',
  'JSONExtractFloat',
  'JSONExtractInt',
  'JSONExtractKeysAndValues',
  'JSONExtractRaw',
  'JSONExtractString',
  'JSONExtractUInt',
  'JSONHas',
  'left',
  'length',
  'lengthUTF8',
  'like',
  'locate',
  'log',
  'log10',
  'lower',
  'lowerUTF8',
  'match',
  'normalizedQueryHash',
  'normalizeQuery',
  'notEmpty',
  'notILike',
  'notLike',
  'positionCaseInsensitive',
  'pow',
  'replaceAll',
  'replaceOne',
  'replaceRegexpAll',
  'replaceRegexpOne',
  'reverse',
  'right',
  'splitByChar',
  'splitByString',
  'sqrt',
  'startsWith',
  'substringUTF8',
  'throwIf',
  'toBool',
  'toFloat32',
  'toFloat64',
  'toFloat64OrNull',
  'toFloat64OrZero',
  'toIntervalDay',
  'toIntervalHour',
  'toIntervalMicrosecond',
  'toIntervalMillisecond',
  'toIntervalMinute',
  'toIntervalMonth',
  'toIntervalNanosecond',
  'toIntervalQuarter',
  'toIntervalSecond',
  'toIntervalWeek',
  'toIntervalYear',
  'toIPv4',
  'toUUID',
  'trimBoth',
  'trimLeft',
  'trimRight',
  'upper',
  'upperUTF8',
] as const
const ONE_ARG_MIN = new Set<string>(ONE_OR_MORE as readonly string[])

/** Zero arguments allowed only from 24.8; 23.3 reports an arity error. */
const ZERO_ARG_SINCE_24 = new Set(['concat', 'concatAssumeInjective', 'tuple', 'kafkaMurmurHash'])
export const rejectsZeroArgs = (name: string, version: string) => ONE_ARG_MIN.has(name) || (ZERO_ARG_SINCE_24.has(name) && Number.parseInt(version, 10) < 24)
/** Fixed arities that the variadic implementations above do not check. */
const EXACT_ARGS: [string, [number, number]][] = [
  ['currentDatabase', [0, 0]],
  ['revision', [0, 0]],
  ['splitByChar', [2, 3]],
  ['splitByString', [2, 3]],
]
for (const [name, range] of EXACT_ARGS) {
  const d = lookupFunction(name)
  if (d && !d.args) d.args = range
}

/** `map` takes key/value pairs, so an odd argument list is an arity error. */
{
  const d = FUNCTIONS.map as ScalarDef
  const ret = d.ret
  d.ret = (a, env) => {
    if (a.length % 2) throw new CHError(42, `Number of arguments for function map doesn't match: passed ${a.length}, should be even`)
    return ret(a, env)
  }
}

export function lookupFunction(name: string): ScalarDef | undefined {
  if (FUNCTIONS[name]) return FUNCTIONS[name]
  const lower = name.toLowerCase()
  if (CASE_INSENSITIVE.has(lower)) {
    const real = LOWER.get(lower)
    return real ? FUNCTIONS[real] : undefined
  }
  return undefined
}

function trimChars(s: string, chars: string, left: boolean, right: boolean): string {
  let a = 0
  let b = s.length
  if (left) while (a < b && chars.includes(s[a] as string)) a++
  if (right) while (b > a && chars.includes(s[b - 1] as string)) b--
  return s.slice(a, b)
}

function bytePos(hay: string, needle: string, ci: boolean): number {
  const h = ci ? hay.toLowerCase() : hay
  const n = ci ? needle.toLowerCase() : needle
  const i = h.indexOf(n)
  if (i < 0) return 0
  return new TextEncoder().encode(h.slice(0, i)).length + 1
}

export function hash64(s: string): number {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619)
    h2 = Math.imul(h2 ^ s.charCodeAt(i), 2246822507)
  }
  return (h1 >>> 0) * 2 ** 21 + ((h2 >>> 0) % 2 ** 21)
}

function uniqueValues(arr: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const x of arr) if (!out.some((y) => compareValues(x, y) === 0)) out.push(x)
  return out
}

export function sumType(t: CHType): CHType {
  const b = bare(t)
  if (isDecimal(b)) return T(`Decimal(38, ${decimalScale(b)})`)
  if (isFloat(b)) return F64
  if (isUnsigned(b) || b.base === 'Bool') return (INT_BITS[b.base] ?? 0) > 64 ? b : U64
  if (isInt(b)) return (INT_BITS[b.base] ?? 0) > 64 ? b : I64
  if (b.base.startsWith('Interval')) return b
  throw illegal('sum', t)
}

function defaultFor(t: CHType): unknown {
  const b = stripLC(t)
  if (b.base === 'Nullable') return null
  if (isStringType(b)) return ''
  if (isArray(b)) return []
  if (isTuple(b)) return tupleElements(b).map((e) => defaultFor(e.type))
  if (isMap(b)) return new Map()
  if (isNothing(b)) return null
  return 0
}

export { defaultFor, str }
