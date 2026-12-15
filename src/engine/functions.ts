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
import { TEXT_FUNCTIONS } from './fns/text'
import { floatText, valueText } from './text'
import { civil, compareValues, DAY, parseDate, parseDateTime, roundDecimal, scaleRound, toEpochSeconds, toNumber, truthy, tzOffset } from './values'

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
  const isIv = (t: CHType) => t.base.startsWith('Interval')
  if (op === 'plus' || op === 'minus') {
    if (isTimeLike(x) && (isIv(y) || isInt(y))) {
      if (isDate(x) && isIv(y) && !/Day|Week|Month|Quarter|Year/.test(y.base)) return T('DateTime')
      return x
    }
    if (op === 'plus' && isTimeLike(y) && (isIv(x) || isInt(x))) return y
    if (op === 'minus' && isTimeLike(x) && isTimeLike(y)) return isDate(x) && isDate(y) ? T('Int32') : T('Int32')
    if (isIv(x) && isIv(y) && x.base === y.base) return x
  }
  if (op === 'multiply' && (isIv(x) || isIv(y))) return isIv(x) ? x : y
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
      return intType(signedX, Math.min(bits(x), bits(y)) === bits(y) ? bits(y) : bits(y))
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

function addInterval(v: number, vt: CHType, n: number, it: CHType, sign: number, rt: CHType, tz: string): number {
  const unit = bare(it).base
  const isDays = isDate(vt)
  if (unit === 'IntervalMonth' || unit === 'IntervalQuarter' || unit === 'IntervalYear') {
    const months = n * sign * (unit === 'IntervalYear' ? 12 : unit === 'IntervalQuarter' ? 3 : 1)
    const secs = isDays ? v * DAY : v
    const c = civil(secs, isDays ? 'UTC' : tz)
    const d = new Date(Date.UTC(c.y, c.m - 1 + months, 1))
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    const out = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), Math.min(c.d, lastDay), c.h, c.mi, c.s) / 1000
    return isDays && isDate(rt) ? Math.floor(out / DAY) : out - (isDays ? 0 : tzOffset(out, tz))
  }
  if (isDays && isDate(rt)) return v + (n * sign * intervalSeconds(it)) / DAY
  const base = isDays ? v * DAY : v
  return base + n * sign * intervalSeconds(it)
}

function arith(op: string): ScalarDef {
  return {
    ret: (a, env) => arithmeticType(op, a[0]?.type as CHType, a[1]?.type as CHType, Number.parseInt(env?.version ?? '', 10)),
    run: (v, a, ret, env) => {
      const [x, y] = v as [unknown, unknown]
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      if (op === 'plus' || op === 'minus') {
        if (isTimeLike(xt) && yt.base.startsWith('Interval')) return addInterval(Number(x), xt, toNumber(y), yt, op === 'plus' ? 1 : -1, ret, env.tz)
        if (isTimeLike(yt) && xt.base.startsWith('Interval')) return addInterval(Number(y), yt, toNumber(x), xt, 1, ret, env.tz)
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

function comparable(a: unknown, at: CHType, b: unknown, bt: CHType, tz: string): [unknown, unknown] {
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

function cmp(pred: (c: number) => boolean): ScalarDef {
  return {
    ret: fixed(U8),
    run: (v, a, _r, env) => {
      const [x, y] = comparable(v[0], (a[0] as Arg).type, v[1], (a[1] as Arg).type, env.tz)
      if (typeof x === 'number' && typeof y === 'number' && (Number.isNaN(x) || Number.isNaN(y))) return pred(Number.NaN) ? 1 : 0
      return pred(compareValues(x, y)) ? 1 : 0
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
      const tz = argText(a[1]) ?? typeTimezone(t)
      return T(tz ? `DateTime('${tz}')` : 'DateTime')
    },
    run: (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const tz = argText(a[1]) ?? typeTimezone(t) ?? env.tz
      const secs = Math.floor(toEpochSeconds(v[0], t, tz))
      const off = tzOffset(secs, tz)
      return Math.floor((secs + off) / seconds) * seconds - off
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
      if (!Number.isFinite(n)) return 0
      return wrapInt(Math.trunc(n), t)
    },
  }
}

const toDT64 = () => FUNCTIONS.toDateTime64 as ScalarDef

function cumSum(nonNeg: boolean): ScalarDef {
  return {
    ret: (a) => ({ base: 'Array', args: [sumType(inner(bare((a[0] as Arg).type)))] }),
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
  if (s === 'String' || s === 'FixedString' || s === 'AggregateFunction') return hexBytes(new TextEncoder().encode(String(x)))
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

export const FUNCTIONS: Record<string, ScalarDef> = {
  // Families in their own modules; definitions below take precedence.
  ...CONSTANTS_FUNCTIONS,
  ...CONVERT_FUNCTIONS,
  ...HASH_FUNCTIONS,
  ...DATES_FUNCTIONS,
  ...TEXT_FUNCTIONS,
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
      if (isFloat(t) || isDecimal(t)) return t
      if (t.base.startsWith('Interval')) return t
      return intType(true, isUnsigned(t) ? Math.min(bits(t) * 2, 64) : bits(t))
    },
    run: (v) => -toNumber(v[0]),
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
  not: { ret: fixed(U8), run: (v) => (truthy(v[0]) ? 0 : 1) },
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
      const [x, y] = comparable(v[0], (a[0] as Arg).type, v[1], (a[1] as Arg).type, env.tz)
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
  least: {
    ret: (a) => supertype(a.map((x) => x.type)) ?? (a[0] as Arg).type,
    run: (v) => v.reduce((m, x) => (compareValues(x, m) < 0 ? x : m)),
  },
  greatest: {
    ret: (a) => supertype(a.map((x) => x.type)) ?? (a[0] as Arg).type,
    run: (v) => v.reduce((m, x) => (compareValues(x, m) > 0 ? x : m)),
  },
  round: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const x = toNumber(v[0])
      const d = v.length > 1 ? toNumber(v[1]) : 0
      const t = bare((a[0] as Arg).type)
      if (isDecimal(t)) return roundDecimal(x, d, t, 'round')
      if (isInt(t) && d >= 0) return v[0]
      const f = 10 ** d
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
      const f = 10 ** d
      return Math.floor(toNumber(v[0]) * f) / f
    },
  },
  ceil: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      const d = toNumber(v[1] ?? 0)
      if (isDecimal(t)) return roundDecimal(toNumber(v[0]), d, t, 'ceil')
      const f = 10 ** d
      return Math.ceil(toNumber(v[0]) * f) / f
    },
  },
  log10: { ret: fixed(F64), run: (v) => Math.log10(toNumber(v[0])) },
  log: { ret: fixed(F64), run: (v) => Math.log(toNumber(v[0])) },
  ln: { ret: fixed(F64), run: (v) => Math.log(toNumber(v[0])) },
  sqrt: { ret: fixed(F64), run: (v) => Math.sqrt(toNumber(v[0])) },
  exp: { ret: fixed(F64), run: (v) => Math.exp(toNumber(v[0])) },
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
  toBool: { ret: fixed(T('Bool')), run: (v) => truthy(v[0]) },
  toDate: {
    ret: fixed(T('Date')),
    run: (v, a, _r, env) => {
      const t = bare((a[0] as Arg).type)
      if (isDate(t)) return v[0]
      if (typeof v[0] === 'string') return parseDate(v[0]) ?? 0
      if (isDateTime(t) || isDateTime64(t)) {
        const tz = argText(a[1]) ?? typeTimezone(t) ?? env.tz
        const s = toNumber(v[0])
        return Math.floor((s + tzOffset(s, tz)) / DAY)
      }
      const n = toNumber(v[0])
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
    run: (v, a, _r, env) =>
      typeof v[0] === 'string' ? (parseDateTime(v[0], v[2] ? str(v[2]) : env.tz) ?? 0) : toEpochSeconds(v[0], (a[0] as Arg).type, env.tz),
  },
  toUnixTimestamp: { ret: fixed(U32), run: (v, a, _r, env) => Math.floor(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz)) },
  toHour: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), typeTimezone((a[0] as Arg).type) ?? env.tz).h },
  toMinute: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), typeTimezone((a[0] as Arg).type) ?? env.tz).mi },
  toSecond: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), env.tz).s },
  toDayOfWeek: {
    ret: fixed(U8),
    run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), isDate((a[0] as Arg).type) ? 'UTC' : env.tz).dow,
  },
  toDayOfMonth: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), env.tz).d },
  toMonth: { ret: fixed(U8), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), env.tz).m },
  toYear: { ret: fixed(T('UInt16')), run: (v, a, _r, env) => civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), env.tz).y },
  toYYYYMM: {
    ret: fixed(U32),
    run: (v, a, _r, env) => {
      const c = civil(toEpochSeconds(v[0], (a[0] as Arg).type, env.tz), env.tz)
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
    ret: (a) => (isDate((a[0] as Arg).type) ? T('Date') : bare((a[0] as Arg).type)),
    run: (v, a, _r, env) => {
      const unit = bare((a[1] as Arg).type).base
      const step = intervalSeconds((a[1] as Arg).type) * toNumber(v[1])
      const t = (a[0] as Arg).type
      if (isDate(t)) {
        const d = toNumber(v[0])
        // Weeks are Monday-anchored, unlike the epoch-day grid.
        if (/Week$/.test(unit)) {
          const monday = d - ((((d + 3) % 7) + 7) % 7)
          return monday + Math.floor((d - monday) / (step / DAY)) * (step / DAY)
        }
        return Math.floor(d / (step / DAY)) * (step / DAY)
      }
      const tz = argText(a[2]) ?? env.tz
      const secs = toEpochSeconds(v[0], t, tz)
      const off = tzOffset(secs, tz)
      return Math.floor((secs + off) / step) * step - off
    },
  },
  toMonday: {
    ret: fixed(T('Date')),
    run: (v, a, _r, env) => {
      const d = FUNCTIONS.toDate?.run(v, a, T('Date'), env) as number
      return d - ((d + 3) % 7)
    },
  },
  toStartOfMonth: {
    ret: fixed(T('Date')),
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
      const unit = str(v[0]).toLowerCase().replace(/s$/, '')
      const x = toEpochSeconds(v[1], (a[1] as Arg).type, env.tz)
      const y = toEpochSeconds(v[2], (a[2] as Arg).type, env.tz)
      const sizes: Record<string, number> = { microsecond: 1e-6, millisecond: 1e-3, second: 1, minute: 60, hour: 3600, day: DAY, week: 7 * DAY }
      if (unit === 'month' || unit === 'year' || unit === 'quarter') {
        const cx = civil(x, env.tz)
        const cy = civil(y, env.tz)
        const months = (cy.y - cx.y) * 12 + (cy.m - cx.m)
        return unit === 'month' ? months : unit === 'quarter' ? Math.trunc(months / 3) : cy.y - cx.y
      }
      const size = sizes[unit]
      if (!size) throw new CHError(36, `Function dateDiff does not support '${str(v[0])}' unit`)
      if (size >= 1) return Math.floor((y + tzOffset(y, env.tz)) / size) - Math.floor((x + tzOffset(x, env.tz)) / size)
      return Math.round((y - x) / size)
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
  errorCodeToName: { ret: fixed(T('LowCardinality(String)')), run: (v, _a, _r, env) => env.errorName(toNumber(v[0])) },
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
    off = off > 0 ? off - 1 : off < 0 ? bytes.length + off : 0
    const end = len === undefined ? bytes.length : len >= 0 ? off + len : bytes.length + len
    return new TextDecoder().decode(bytes.slice(Math.max(off, 0), Math.max(end, 0)))
  }),
  substringUTF8: lcString((v) => {
    const s = [...str(v[0])]
    const off = toNumber(v[1])
    const start = off > 0 ? off - 1 : off < 0 ? s.length + off : 0
    const end = v[2] === undefined ? undefined : toNumber(v[2]) >= 0 ? start + toNumber(v[2]) : s.length + toNumber(v[2])
    return s.slice(start, end).join('')
  }),
  left: lcString((v) => str(v[0]).slice(0, toNumber(v[1]))),
  right: lcString((v) => str(v[0]).slice(-toNumber(v[1]))),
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
    ret: fixed(T('Array(Array(String))')),
    run: (v) => [...str(v[0]).matchAll(re2(str(v[1]), true))].map((m) => m.slice(1).map((x) => x ?? '')),
  },
  splitByChar: { ret: fixed(T('Array(String)')), run: (v) => str(v[1]).split(str(v[0])) },
  splitByString: { ret: fixed(T('Array(String)')), run: (v) => (str(v[0]) ? str(v[1]).split(str(v[0])) : [...str(v[1])]) },
  arrayStringConcat: {
    ret: fixed(S),
    run: (v, a, _r, env) => {
      const el = inner(bare((a[0] as Arg).type))
      return (v[0] as unknown[]).map((x) => (typeof x === 'string' ? x : valueText(x, el, env.tz))).join(v[1] === undefined ? '' : str(v[1]))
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
  subtractInterval: {
    args: [2, 2],
    ret: (a) => {
      if (a.length < 2) throw new CHError(42, `Number of arguments for function subtractInterval doesn't match: passed ${a.length}`)
      return (a[0] as Arg).type
    },
    run: (v, a, r, env) => {
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      if (!isTimeLike(xt) || !yt.base.startsWith('Interval')) throw new CHError(43, 'Illegal types of arguments of function subtractInterval')
      return addInterval(Number(toNumber(v[0])), xt, toNumber(v[1]), yt, -1, r, env.tz)
    },
  },
  normalizeQuery: {
    ret: fixed(S),
    run: (v) =>
      str(v[0])
        .replace(/'(?:[^'\\]|\\.)*'/g, '?')
        .replace(/\b\d+(\.\d+)?\b/g, '?')
        .replace(/\(\s*\?(\s*,\s*\?)+\s*\)/g, '(?..)')
        .replace(/\s+/g, ' ')
        .trim(),
  },
  normalizeQueryKeepNames: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function normalizeQueryKeepNames doesn't match: passed 0")
      return S
    },
    run: (v) =>
      str(v[0])
        .replace(/'(?:[^'\\]|\\.)*'/g, '?')
        .replace(/\b\d+(\.\d+)?\b/g, '?')
        .replace(/\(\s*\?(\s*,\s*\?)+\s*\)/g, '(?..)')
        .replace(/\s+/g, ' ')
        .trim(),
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
    ret: (a) => {
      for (const i of [1, 2]) if (!isArray((a[i] as Arg).type)) throw illegal('transform', (a[i] as Arg).type, i + 1)
      if (a.length === 4) return supertype([inner(bare((a[2] as Arg).type)), (a[3] as Arg).type]) ?? (a[3] as Arg).type
      return (a[0] as Arg).type
    },
    run: (v, a, _r, env) => {
      // A Decimal result needs a Decimal (23.3) or an integer narrower than 64 bits to replace; the code depends on the version.
      const x = bare((a[0] as Arg).type)
      if (v.length === 3 && bare(inner(bare((a[2] as Arg).type))).base.startsWith('Decimal') && !x.base.startsWith('Decimal')) {
        const major = Number.parseInt(env.version, 10)
        if (major < 24) throw new CHError(44, 'Illegal type of argument of function transform')
        if (/^U?Int(64|128|256)$/.test(x.base)) throw new CHError(major < 26 ? 36 : 48, 'There is no supertype for the transform arguments')
      }
      const from = v[1] as unknown[]
      const to = v[2] as unknown[]
      const i = from.findIndex((x) => compareValues(x, v[0]) === 0)
      if (i >= 0) return to[i]
      return v.length === 4 ? v[3] : v[0]
    },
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
      const els = tupleElements(t)
      const el = typeof idx === 'number' ? els[idx - 1] : els.find((e) => e.name === idx)
      if (!el) throw new CHError(10, `Tuple doesn't have element ${String(idx)}`)
      return el.type
    },
    run: (v, a) => {
      const els = tupleElements(bare((a[0] as Arg).type))
      const idx = v[1]
      const i = typeof idx === 'number' ? idx - 1 : els.findIndex((e) => e.name === idx)
      return (v[0] as unknown[])[i]
    },
  },
  has: {
    ret: fixed(U8),
    run: (v) => ((v[0] instanceof Map ? [...v[0].keys()] : (v[0] as unknown[])).some((x) => compareValues(x, v[1]) === 0) ? 1 : 0),
  },
  hasAny: { ret: fixed(U8), run: (v) => ((v[0] as unknown[]).some((x) => (v[1] as unknown[]).some((y) => compareValues(x, y) === 0)) ? 1 : 0) },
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
  range: {
    ret: (a) => {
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
  array: { ret: (a) => ({ base: 'Array', args: [supertype(a.map((x) => x.type)) ?? S] }), run: (v) => v, nulls: 'skip' },
  map: {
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
  toTypeName: { ret: fixed(S), run: (_v, a) => typeToString((a[0] as Arg).type), nulls: 'skip' },
  toLowCardinality: { ret: (a) => ({ base: 'LowCardinality', args: [(a[0] as Arg).type] }), run: (v) => v[0] },
  toUUID: { ret: fixed(T('UUID')), run: (v) => str(v[0]) },
  toIPv4: { ret: fixed(T('IPv4')), run: (v) => str(v[0]) },
  IPv4NumToString: {
    ret: fixed(S),
    run: (v) => {
      const n = toNumber(v[0])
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

/**
 * [min, max, array positions] of functions whose result-type rule would crash on a missing or mistyped argument; the check
 * runs first and reports ClickHouse's errors: 42 for the wrong count, 43 for a non-array (a Map for has/arrayElement).
 */
const SHAPE: [string, number, number, number[]?][] = [
  ['abs', 1, 1],
  ['range', 1, 3],
  ['toString', 1, 2],
  ['transform', 3, 4],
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
  def.ret = (a) => {
    if (a.length < lo || a.length > hi) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    for (const i of arrays) {
      const t = a[i]?.type
      if (t && !isArray(t) && !isNothing(t) && !(isMap(t) && (name === 'has' || name === 'arrayElement'))) throw illegal(name, t, i + 1)
    }
    return ret(a)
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
  FUNCTIONS[`toInterval${unit}`] = { ret: fixed(T(`Interval${unit}`)), run: (v) => toNumber(v[0]) }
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
