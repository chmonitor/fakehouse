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
  canBeInsideLowCardinality,
  decimalScale,
  defaultValue,
  dt64Precision,
  enumValues,
  hasInt128,
  hasNullable,
  hasWideInt,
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
  isLowCardinality,
  isMap,
  isNothing,
  isNumber,
  isStringType,
  isTimeLike,
  isTuple,
  isUnsigned,
  makeNullable,
  narrowWide,
  parseType,
  stripLC,
  stripNullable,
  supertype,
  T,
  tupleElements,
  typeTimezone,
  typeToString,
  VariantValue,
  variantAlternatives,
  variantMatch,
  variantOf,
} from '../types'
import { BITMAP_FUNCTIONS } from './fns/bitmap'
import { CONSTANTS_FUNCTIONS } from './fns/constants'
import { CONVERT_FUNCTIONS, ip6Bytes, ip6Text } from './fns/convert'
import { CRYPTO_FUNCTIONS } from './fns/crypto'
import { DATES_FUNCTIONS } from './fns/dates'
import { HASH_FUNCTIONS, hash128to64, normalizedQueryHashText, scalarBytesOf } from './fns/hash'
import { MATH_FUNCTIONS } from './fns/math'
import { checkPaths, MISC_FUNCTIONS } from './fns/misc'
import { OBFUSCATE_FUNCTIONS } from './fns/obfuscate'
import { POLYGON_FUNCTIONS } from './fns/polygon'
import { S2_FUNCTIONS } from './fns/s2'
import { crc32c, SHINGLE_FUNCTIONS } from './fns/shingle'
import { SIMILARITY_FUNCTIONS } from './fns/similarity'
import { SPARSE_GRAMS_FUNCTIONS } from './fns/sparse-grams'
import { groupsOf, normalizeQueryText, TEXT_FUNCTIONS } from './fns/text'
import { bytesString, floatText, stringBytes, valueText } from './text'
import {
  checkDecimalOperand,
  civil,
  compareValues,
  constantStringToNumber,
  DAY,
  DateTime64Value,
  DecimalValue,
  decimalOperand,
  decimalParts,
  dt64Convert,
  dt64Ticks,
  floorDivBig,
  isDynamicValue,
  parseDate,
  parseDateTime,
  parseDateTime64Text,
  rescaleBig,
  roundDecimal,
  textTicks,
  timeTicks,
  toEpochSeconds,
  toNumber,
  truthy,
  tzOffset,
  valueKey,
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
  /** ret and run see Nullable wrappers instead of the stripped argument types. */
  seesNullable?: boolean
  /** Result type for a NULL argument, for functions that do not propagate Nothing (toBool(NULL) is Nullable(Bool)). */
  nothing?: CHType
  /** A Nullable argument does not make the result Nullable (errorCodeToName(toNullable(7)) is String). */
  nonNullable?: boolean
  /** A Nullable argument makes the result Nullable, and a result that cannot be is error 43 (the JSONExtract family). */
  strictNullable?: boolean
  /** Result is LowCardinality when every non-constant argument is. */
  lc?: boolean
  /** The result depends only on the argument types: with fixed-size types it is a constant. */
  constTypes?: boolean
  /** Runs once over a whole block's argument columns and returns one value for every row. */
  block?: (cols: unknown[][], a: Arg[], ret: CHType, env: Env) => unknown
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

/** Jaro similarity over sequences (code points for strings). */
function jaro(a: unknown[], b: unknown[]): number {
  if (!a.length && !b.length) return 1
  if (!a.length || !b.length) return 0
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1)
  const bm = new Array(b.length).fill(false)
  const am = new Array(a.length).fill(false)
  let m = 0
  for (let i = 0; i < a.length; i++) {
    const lo = Math.max(0, i - range)
    const hi = Math.min(i + range, b.length - 1)
    for (let j = lo; j <= hi; j++)
      if (!bm[j] && a[i] === b[j]) {
        am[i] = bm[j] = true
        m++
        break
      }
  }
  if (!m) return 0
  let t = 0
  let k = 0
  for (let i = 0; i < a.length; i++)
    if (am[i]) {
      while (!bm[k]) k++
      if (a[i] !== b[k]) t++
      k++
    }
  return (m / a.length + m / b.length + (m - t / 2) / m) / 3
}

function jaroWinkler(a: unknown[], b: unknown[]): number {
  const j = jaro(a, b)
  let prefix = 0
  while (prefix < 4 && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  return j + prefix * 0.1 * (1 - j)
}

/** Unrestricted Damerau-Levenshtein distance (adjacent transposition counts as one edit). */
function damerau(a: unknown[], b: unknown[]): number {
  const maxdist = a.length + b.length
  const d: number[][] = Array.from({ length: a.length + 2 }, () => new Array<number>(b.length + 2).fill(0))
  d[0]![0] = maxdist
  for (let i = 0; i <= a.length; i++) {
    d[i + 1]![0] = maxdist
    d[i + 1]![1] = i
  }
  for (let j = 0; j <= b.length; j++) {
    d[0]![j + 1] = maxdist
    d[1]![j + 1] = j
  }
  const last = new Map<unknown, number>()
  for (let i = 1; i <= a.length; i++) {
    let db = 0
    for (let j = 1; j <= b.length; j++) {
      const k = last.get(b[j - 1]) ?? 0
      const l = db
      let cost = 1
      if (a[i - 1] === b[j - 1]) {
        cost = 0
        db = j
      }
      d[i + 1]![j + 1] = Math.min(
        (d[i]![j] as number) + cost,
        (d[i + 1]![j] as number) + 1,
        (d[i]![j + 1] as number) + 1,
        (d[k]![l] as number) + (i - k - 1) + 1 + (j - l - 1)
      )
    }
    last.set(a[i - 1], i)
  }
  return d[a.length + 1]![b.length + 1] as number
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
  if (t.name) return t.name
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
  // Bool is stored as UInt8, so negating it widens to Int16 like any other unsigned byte.
  if (b.base === 'Bool') return T('Int16')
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
  // IPv4 is a UInt32 domain: arithmetic sees the number.
  if (x.base === 'IPv4' || y.base === 'IPv4') return arithmeticType(op, x.base === 'IPv4' ? T('UInt32') : x, y.base === 'IPv4' ? T('UInt32') : y, major)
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
    if (op === 'minus' && isTimeLike(x) && isTimeLike(y)) {
      // Subtracting a DateTime64 is only allowed from 25.8; before that it is an illegal type.
      if (!(isDate(x) && isDate(y)) && (isDateTime64(x) || isDateTime64(y))) {
        if (major < 25) throw illegal(op, b, 2)
        // A DateTime64 difference keeps its sub-second digits as a Decimal(18, scale).
        const scale = Math.max(isDateTime64(x) ? dt64Precision(x) : 0, isDateTime64(y) ? dt64Precision(y) : 0)
        return T(`Decimal(18, ${scale})`)
      }
      return T('Int32')
    }
    if (isIv(x) && isIv(y) && x.base === y.base) return x
    if (isIv(x) && isIv(y)) return { base: 'Tuple', args: [x, y] }
  }
  if (op === 'multiply' && (isIv(x) || isIv(y))) return isIv(x) ? x : y
  if (isArray(x) || isArray(y)) {
    // Array arithmetic is element-wise; a scalar broadcasts over the array.
    return { base: 'Array', args: [arithmeticType(op, isArray(x) ? inner(x) : x, isArray(y) ? inner(y) : y, major)] }
  }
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
      // A float operand makes the result signed; the width still comes from the first argument
      // (intDiv(1, 0.3) is Int8, intDiv(1., 0.3) is Int64).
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
/** Short unit spellings dateDiff accepts (case matters: M is month, m is minute). */
const SHORT_DATE_UNITS: Record<string, string> = {
  ns: 'nanosecond',
  us: 'microsecond',
  ms: 'millisecond',
  s: 'second',
  m: 'minute',
  h: 'hour',
  d: 'day',
  w: 'week',
  M: 'month',
  q: 'quarter',
  y: 'year',
}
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

function addInterval(v: unknown, vt: CHType, n: unknown, it: CHType, sign: number, rt: CHType, tz: string): unknown {
  const unit = bare(it).base
  const isDays = isDate(vt)
  // DateTime64 works in exact ticks: an interval of nanoseconds is not a double.
  if (bare(rt).base === 'DateTime64') {
    const p = dt64Precision(rt)
    const scale = 10n ** BigInt(p)
    const ticks = dt64Ticks(v, p)
    const count = BigInt(typeof n === 'bigint' ? n : Math.trunc(toNumber(n))) * BigInt(sign)
    if (unit === 'IntervalMonth' || unit === 'IntervalQuarter' || unit === 'IntervalYear') {
      const months = Number(count) * (unit === 'IntervalYear' ? 12 : unit === 'IntervalQuarter' ? 3 : 1)
      const s = Number(floorDivBig(ticks, scale))
      const frac = ticks - BigInt(s) * scale
      const c = civil(s, tz)
      const d = new Date(Date.UTC(c.y, c.m - 1 + months, 1))
      const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
      const local = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), Math.min(c.d, lastDay), c.h, c.mi, c.s) / 1000
      return new DateTime64Value(BigInt(local - tzOffset(local, tz)) * scale + frac, p)
    }
    const secs = intervalSeconds(it)
    const add = secs < 1 ? count * BigInt(Math.round(secs * 10 ** p)) : count * BigInt(secs) * scale
    return new DateTime64Value(ticks + add, p)
  }
  const num = Number(v)
  const count = Number(n)
  if (unit === 'IntervalMonth' || unit === 'IntervalQuarter' || unit === 'IntervalYear') {
    const months = count * sign * (unit === 'IntervalYear' ? 12 : unit === 'IntervalQuarter' ? 3 : 1)
    const secs = isDays ? num * DAY : num
    const c = civil(secs, isDays ? 'UTC' : tz)
    const d = new Date(Date.UTC(c.y, c.m - 1 + months, 1))
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    // civil() drops sub-second ticks; keep them so DateTime64 keeps its fraction.
    const out = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), Math.min(c.d, lastDay), c.h, c.mi, c.s) / 1000 + (secs - Math.floor(secs))
    return isDays && isDate(rt) ? Math.floor(out / DAY) : out - (isDays ? 0 : tzOffset(out, tz))
  }
  if (isDays && isDate(rt)) return num + (count * sign * intervalSeconds(it)) / DAY
  const base = isDays ? num * DAY : num
  return base + count * sign * intervalSeconds(it)
}

/**
 * Exact Decimal arithmetic on scaled integers. Returns undefined when the case
 * is better left to the generic numeric path (float result, division by zero).
 */
function decimalArith(op: string, x: unknown, xt: CHType, y: unknown, yt: CHType, ret: CHType): unknown {
  const dx = decimalParts(x, decimalScale(xt))
  const dy = decimalParts(y, decimalScale(yt))
  if (op === 'plus' || op === 'minus') {
    if (!isDecimal(ret)) return undefined
    const s = decimalScale(ret)
    const [a, b] = [rescaleBig(dx.n, dx.scale, s), rescaleBig(dy.n, dy.scale, s)]
    return new DecimalValue(op === 'plus' ? a + b : a - b, s)
  }
  if (op === 'multiply') {
    if (!isDecimal(ret)) return undefined
    const s = decimalScale(ret)
    return new DecimalValue(rescaleBig(dx.n * dy.n, dx.scale + dy.scale, s), s)
  }
  if (op === 'divide') {
    if (!isDecimal(ret) || dy.n === 0n) return undefined
    const s = decimalScale(ret)
    // (nx / 10^sx) / (ny / 10^sy) at scale s is nx * 10^(sy + s - sx) / ny, truncated.
    const e = dy.scale + s - dx.scale
    const num = e >= 0 ? dx.n * 10n ** BigInt(e) : dx.n
    const den = e >= 0 ? dy.n : dy.n * 10n ** BigInt(-e)
    return new DecimalValue(num / den, s)
  }
  if (op === 'modulo') {
    if (!isDecimal(ret) || dy.n === 0n) return undefined
    const s = decimalScale(ret)
    const [a, b] = [rescaleBig(dx.n, dx.scale, s), rescaleBig(dy.n, dy.scale, s)]
    return new DecimalValue(a % b, s)
  }
  if (op === 'intDiv' && isInt(ret)) {
    if (dy.n === 0n) return undefined
    // A float operand joins the decimal's scale before the division (4.9 / 2.2, not 4 / 2.2).
    const s = Math.max(dx.scale, dy.scale)
    return wrapBig(rescaleBig(dx.n, dx.scale, s) / rescaleBig(dy.n, dy.scale, s), ret)
  }
  return undefined
}

function arithOne(op: string, x: unknown, xt: CHType, y: unknown, yt: CHType, ret: CHType, env: Env, a: Arg[]): unknown {
  if (x === null || y === null) return null
  // IPv4 values are dotted text but count as the UInt32 they hold.
  if (xt.base === 'IPv4') {
    x = toEpochSeconds(x, xt)
    xt = T('UInt32')
  }
  if (yt.base === 'IPv4') {
    y = toEpochSeconds(y, yt)
    yt = T('UInt32')
  }
  if (op === 'plus' || op === 'minus') {
    if (isTimeLike(xt) && yt.base.startsWith('Interval')) return addInterval(x, xt, y, yt, op === 'plus' ? 1 : -1, ret, env.tz)
    if (isTimeLike(yt) && xt.base.startsWith('Interval')) return addInterval(y, yt, x, xt, 1, ret, env.tz)
    // A string operand reads as DateTime64(3) from 24.1 on.
    if (Number.parseInt(env.version, 10) >= 24) {
      const strT = T('DateTime64(3)')
      const textVal = (text: unknown) => {
        const p = dt64Precision(ret)
        return new DateTime64Value(textTicks(String(text), env.tz, Number.parseInt(env.version, 10), env.now, p), p)
      }
      if (isStringType(xt) && yt.base.startsWith('Interval')) return addInterval(textVal(x), strT, y, yt, op === 'plus' ? 1 : -1, ret, env.tz)
      if (op === 'plus' && isStringType(yt) && xt.base.startsWith('Interval')) return addInterval(textVal(y), strT, x, xt, 1, ret, env.tz)
    }
    if (isTimeLike(xt) && isInt(yt)) return Number(x) + (op === 'plus' ? 1 : -1) * toNumber(y)
    if (op === 'minus' && isTimeLike(xt) && isTimeLike(yt)) {
      const d = toNumber(x) - toNumber(y)
      if (!isDecimal(ret)) return d
      // Decimal(18, scale) holds at most 18 digits: a difference of two far-apart DateTimes overflows.
      const scale = decimalScale(ret)
      const ticks = Math.round(d * 10 ** scale)
      if (Math.abs(ticks) > 10 ** 18 - 1) throw new CHError(407, 'Decimal value is out of range')
      return ticks / 10 ** scale
    }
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
  // intDiv on integers is exact too, and checks the minimal-signed-number overflow.
  if (op === 'intDiv' && isInt(ret) && isIntegral(x) && isIntegral(y)) {
    const bx = BigInt(x as number | bigint)
    const by = BigInt(y as number | bigint)
    if (by === 0n) throw new CHError(153, 'Division by zero')
    const xt = bare((a[0] as Arg).type)
    if (isInt(xt) && !isUnsigned(xt)) {
      const bits = INT_BITS[xt.base] ?? 64
      if (bx === -(1n << BigInt(bits - 1)) && BigInt.asIntN(bits, by) === -1n) throw new CHError(153, 'Division of minimal signed number by minus one')
    }
    return wrapBig(bx / by, ret)
  }
  if (isDecimal(xt) || isDecimal(yt)) {
    const exact = decimalArith(op, x, xt, y, yt, ret)
    if (exact !== undefined) return exact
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
      {
        const t = Math.trunc(p / q)
        // The float quotient is narrowed back to the integer result type; a NaN or an
        // out-of-range value (UInt64 max / 1.) is an illegal division, not a wrap.
        if (isInt(ret)) {
          const b = INT_BITS[bare(ret).base] ?? 64
          const lim = 2 ** (isUnsigned(ret) ? b : b - 1)
          if (!Number.isFinite(t) || t >= lim || t < (isUnsigned(ret) ? 0 : -lim)) throw new CHError(153, 'Division overflow')
        }
        return t
      }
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
      // From 26 the four tuple arithmetic functions report an unsupported method for no arguments;
      // their *ByNumber variants keep the arity error.
      if (!a.length && major >= 26 && /^tuple(Plus|Minus|Multiply|Divide)$/.test(fn)) throw new CHError(35, `Unsupported method for function ${fn}`)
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
      return addInterval(v[0], xt, v[1], yt, sign, r, env.tz)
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
        cur = addInterval(cur, curT, ys[i], et, sign, nt, env.tz)
        curT = nt
      })
      return cur
    },
  }
}

function arith(op: string): ScalarDef {
  return {
    ret: (a, env) => {
      // intDiv takes numbers only: a date or time argument is an illegal type.
      if (op === 'intDiv') {
        const bad = a.find((x) => isTimeLike(x.type))
        if (bad) throw illegal('intDiv', bad.type, a.indexOf(bad) + 1)
      }
      return arithmeticType(op, a[0]?.type as CHType, a[1]?.type as CHType, Number.parseInt(env?.version ?? '', 10))
    },
    run: (v, a, ret, env) => {
      const xt = bare((a[0] as Arg).type)
      const yt = bare((a[1] as Arg).type)
      const isTup = (t: CHType) => t.base === 'Tuple'
      if (isArray(xt) || isArray(yt)) {
        const xs = isArray(xt) ? (v[0] as unknown[]) : null
        const ys = isArray(yt) ? (v[1] as unknown[]) : null
        const ex = isArray(xt) ? inner(xt) : xt
        const ey = isArray(yt) ? inner(yt) : yt
        const er = bare(ret).base === 'Array' ? inner(ret) : ret
        const n = (xs ?? ys)!.length
        return Array.from({ length: n }, (_, i) => arithOne(op, xs ? xs[i] : v[0], bare(ex), ys ? ys[i] : v[1], bare(ey), er, env, a))
      }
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
            cur = addInterval(cur, curT, xs![i], et, op === 'plus' ? 1 : -1, nt, env.tz)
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
            cur = addInterval(cur, curT, ys![i], et, op === 'plus' ? 1 : -1, nt, env.tz)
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

/** Add integer values exactly and wrap to a type's width, like the server's 64-bit accumulator. */
export function sumWrap(values: Iterable<unknown>, t: CHType): number | bigint {
  let s = 0n
  for (const x of values) s += typeof x === 'bigint' ? x : BigInt(Math.trunc(toNumber(x)))
  return wrapBig(s, t)
}

const isIntegral = (v: unknown) => typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))

/** Decimal digits of the largest value of an integer type. */
const intMaxDigits = (t: CHType): number => {
  const b = INT_BITS[bare(t).base] ?? 64
  return String(isUnsigned(t) ? 2 ** b - 1 : 2 ** (b - 1) - 1).length
}

export function wrapInt(r: number, t: CHType): number | bigint {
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
  // A Dynamic value compares as the type it holds.
  if (isDynamicValue(a)) return comparable(a.value, a.type, b, bt, tz, version)
  if (isDynamicValue(b)) return comparable(a, at, b.value, b.type, tz, version)
  // Two intervals: 23.x compares the raw counts, 24.x rejects differing units, 25.x on compares
  // in a shared unit (nanoseconds for fixed-length ones, months for calendar ones).
  const ia = bare(at).base
  const ib = bare(bt).base
  if (isDecimal(at) && isInt(bt)) checkDecimalOperand(at, b)
  else if (isDecimal(bt) && isInt(at)) checkDecimalOperand(bt, a)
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
  // A Date beside a DateTime is midnight in the DateTime's time zone, not the session's.
  if (isTimeLike(at) && isTimeLike(bt) && isDate(at) !== isDate(bt)) {
    const zone = isDate(at) ? (typeTimezone(bt) ?? tz) : (typeTimezone(at) ?? tz)
    return [toEpochSeconds(a, at, zone), toEpochSeconds(b, bt, zone)]
  }
  // IPv4 compares with IPv6 as its IPv4-mapped address (::ffff:a.b.c.d); before 24.1 the types do not mix.
  if ((ia === 'IPv4' && ib === 'IPv6') || (ia === 'IPv6' && ib === 'IPv4')) {
    if (version && Number.parseInt(version, 10) < 24) throw new CHError(43, `Illegal types ${typeToString(at)}, ${typeToString(bt)} for comparison`)
    const [x, y] = ia === 'IPv4' ? [a, b] : [b, a]
    const xb = ip6Bytes(String(x))
    const yb = ip6Bytes(String(y))
    if (xb && yb) return [xb, yb]
  }
  if (typeof a === 'boolean') a = a ? 1 : 0
  if (typeof b === 'boolean') b = b ? 1 : 0
  // FixedString values are stored without their trailing NULs; the server compares the padded bytes.
  if (typeof a === 'string' && typeof b === 'string') {
    const width = (t: CHType): number => (bare(t).base === 'FixedString' ? Number((bare(t).args[0] as { lit: string }).lit) : 0)
    const w = Math.max(width(at), width(bt))
    if (w) {
      a = (a as string).padEnd(w, '\0')
      b = (b as string).padEnd(w, '\0')
    }
  }
  // A Bool beside a string reads the string as a Bool ('true'/'1'), not as a number.
  if (ia === 'Bool' && typeof b === 'string') return [a as number, /^(true|1)$/i.test(b.trim()) ? 1 : 0]
  if (ib === 'Bool' && typeof a === 'string') return [/^(true|1)$/i.test(a.trim()) ? 1 : 0, b as number]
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

/** A comparison of these types is NULL-able: a Nullable argument, a Dynamic (it may hold NULL), or a Tuple holding one. */
function cmpNullable(t: CHType): boolean {
  const b = bare(t)
  return hasNullable(t) || b.base === 'Dynamic' || (b.base === 'Tuple' && tupleElements(b).some((e) => cmpNullable(e.type)))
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
    ret: (a, env) => {
      const ta = bare((a[0] as Arg).type)
      const tb = bare((a[1] as Arg).type)
      // Before 24 a Bool does not compare with a string at all.
      if (Number.parseInt(env?.version ?? '', 10) < 24 && ((ta.base === 'Bool' && isStringType(tb)) || (tb.base === 'Bool' && isStringType(ta))))
        throw new CHError(53, `Cannot compare ${typeToString(ta)} with ${typeToString(tb)}`)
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
      // A DateTime64 compares with a string only when the string is constant.
      const strIdx = isStringType(ta) ? 0 : isStringType(tb) ? 1 : -1
      if (strIdx >= 0 && !(a[strIdx] as Arg).konst && (isDateTime64(ta) || isDateTime64(tb)))
        throw new CHError(43, `Illegal types ${typeToString(ta)}, ${typeToString(tb)} for comparison`)
      let x = v[0]
      let y = v[1]
      // A constant string beside a number reads as that number's type.
      const numStr = isInt(ta) || isFloat(ta) ? (isStringType(tb) ? 1 : -1) : isStringType(ta) && (isInt(tb) || isFloat(tb)) ? 0 : -1
      if (numStr >= 0 && (a[numStr] as Arg).konst) {
        const n = constantStringToNumber(String(numStr === 0 ? x : y), numStr === 0 ? tb : ta)
        if (numStr === 0) x = n
        else y = n
      }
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

/** Number() plus ClickHouse's spellings of the special values (any case, optional sign). */
function floatFrom(x: unknown): number {
  if (typeof x !== 'string') return toNumber(x)
  const t = x.trim().toLowerCase()
  if (/^[+-]?(inf|infinity)$/.test(t)) return t.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY
  if (/^[+-]?nan$/.test(t)) return Number.NaN
  return Number(x)
}

/** startsWith/endsWith: two strings, or an array and its prefix/suffix of elements. */
function arrayStarts(hay: unknown, needle: unknown, dir: 'starts' | 'ends'): boolean {
  if (!Array.isArray(hay)) return dir === 'starts' ? str(hay).startsWith(str(needle)) : str(hay).endsWith(str(needle))
  const h = hay as unknown[]
  const n = (Array.isArray(needle) ? needle : [needle]) as unknown[]
  if (n.length > h.length) return false
  const cut = dir === 'starts' ? h.slice(0, n.length) : h.slice(h.length - n.length)
  return n.every((x, i) => valueKey(x) === valueKey(cut[i]))
}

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

/** True when the string's bytes form valid UTF-8 (our strings keep one byte per code unit). */
function validUtf8Bytes(s: string): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff))
    return true
  } catch {
    return false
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

/** 23.3 compiles a LIKE pattern as a UTF-8 regexp, so an invalid one fails there. */
function likeRegex(pattern: string, flags: string, env: Env): RegExp {
  if (Number.parseInt(env.version, 10) < 24 && !validUtf8Bytes(pattern))
    throw new CHError(427, `Cannot compile regexp: invalid UTF-8 sequence in pattern ${pattern}`)
  return likeToRegex(pattern, flags)
}

function compileLike(pattern: string, flags: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string
    // The server only treats a backslash as an escape before %, _ or another backslash.
    if (c === '\\' && i + 1 >= pattern.length) throw new CHError(25, 'Cannot parse escape sequence at the end of LIKE pattern')
    if (c === '\\' && /[%_\\]/.test(pattern[i + 1] ?? '')) {
      re += `\\${pattern[++i]}`
    } else if (c === '%') re += '[\\s\\S]*'
    else if (c === '_') re += '[\\s\\S]'
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, flags)
}

const reCache = new Map<string, RegExp>()
/** RE2 pattern → JS RegExp (handles the inline flags RE2 allows). */
/** Letter escapes RE2 accepts; any other escaped letter is a compile error (427) on the server. */
const RE2_LETTER_ESCAPES = new Set('abBdDsSwWfnrtvAzZCpPxXuUQE'.split(''))

function checkRe2(pattern: string): void {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== '\\') continue
    const c = pattern[++i]
    if (c !== undefined && /[a-zA-Z]/.test(c) && !RE2_LETTER_ESCAPES.has(c)) throw new CHError(427, `Cannot compile regexp: invalid escape sequence \\${c}`)
  }
}

export function re2(pattern: string, global = false): RegExp {
  const key = `${global}:${pattern}`
  let r = reCache.get(key)
  if (!r) {
    checkRe2(pattern)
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
  const fn = (...m: unknown[]) => {
    // The callback gets the match, its groups, the offset and the input: a reference past the groups is an error.
    const groups = m.length - 3
    return repl.replace(/\\(\d)/g, (_x, d: string) => {
      if (Number(d) > groups) throw new CHError(36, `Invalid group number ${d} in replacement string`)
      return str(m[Number(d)])
    })
  }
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
    run: (v, a, ret, env) => {
      const x = v[0]
      const at = bare((a[0] as Arg).type)
      // An IPv4 address converts as the UInt32 it is stored as.
      if (at.base === 'IPv4') return wrapInt(typeof x === 'string' ? x.split('.').reduce((s, p) => s * 256 + Number(p), 0) : toNumber(x), t)
      // Only UInt128 converts from UUID, from 24.8 on.
      if (at.base === 'UUID') {
        if (name === 'UInt128' && Number.parseInt(env.version, 10) >= 24) return narrow(BigInt.asUintN(128, BigInt(`0x${String(x).replace(/-/g, '')}`)))
        throw new CHError(48, 'Conversion from UUID is not supported')
      }
      // A Nullable argument turns a failed conversion into NULL instead of an error.
      const nullable = hasNullable(ret)
      const fail = (): unknown => {
        if (mode === 'zero') return 0
        if (mode === 'null') return null
        if (nullable) return null
        throw new CHError(6, `Cannot parse string '${String(x)}' as ${name}`)
      }
      let n: number
      if (isDecimal(at)) {
        // A Decimal converts by its integer part, which must fit the target.
        const scale = decimalScale(at)
        const ip = decimalOperand(x, scale) / 10n ** BigInt(scale)
        const bits = INT_BITS[t.base] as number
        const lo = isUnsigned(t) ? 0n : -(2n ** BigInt(bits - 1))
        const hi = isUnsigned(t) ? 2n ** BigInt(bits) - 1n : 2n ** BigInt(bits - 1) - 1n
        if (ip < lo || ip > hi) {
          if (mode === 'zero') return 0
          if (mode === 'null') return null
          if (nullable) return null
          throw new CHError(407, 'Decimal value is out of range')
        }
        return narrow(ip)
      }
      if (typeof x === 'bigint') return wrapBig(x, t)
      if (typeof x === 'string' && at.base.startsWith('Enum')) n = enumValues(at).get(x) ?? 0
      else if (typeof x === 'string') {
        const s = x.trim()
        if (!/^[+-]?\d+$/.test(s)) {
          // A broken leading sign is CANNOT_PARSE_NUMBER; other junk is CANNOT_PARSE_TEXT.
          if (!nullable && mode === 'throw' && /^[+-]/.test(s) && !/^[+-]?[0-9]/.test(s)) throw new CHError(72, `Cannot parse number '${x}'`)
          return fail()
        }
        const b = BigInt(s)
        const bits = INT_BITS[t.base] as number
        const lo = isUnsigned(t) ? 0n : -(2n ** BigInt(bits - 1))
        const hi = isUnsigned(t) ? 2n ** BigInt(bits) - 1n : 2n ** BigInt(bits - 1) - 1n
        if (b < lo || b > hi) return fail()
        return narrow(b)
      } else if (isDate(at)) n = Number(x)
      else n = toNumber(x)
      if (!Number.isFinite(n)) {
        if (mode === 'null') return null
        if (mode === 'zero') return 0
        if (nullable) return null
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
    run: (v, _a, r) => {
      const el = inner(bare(r))
      if (isInt(el) || el.base === 'Bool' || el.base.startsWith('Enum')) {
        const bits = INT_BITS[el.base] ?? 64
        let exact = 0n
        return (v[0] as unknown[]).map((x) => {
          exact += typeof x === 'bigint' ? x : BigInt(Math.trunc(toNumber(x)))
          let w = isUnsigned(el) ? BigInt.asUintN(bits, exact) : BigInt.asIntN(bits, exact)
          // A negative running total restarts the sum at zero.
          if (nonNeg && w < 0n) {
            exact = 0n
            w = 0n
          }
          return narrow(w)
        })
      }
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
    // The result is below the divisor, so it takes the divisor's width, unsigned (it is never negative).
    return intType(false, INT_BITS[y.base] ?? 8)
  }
  const mod = (x: number, y: number) => ((x % y) + Math.abs(y)) % Math.abs(y)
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
const leastGreatestType = (a: Arg[], env?: Env, least = true): CHType => {
  // Before 25.x a NULL argument made the whole call Nullable(Nothing).
  if (Number.parseInt(env?.version ?? '', 10) < 25 && a.some((x) => bare(x.type).base === 'Nothing')) return T('Nullable(Nothing)')
  const types = a.map((x) => x.type)
  const real = types.filter((t) => bare(t).base !== 'Nothing' && !(isArray(t) && inner(t).base === 'Nothing'))
  // A Float cannot represent a 64-bit integer exactly, so the pair is rejected.
  for (let i = 0; i < real.length; i++)
    for (let j = i + 1; j < real.length; j++) {
      const [x, y] = [bare(real[i] as CHType), bare(real[j] as CHType)]
      const bad = (isFloat(x) && isInt(y) && (INT_BITS[y.base] ?? 0) === 64) || (isFloat(y) && isInt(x) && (INT_BITS[x.base] ?? 0) === 64)
      // 256-bit signed and unsigned have no common supertype: there is no wider signed type.
      const wideMix = isInt(x) && isInt(y) && isUnsigned(x) !== isUnsigned(y) && Math.max(INT_BITS[x.base] ?? 0, INT_BITS[y.base] ?? 0) === 256
      if (bad || wideMix)
        throw new CHError(
          43,
          `Illegal types ${typeToString(real[i] as CHType)} and ${typeToString(real[j] as CHType)} of arguments of function ${least ? 'least' : 'greatest'}`
        )
    }
  let st = supertype(real.length ? real : types) ?? (a[0] as Arg).type
  // A signed/unsigned 64-bit mix would promote to Int128, but the server returns the type of the
  // argument that actually wins: least(1::UInt64, -1::Int64) is Int64, greatest is UInt64. An
  // Int8 mixed with UInt64 stays Int128, so only an all-64-bit argument list narrows.
  if (bare(st).base === 'Int128' && real.length > 1 && real.every((t) => /^U?Int64$/.test(bare(t).base)) && a.every((x) => x.konst)) {
    let win = 0
    for (let i = 1; i < a.length; i++) {
      const c = compareValues((a[win] as Arg).value, (a[i] as Arg).value)
      if (!(least ? c < 0 : c > 0)) win = i
    }
    st = (a[win] as Arg).type
  }
  return types.some((t) => hasNullable(t) || bare(t).base === 'Nothing') && !hasNullable(st) ? makeNullable(st) : st
}
/** A least/greatest fold; a false comparison (NULL, NaN) keeps the later argument, as the server does. */
const leastGreatest = (least: boolean): ScalarDef => ({
  ret: (a, env) => leastGreatestType(a, env, least),
  run: (v, a, _r, env) => {
    if (!v.length) throw new CHError(42, `Function ${least ? 'least' : 'greatest'} cannot be called without arguments`)
    const legacy = Number.parseInt(env.version, 10) < 25
    if (legacy) {
      if (a.some((x) => bare(x.type).base === 'Nothing')) return null
      return v.reduce((m, x) => (m === null ? x : x === null ? m : (least ? compareValues(m, x) < 0 : compareValues(m, x) > 0) ? m : x))
    }
    // Since 25.0 a NULL element loses against any value, whichever function compares (the
    // direction hint flips with it), and a tie keeps the earlier argument.
    const dir = least ? 1 : -1
    const cmp = (x: unknown, y: unknown): number => {
      const xn = x === null || x === undefined
      const yn = y === null || y === undefined
      if (xn || yn) return xn && yn ? 0 : xn ? dir : -dir
      if (Array.isArray(x) && Array.isArray(y)) {
        for (let i = 0; i < Math.min(x.length, y.length); i++) {
          const c = cmp(x[i], y[i])
          if (c) return c
        }
        return Math.sign(x.length - y.length)
      }
      if (x instanceof Map && y instanceof Map) {
        const [ex, ey] = [[...x], [...y]]
        for (let i = 0; i < Math.min(ex.length, ey.length); i++) {
          const c =
            cmp((ex[i] as [unknown, unknown])[0], (ey[i] as [unknown, unknown])[0]) || cmp((ex[i] as [unknown, unknown])[1], (ey[i] as [unknown, unknown])[1])
          if (c) return c
        }
        return Math.sign(ex.length - ey.length)
      }
      return compareValues(x, y)
    }
    let best = v[0]
    for (let i = 1; i < v.length; i++) if (dir * cmp(v[i], best) < 0) best = v[i]
    return best
  },
  nulls: 'skip',
})

/** 10^d, rejecting precisions whose scale does not fit a Float64 (the server raises code 69). */
const pow10 = (d: number): number => {
  if (d > 308 || d < -308) throw new CHError(69, `Precision ${d} is out of bounds`)
  return 10 ** d
}

const intValue = (x: unknown): bigint => (typeof x === 'bigint' ? x : BigInt(Math.trunc(Number(x))))

/** NULL is a value: two NULLs are equal, a NULL and anything else are not. */
const nullSafeEqual = (x: unknown, y: unknown): boolean =>
  x === null || x === undefined ? y === null || y === undefined : y !== null && y !== undefined && compareValues(x, y) === 0

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

/** BIP-173 checksum residue over the HRP-expanded values and the 5-bit data words. */
function bech32Polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  let chk = 1
  for (const v of values) {
    const top = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i] as number
  }
  return chk >>> 0
}

const bech32Expand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)]

/** Regroup bits the way segwit_addr does; without padding, leftover bits must be zero. */
function convertBits(data: number[], from: number, to: number, pad: boolean): number[] | null {
  let acc = 0
  let bits = 0
  const maxv = (1 << to) - 1
  const out: number[] = []
  for (const value of data) {
    acc = ((acc << from) | value) & ((1 << (from + to - 1)) - 1)
    bits += from
    while (bits >= to) {
      bits -= to
      out.push((acc >> bits) & maxv)
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & maxv)
  } else if (bits >= from || (acc << (to - bits)) & maxv) return null
  return out
}

function bech32EncodeText(hrp: string, data: number[], encoding: 'bech32' | 'bech32m'): string {
  if (!hrp.length || hrp.length > 83) return ''
  const residue = bech32Polymod([...bech32Expand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ (encoding === 'bech32' ? 1 : 0x2bc830a3)
  const words = [...data, ...[5, 4, 3, 2, 1, 0].map((i) => (residue >>> (5 * i)) & 31)]
  return `${hrp}1${words.map((w) => BECH32[w]).join('')}`
}

function bech32DecodeText(s: string): { hrp: string; data: number[] } | null {
  if (s.length > 90 || (s !== s.toLowerCase() && s !== s.toUpperCase())) return null
  const text = s.toLowerCase()
  const sep = text.lastIndexOf('1')
  if (sep < 1 || sep + 7 > text.length) return null
  const hrp = text.slice(0, sep)
  const data: number[] = []
  for (const c of text.slice(sep + 1)) {
    const i = BECH32.indexOf(c)
    if (i < 0) return null
    data.push(i)
  }
  const residue = bech32Polymod([...bech32Expand(hrp), ...data])
  if (residue !== 1 && residue !== 0x2bc830a3) return null
  return { hrp, data: data.slice(0, -6) }
}

const toBig = (x: unknown): bigint => (typeof x === 'bigint' ? x : BigInt(Math.trunc(toNumber(x))))

/** Result type of a one-argument function, rejecting any other count. */
const oneNum =
  (ret: CHType = U64): ScalarDef['ret'] =>
  (a) => {
    if (a.length !== 1) throw new CHError(42, `Number of arguments doesn't match: passed ${a.length}`)
    return ret
  }

/** Time zone of a time value: a Date has none, else the type's zone, else the session's. */
const tzOf = (a: Arg[], env: Env) => (isDate((a[0] as Arg).type) ? 'UTC' : (typeTimezone((a[0] as Arg).type) ?? env.tz))
const epochOf = (x: unknown, a: Arg[], env: Env) => toEpochSeconds(x, (a[0] as Arg).type, tzOf(a, env))

const icebergPart = (unit: number): ScalarDef => ({
  ret: oneNum(T('Int32')),
  run: (v, a, _r, env) => Math.floor(epochOf(v[0], a, env) / unit),
})

const sortedMap = (reverse: boolean): ScalarDef => ({
  ret: (a) => {
    if (!a.length) throw new CHError(42, `Number of arguments for function ${reverse ? 'mapReverseSort' : 'mapSort'} doesn't match: passed 0`)
    return (a[0] as Arg).type
  },
  run: (v) => new Map([...(v[0] as Map<unknown, unknown>)].sort((x, y) => (reverse ? -1 : 1) * compareValues(x[0], y[0]))),
})

const zeroArg = (d: ScalarDef, code: number | ((env?: Env) => number)): ScalarDef => ({
  ...d,
  ret: (a, env) => {
    if (!a.length) throw new CHError(typeof code === 'number' ? code : code(env), "Number of arguments doesn't match: passed 0")
    return d.ret(a, env)
  },
})

const snowflakeFrom = (): ScalarDef => ({
  ret: oneNum(T('UInt64')),
  run: (v, a, _r, env) => toBig(Math.trunc(epochOf(v[0], a, env) * 1000)) << 22n,
})

const asciiText = (s: string) => [...s].every((c) => (c.codePointAt(0) as number) < 128)

/**
 * tumble/hop window bounds: the tumbling start is toStartOfInterval, the end
 * is one interval later; hop's window is the hop-aligned point shifted back by
 * window - hop. Applied to a (start, end) tuple they pick that element.
 */
function intervalWindow(name: string, kind: 'start' | 'end' | 'tuple' | 'hopStart' | 'hopEnd' | 'hopTuple'): ScalarDef {
  const base = FUNCTIONS.toStartOfInterval as ScalarDef
  const major = (env: Env) => Number.parseInt(env.version, 10)
  const hopArgs = (a: Arg[]) => [a[0], a[1], a[3]].filter((x): x is Arg => Boolean(x))
  const hopVals = (v: unknown[]) => [v[0], v[1], v[3]].filter((x) => x !== undefined)
  const startType = (a: Arg[], env: Env) => base.ret(a, env)
  const hopStartType = (a: Arg[], env: Env) => {
    const st = base.ret(hopArgs(a), env)
    return arithmeticType('plus', arithmeticType('minus', st, (a[2] as Arg).type, major(env)), (a[1] as Arg).type, major(env))
  }
  const start = (v: unknown[], a: Arg[], env: Env): [unknown, CHType] => {
    const st = startType(a, env)
    return [base.run(v, a, st, env), st]
  }
  const hopStart = (v: unknown[], a: Arg[], env: Env): [unknown, CHType] => {
    const [s, st] = start(hopVals(v), hopArgs(a), env)
    const rt1 = arithmeticType('minus', st, (a[2] as Arg).type, major(env))
    const x = addInterval(toNumber(s), st, toNumber(v[2]), (a[2] as Arg).type, -1, rt1, env.tz)
    const rt2 = arithmeticType('plus', rt1, (a[1] as Arg).type, major(env))
    return [addInterval(toNumber(x), rt1, toNumber(v[1]), (a[1] as Arg).type, 1, rt2, env.tz), rt2]
  }
  const end = (v: unknown[], a: Arg[], env: Env): [unknown, CHType] => {
    const [s, st] = start(v, a, env)
    const rt = arithmeticType('plus', st, (a[1] as Arg).type, major(env))
    return [addInterval(toNumber(s), st, toNumber(v[1]), (a[1] as Arg).type, 1, rt, env.tz), rt]
  }
  const hopEnd = (v: unknown[], a: Arg[], env: Env): [unknown, CHType] => {
    const [s, st] = hopStart(v, a, env)
    const rt = arithmeticType('plus', st, (a[2] as Arg).type, major(env))
    return [addInterval(toNumber(s), st, toNumber(v[2]), (a[2] as Arg).type, 1, rt, env.tz), rt]
  }
  const pair = (x: [unknown, CHType], y: [unknown, CHType]): [unknown, CHType] => [[x[0], y[0]], { base: 'Tuple', args: [x[1], y[1]] }]
  // A (start, end) tuple argument picks one element.
  const element = (a: Arg[], i: number): CHType | null => {
    const t = bare((a[0] as Arg).type)
    return t.base === 'Tuple' ? (tupleElements(t)[i - 1] as { type: CHType }).type : null
  }
  const pick = (v: unknown[], a: Arg[], i: number): [unknown, CHType] | null => {
    const t = element(a, i)
    return t ? [(v[0] as unknown[])[i - 1], t] : null
  }
  const retOf = (a: Arg[], env: Env): CHType => {
    // 23.3 does not accept these window functions with a time zone (or a window tuple); a call without arguments stays an arity error.
    if (major(env) < 24 && a.length) throw new CHError(43, `Illegal type of argument of function ${name}`)
    if (element(a, 1)) return element(a, 1) as CHType
    switch (kind) {
      case 'start':
        return startType(a, env)
      case 'end':
        return arithmeticType('plus', startType(a, env), (a[1] as Arg).type, major(env))
      case 'hopStart':
        return hopStartType(a, env)
      case 'hopEnd':
        return arithmeticType('plus', hopStartType(a, env), (a[2] as Arg).type, major(env))
      case 'tuple': {
        const st = startType(a, env)
        return { base: 'Tuple', args: [st, arithmeticType('plus', st, (a[1] as Arg).type, major(env))] }
      }
      default: {
        const st = hopStartType(a, env)
        return { base: 'Tuple', args: [st, arithmeticType('plus', st, (a[2] as Arg).type, major(env))] }
      }
    }
  }
  return {
    ret: (a, env) => retOf(a, env as Env),
    run: (v, a, _r, env) => {
      const p = pick(v, a, kind === 'end' || kind === 'hopEnd' ? 2 : 1)
      if (p) return p[0]
      switch (kind) {
        case 'start':
          return start(v, a, env)[0]
        case 'end':
          return end(v, a, env)[0]
        case 'hopStart':
          return hopStart(v, a, env)[0]
        case 'hopEnd':
          return hopEnd(v, a, env)[0]
        case 'tuple':
          return pair(start(v, a, env), end(v, a, env))[0]
        default:
          return pair(hopStart(v, a, env), hopEnd(v, a, env))[0]
      }
    },
  }
}

const oneArgString =
  (name: string, ret: CHType = S): ScalarDef['ret'] =>
  (a) => {
    if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    return ret
  }

// RFC 3492 punycode.
const PUNY_BASE = 36
const PUNY_TMIN = 1
const PUNY_TMAX = 26
const PUNY_SKEW = 38
const PUNY_DAMP = 700
const PUNY_INITIAL_BIAS = 72
const PUNY_INITIAL_N = 128

function punyAdapt(delta: number, numPoints: number, firstTime: boolean): number {
  delta = firstTime ? Math.floor(delta / PUNY_DAMP) : delta >> 1
  delta += Math.floor(delta / numPoints)
  let k = 0
  while (delta > ((PUNY_BASE - PUNY_TMIN) * PUNY_TMAX) >> 1) {
    delta = Math.floor(delta / (PUNY_BASE - PUNY_TMIN))
    k += PUNY_BASE
  }
  return k + Math.floor(((PUNY_BASE - PUNY_TMIN + 1) * delta) / (delta + PUNY_SKEW))
}

const punyDigit = (c: number) => String.fromCharCode(c < 26 ? c + 97 : c - 26 + 48)

function punyDecode(input: string): string | null {
  const out: number[] = []
  let s = input
  const dash = s.lastIndexOf('-')
  if (dash >= 0) {
    for (const ch of s.slice(0, dash)) out.push(ch.codePointAt(0) as number)
    s = s.slice(dash + 1)
  }
  let n = PUNY_INITIAL_N
  let i = 0
  let bias = PUNY_INITIAL_BIAS
  let idx = 0
  while (idx < s.length) {
    const oldi = i
    let w = 1
    for (let k = PUNY_BASE; ; k += PUNY_BASE) {
      if (idx >= s.length) return null
      const c = s.charCodeAt(idx++)
      const digit = c - 48 < 10 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : PUNY_BASE
      if (digit >= PUNY_BASE) return null
      i += digit * w
      const t = k <= bias ? PUNY_TMIN : k >= bias + PUNY_TMAX ? PUNY_TMAX : k - bias
      if (digit < t) break
      w *= PUNY_BASE - t
    }
    const len = out.length + 1
    bias = punyAdapt(i - oldi, len, oldi === 0)
    n += Math.floor(i / len)
    i %= len
    out.splice(i, 0, n)
    i++
  }
  return String.fromCodePoint(...out)
}

function punyEncode(input: string): string {
  const cps = [...input].map((c) => c.codePointAt(0) as number)
  const basic = cps.filter((c) => c < 128)
  let out = basic.map((c) => String.fromCharCode(c)).join('')
  let h = basic.length
  const b = h
  if (b) out += '-'
  let n = PUNY_INITIAL_N
  let delta = 0
  let bias = PUNY_INITIAL_BIAS
  while (h < cps.length) {
    const m = Math.min(...cps.filter((c) => c >= n))
    delta += (m - n) * (h + 1)
    n = m
    for (const c of cps) {
      if (c < n) delta++
      else if (c === n) {
        let q = delta
        for (let k = PUNY_BASE; ; k += PUNY_BASE) {
          const t = k <= bias ? PUNY_TMIN : k >= bias + PUNY_TMAX ? PUNY_TMAX : k - bias
          if (q < t) break
          out += punyDigit(t + ((q - t) % (PUNY_BASE - t)))
          q = Math.floor((q - t) / (PUNY_BASE - t))
        }
        out += punyDigit(q)
        bias = punyAdapt(delta, h + 1, h === b)
        delta = 0
        h++
      }
    }
    delta++
    n++
  }
  return out
}

/** IDNA toASCII / toUnicode, label by label; an ASCII label is kept as it is. */
function idna(s: string, encode: boolean): string {
  return s
    .split('.')
    .map((label) => {
      if (encode) return asciiText(label) ? label : `xn--${punyEncode(label)}`
      const r = label.toLowerCase().startsWith('xn--') ? punyDecode(label.slice(4)) : label
      return r ?? label
    })
    .join('.')
}

/**
 * Arithmetic over scalars or arrays: an array argument maps over it element-wise.
 * `pick` chooses the operation from the operand types (kqlDivide keeps integer division for two integers).
 */
function arithMap(name: string, op: string, pick?: (x: CHType, y: CHType) => string): ScalarDef {
  const choose = (x: CHType, y: CHType, inArray: boolean) => (!inArray && pick ? pick(x, y) : op)
  return {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      const t0 = bare((a[0] as Arg).type)
      const t1 = bare((a[1] as Arg).type)
      const inArray = isArray(t0) || isArray(t1)
      const e0 = isArray(t0) ? inner(t0) : t0
      const e1 = isArray(t1) ? inner(t1) : t1
      const r = arithmeticType(choose(e0, e1, inArray), e0, e1)
      return inArray ? { base: 'Array', args: [r] } : r
    },
    run: (v, a, r, env) => {
      const t0 = bare((a[0] as Arg).type)
      const t1 = bare((a[1] as Arg).type)
      if (isArray(t0) || isArray(t1)) {
        const xs = isArray(t0) ? (v[0] as unknown[]) : null
        const ys = isArray(t1) ? (v[1] as unknown[]) : null
        const e0 = isArray(t0) ? inner(t0) : t0
        const e1 = isArray(t1) ? inner(t1) : t1
        const o = choose(e0, e1, true)
        const er = arithmeticType(o, e0, e1)
        return Array.from({ length: (xs ?? ys)!.length }, (_, i) => arithOne(o, xs ? xs[i] : v[0], e0, ys ? ys[i] : v[1], e1, er, env, a))
      }
      return arithOne(choose(t0, t1, false), v[0], t0, v[1], t1, r, env, a)
    },
  }
}

/** extractKeyValuePairs[WithEscaping]: "k1=v1,k2=v2" as a Map (an escaping implementation unescapes nothing here). */
function keyValuePairs(name: string): ScalarDef {
  return {
    args: [1, 3],
    ret: () => T('Map(String, String)'),
    run: (v) => {
      if (!v.length) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
      const s = str(v[0])
      const kv = v[1] === undefined ? '=' : str(v[1])
      const pair = v[2] === undefined ? ',' : str(v[2])
      const m = new Map<string, string>()
      for (const part of s.split(pair)) {
        const i = part.indexOf(kv)
        if (i < 0) continue
        m.set(part.slice(0, i), part.slice(i + kv.length))
      }
      return m
    },
  }
}

/** arrayEnumerateDenseRanked / arrayEnumerateUniqRanked: rank the elements down to `depth` levels. */
function rankedArray(name: string, dense: boolean): ScalarDef {
  /** How many Array levels a type has. */
  const arrayDepth = (t: CHType): number => (isArray(t) ? 1 + arrayDepth(inner(t)) : 0)
  /** The depth argument: a constant integer, 1 when omitted. */
  const depthOf = (a: Arg[]): number => {
    const x = a[1]
    if (!x) return 1
    const d = Number(x.value)
    if (!Number.isInteger(d) || d < 1) throw new CHError(36, `Incorrect argument 2 of function ${name}`)
    return d
  }
  return {
    ret: (a, env) => {
      if (!a.length)
        throw new CHError(Number.parseInt(env?.version ?? '', 10) < 24 ? 42 : 35, `Number of arguments for function ${name} doesn't match: passed 0`)
      const t = bare((a[0] as Arg).type)
      if (!isArray(t) && !isNothing(t)) throw illegal(name, (a[0] as Arg).type)
      // The depth argument must be a constant.
      if (a.slice(1).some((x) => !x.konst)) throw new CHError(36, `Argument #2 of function ${name} must be a constant`)
      const d = depthOf(a)
      const want = arrayDepth(t)
      if (d > want) throw new CHError(36, `Incorrect argument 2 of function ${name}. Required depth '${d}' is larger than the array depth (${want})`)
      return parseType(`${'Array('.repeat(d)}UInt32${')'.repeat(d)}`)
    },
    run: (v) => {
      const d = Number(v[1] ?? 1)
      // One counter per level: an element is ranked among the elements at its own level, anywhere in the array.
      const counters = Array.from({ length: d }, () => new Map<string, number>())
      const walk = (arr: unknown[], depth: number): unknown[] =>
        arr.map((x) => {
          if (depth > 1) return walk(x as unknown[], depth - 1)
          const m = counters[depth - 1] as Map<string, number>
          const k = valueKey(x)
          if (dense) {
            if (!m.has(k)) m.set(k, m.size + 1)
            return m.get(k)
          }
          const n = (m.get(k) ?? 0) + 1
          m.set(k, n)
          return n
        })
      return walk(v[0] as unknown[], d)
    },
  }
}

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

/** empty(): arrays and strings by length, an IP address when every byte is zero. */
function isEmptyValue(v: unknown, t: CHType): boolean {
  const b = bare(t)
  if (b.base === 'IPv4')
    return String(v)
      .split('.')
      .every((x) => Number(x) === 0)
  if (b.base === 'IPv6') return (ip6Bytes(String(v)) ?? []).every((x) => x === 0)
  // A UUID is empty when all sixteen bytes are zero.
  if (b.base === 'UUID') return /^0*$/.test(String(v).replace(/-/g, ''))
  return (Array.isArray(v) ? v.length : v instanceof Map ? v.size : str(v).length) === 0
}

/**
 * greatCircleAngle: the central angle in degrees. The server's lookup-table algorithm
 * (greatCircleDistance.cpp) is reproduced exactly: near points (< 13 degrees of longitude)
 * use a tangent-plane metric, far ones the haversine with interpolated sin/cos/asin tables.
 */
const GEO_COS_SIZE = 1024
const GEO_ASIN_SIZE = 512
const GEO_TABLES = (() => {
  const cos = Array.from({ length: GEO_COS_SIZE + 1 }, (_, i) => Math.cos((2 * Math.PI * i) / GEO_COS_SIZE))
  const asin = Array.from({ length: GEO_ASIN_SIZE + 1 }, (_, i) => Math.asin(Math.sqrt(i / GEO_ASIN_SIZE)))
  // Squared cosine of the latitude for each of 1025 midpoints from -90 to 90 degrees.
  const metric = Array.from({ length: GEO_COS_SIZE + 1 }, (_, i) => {
    const c = Math.cos((i * Math.PI) / GEO_COS_SIZE - Math.PI / 2)
    return c * c
  })
  return { cos, asin, metric }
})()
const fastCos = (x: number): number => {
  let y = Math.abs(x) * (GEO_COS_SIZE / Math.PI / 2)
  const i0 = Math.trunc(y)
  y -= i0
  const i = i0 & (GEO_COS_SIZE - 1)
  const c = GEO_TABLES.cos
  return (c[i] as number) + ((c[i + 1] as number) - (c[i] as number)) * y
}
const fastSin = (x: number): number => {
  let y = Math.abs(x) * (GEO_COS_SIZE / Math.PI / 2)
  const i0 = Math.trunc(y)
  y -= i0
  const i = (i0 - GEO_COS_SIZE / 4) & (GEO_COS_SIZE - 1)
  const c = GEO_TABLES.cos
  return (c[i] as number) + ((c[i + 1] as number) - (c[i] as number)) * y
}
const fastAsinSqrt = (x: number): number => {
  if (x < 0.122) {
    const y = Math.sqrt(x)
    return y + x * y * 0.166666666666666 + x * x * y * 0.075 + x * x * x * y * 0.044642857142857
  }
  if (x < 0.948) {
    const z = x * GEO_ASIN_SIZE
    const i = Math.trunc(z)
    const t = GEO_TABLES.asin
    return (t[i] as number) + ((t[i + 1] as number) - (t[i] as number)) * (z - i)
  }
  return Math.asin(Math.sqrt(x))
}
const degDiff = (f: number): number => {
  let x = Math.abs(f)
  if (x > 180) x = 360 - x
  return x
}
function sphereAngle(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const latDiff = degDiff(lat1 - lat2)
  const lonDiff = degDiff(lon1 - lon2)
  if (lonDiff < 13) {
    const mid = ((lat1 + lat2 + 180) * GEO_COS_SIZE) / 360
    const i = Math.trunc(mid) & (GEO_COS_SIZE - 1)
    const m = GEO_TABLES.metric
    const kLon = (m[i] as number) + ((m[i + 1] as number) - (m[i] as number)) * (mid - i)
    return Math.sqrt(latDiff * latDiff + kLon * lonDiff * lonDiff)
  }
  const half = Math.PI / 360
  const a = fastSin(latDiff * half) ** 2 + fastCos(lat1 * (Math.PI / 180)) * fastCos(lat2 * (Math.PI / 180)) * fastSin(lonDiff * half) ** 2
  return (360 / Math.PI) * fastAsinSqrt(a)
}

// ---------------------------------------------------------------------------
// arrayUnion: ClickHouse's hash table of unique elements, read back in cell order.

const U64_MASK = (1n << 64n) - 1n

/** ClickHouse's intHash64, the 64-bit MurmurHash3 finalizer (DefaultHash for numbers). */
function intHash64(x: bigint): bigint {
  x &= U64_MASK
  x ^= x >> 33n
  x = (x * 0xff51afd7ed558ccdn) & U64_MASK
  x ^= x >> 33n
  x = (x * 0xc4ceb9fe1a85ec53n) & U64_MASK
  x ^= x >> 33n
  return x
}

/** The little-endian integer a byte range spells. */
const leBig = (b: Uint8Array, at = 0, len = b.length - at): bigint => {
  let x = 0n
  for (let i = len - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[at + i] as number)
  return x
}

/** CityHash's short-string path, the first half of ClickHouse's CRC32Hash. */
function hashLessThan8(data: Uint8Array): bigint {
  const size = data.length
  const k2 = 0x9ae16a3b2f90404fn
  const k3 = 0xc949d7c7509e6557n
  if (size >= 4) {
    const a = BigInt(leBig(data.subarray(0, 4)))
    return hash128to64(BigInt(size) + (a << 3n), leBig(data.subarray(size - 4)))
  }
  if (size > 0) {
    const y = BigInt((data[0] as number) + ((data[size >> 1] as number) << 8))
    const z = BigInt(size + ((data[size - 1] as number) << 2))
    let h = (y * k2) ^ (z * k3)
    h ^= h >> 47n
    return (h * k2) & U64_MASK
  }
  return k2
}

/** ClickHouse's StringRefHash on an SSE4.2 build: CRC32C over 8-byte words, short keys via CityHash. */
function refHash(bytes: Uint8Array): bigint {
  const n = bytes.length
  if (n === 0) return 0n
  if (n < 8) return hashLessThan8(bytes)
  let res = 0xffffffff
  let pos = 0
  do {
    res = crc32c(res, bytes.subarray(pos, pos + 8))
    pos += 8
  } while (pos + 8 < n)
  res = crc32c(res, bytes.subarray(n - 8))
  return BigInt(res >>> 0)
}

/** The bytes a StringRef key covers: raw string data, or the value's serialization. */
function unionKeyBytes(v: unknown, t: CHType): Uint8Array {
  const b = bare(t)
  if (b.base === 'String' || b.base === 'FixedString') return stringBytes(String(v))
  if (b.base === 'Array') return concatBytes((v as unknown[]).map((x) => unionKeyBytes(x, inner(b))))
  if (b.base === 'Tuple') return concatBytes(tupleElements(b).map((e, i) => unionKeyBytes((v as unknown[])?.[i], e.type)))
  if (t.base === 'Nullable') return v === null ? Uint8Array.of(1) : concatBytes([Uint8Array.of(0), unionKeyBytes(v, inner(t))])
  return scalarBytesOf(v, b)
}

/** An exact string for a byte key (code units 0..255, so distinct bytes stay distinct). */
const bytesKey = (b: Uint8Array): string => {
  let s = ''
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192))
  return s
}

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** The types whose key is a plain number, hashed with intHash64 (NumberExecutor, DecimalExecutor, Dates). */
const numericUnionType = (t: CHType): boolean => isNumber(t) || t.base === 'Date' || t.base === 'Date32' || t.base === 'DateTime'

interface UnionCell {
  key: string
  value: unknown
  hash: bigint
}

/**
 * The ClearableHashMapWithStackMemory the server keeps per row: 64 cells to
 * start, linear probing, and a resize (four times the cells) once it is half full.
 */
class UnionMap {
  cap = 64
  cells: (UnionCell | undefined)[] = new Array(64)
  size = 0
  hasZero = false
  zeroValue: unknown = undefined

  private find(hash: bigint, key: string): number {
    let p = Number(hash & BigInt(this.cap - 1))
    while (this.cells[p] && (this.cells[p] as UnionCell).key !== key) p = (p + 1) & (this.cap - 1)
    return p
  }

  insert(key: string, value: unknown, hash: bigint, zero: boolean): void {
    if (zero) {
      if (!this.hasZero) {
        this.hasZero = true
        this.zeroValue = value
        this.size++
      }
      return
    }
    const p = this.find(hash, key)
    if (this.cells[p]) return
    this.cells[p] = { key, value, hash }
    this.size++
    if (this.size > this.cap / 2) this.resize()
  }

  /** HashTable::resize: reinsert the old cells in order, then the chain tail past the old end. */
  private resize(): void {
    const oldCap = this.cap
    this.cap = oldCap * 4
    const next: (UnionCell | undefined)[] = new Array(this.cap)
    for (let i = 0; i < oldCap; i++) next[i] = this.cells[i]
    this.cells = next
    const reinsert = (cell: UnionCell, from: number): void => {
      const home = Number(cell.hash & BigInt(this.cap - 1))
      if (home === from) return
      const p = this.find(cell.hash, cell.key)
      if (this.cells[p]) return
      this.cells[p] = cell
      this.cells[from] = undefined
    }
    let i = 0
    for (; i < oldCap; i++) {
      const cell = this.cells[i]
      if (cell) reinsert(cell, i)
    }
    while (i < this.cap && this.cells[i]) {
      reinsert(this.cells[i] as UnionCell, i)
      i++
    }
  }

  values(): unknown[] {
    const out: unknown[] = []
    if (this.hasZero) out.push(this.zeroValue)
    for (const cell of this.cells) if (cell) out.push(cell.value)
    return out
  }
}

export const FUNCTIONS: Record<string, ScalarDef> = {
  // Families in their own modules; definitions below take precedence.
  ...BITMAP_FUNCTIONS,
  ...CONSTANTS_FUNCTIONS,
  ...CONVERT_FUNCTIONS,
  ...CRYPTO_FUNCTIONS,
  ...HASH_FUNCTIONS,
  ...DATES_FUNCTIONS,
  ...TEXT_FUNCTIONS,
  ...SHINGLE_FUNCTIONS,
  ...SPARSE_GRAMS_FUNCTIONS,
  ...SIMILARITY_FUNCTIONS,
  ...MATH_FUNCTIONS,
  ...OBFUSCATE_FUNCTIONS,
  ...MISC_FUNCTIONS,
  ...POLYGON_FUNCTIONS,
  ...S2_FUNCTIONS,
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
      // A Decimal keeps its exact scaled integer; a plain number keeps its old float path.
      const neg = (x: unknown) => (x instanceof DecimalValue ? new DecimalValue(-x.unscaled, x.scale) : x === null ? null : -toNumber(x))
      if (bare((a[0] as Arg).type).base === 'Tuple') return (v[0] as unknown[]).map(neg)
      // A wide value is negated as the integer it is, not as its rounded double.
      if (typeof v[0] === 'bigint') {
        const t = bare((a[0] as Arg).type)
        return narrow(-BigInt.asIntN(bits(t), v[0]))
      }
      return neg(v[0])
    },
  },
  abs: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      return t.base === 'Bool' ? U8 : isInt(t) ? intType(false, bits(t)) : t
    },
    run: (v) =>
      v[0] instanceof DecimalValue
        ? new DecimalValue(v[0].unscaled < 0n ? -v[0].unscaled : v[0].unscaled, v[0].scale)
        : typeof v[0] === 'bigint'
          ? v[0] < 0n
            ? -v[0]
            : v[0]
          : Math.abs(toNumber(v[0])),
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
  currentQueryID: { ret: fixed(S), run: (_v, _a, _r, env) => env.queryId, args: [0, 0] },
  revision: { ret: fixed(T('UInt32')), run: (_v, _a, _r, env) => env.revision },
  displayName: { ret: fixed(S), run: (_v, _a, _r, env) => env.hostName },
  initialQueryID: { ret: fixed(S), run: (_v, _a, _r, env) => env.queryId },
  like: { ret: fixed(U8), run: (v, _a, _r, env) => (likeRegex(str(v[1]), 's', env).test(str(v[0])) ? 1 : 0) },
  notLike: { ret: fixed(U8), run: (v, _a, _r, env) => (likeRegex(str(v[1]), 's', env).test(str(v[0])) ? 0 : 1) },
  ilike: { ret: fixed(U8), run: (v, _a, _r, env) => (likeRegex(str(v[1]), 'is', env).test(str(v[0])) ? 1 : 0) },
  notILike: { ret: fixed(U8), run: (v, _a, _r, env) => (likeRegex(str(v[1]), 'is', env).test(str(v[0])) ? 0 : 1) },
  match: { ret: fixed(U8), run: (v) => (re2(str(v[1])).test(str(v[0])) ? 1 : 0) },
  notMatch: { ret: fixed(U8), run: (v) => (re2(str(v[1])).test(str(v[0])) ? 0 : 1) },
  isNull: { ret: fixed(U8), run: (v) => (v[0] === null ? 1 : 0), nulls: 'skip' },
  isNotNull: { ret: fixed(U8), run: (v) => (v[0] === null ? 0 : 1), nulls: 'skip' },
  isFinite: { ret: fixed(U8), run: (v) => (Number.isFinite(toNumber(v[0])) ? 1 : 0) },
  isNaN: { ret: fixed(U8), run: (v) => (Number.isNaN(toNumber(v[0])) ? 1 : 0) },
  ifNotFinite: {
    ret: (a, env) => {
      const [x, y] = a.map((p) => p.type) as [CHType, CHType]
      // Before 24.1 a NULL on the left gave the right type, a NULL on the right made the left Nullable.
      if (Number.parseInt(env?.version ?? '', 10) < 24) {
        if (bare(x).base === 'Nothing') return y
        if (bare(y).base === 'Nothing') return makeNullable(x)
        return supertype([x, y]) ?? F64
      }
      const real = [x, y].filter((t) => bare(t).base !== 'Nothing')
      // 26.x falls back to a Variant when the two have no common type (UInt64 and Float64).
      const st = supertype(real) ?? (Number.parseInt(env?.version ?? '', 10) >= 26 ? variantOf(real) : null) ?? F64
      return [x, y].some((t) => hasNullable(t) || bare(t).base === 'Nothing') ? makeNullable(st) : st
    },
    run: (v, a, r) => {
      const pick = v[0] === null || !Number.isFinite(toNumber(v[0])) ? 1 : 0
      const x = v[pick]
      // A Variant result carries the type of the branch it took.
      return bare(r).base === 'Variant' && !(x instanceof VariantValue) ? new VariantValue(x, (a[pick] as Arg).type) : x
    },
    nulls: 'skip',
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
      // A non-Nullable first argument can never be NULL, so the second one does not widen the result.
      if (!hasNullable(x)) return x
      const st = supertype([stripNullable(x), stripNullable(y)]) ?? stripNullable(x)
      // The result is only NULL when the fallback can be NULL too.
      return hasNullable(y) ? makeNullable(st) : st
    },
    run: (v) => (v[0] === null ? v[1] : v[0]),
    nulls: 'skip',
  },
  coalesce: {
    ret: (a) => {
      const types = a.map((x) => x.type).filter((t) => bare(t).base !== 'Nothing')
      const res = ((): CHType => {
        if (!types.length) return makeNullable(T('Nothing'))
        const allNullable = types.every((t) => bare(t) !== t && (t.base === 'Nullable' || (t.base === 'LowCardinality' && inner(t).base === 'Nullable')))
        const st = supertype(types.map(stripNullable)) ?? stripNullable(types[0] as CHType)
        return allNullable ? makeNullable(st) : st
      })()
      // Every real argument LowCardinality keeps the result LowCardinality.
      return types.length && types.every(isLowCardinality) && canBeInsideLowCardinality(res) ? { base: 'LowCardinality', args: [res] } : res
    },
    run: (v) => v.find((x) => x !== null) ?? null,
    nulls: 'skip',
  },
  // The value keeps the type's default when the argument is NULL: assumeNotNull is a promise, not a cast.
  assumeNotNull: { ret: (a) => stripNullable((a[0] as Arg).type), run: (v, a) => v[0] ?? defaultValue(stripNullable((a[0] as Arg).type)), nulls: 'skip' },
  toNullable: {
    // A Tuple can be Nullable in the server even though most type combinations cannot.
    ret: (a) => {
      const t = (a[0] as Arg).type
      return bare(t).base === 'Tuple' ? { base: 'Nullable', args: [t] } : makeNullable(t)
    },
    run: (v) => v[0],
    nulls: 'skip',
  },
  clamp: {
    ret: (a) => {
      if (a.length !== 3) throw new CHError(42, `Number of arguments for function clamp doesn't match: passed ${a.length}, should be 3`)
      const st = supertype(a.map((x) => x.type))
      if (!st) throw new CHError(386, 'There is no supertype for the arguments of clamp')
      // A signed/unsigned 64-bit mix has no common type: the server does not widen
      // to Int128 unless an argument already is wider than 64 bits.
      if (hasWideInt(st) && !a.some((x) => hasWideInt(x.type)))
        throw new CHError(386, `There is no supertype for types ${a.map((x) => typeToString(x.type)).join(', ')}`)
      return st
    },
    run: (v) => {
      const [x, lo, hi] = v
      if (compareValues(lo, hi) > 0) throw new CHError(36, 'The lowest bound must not be greater than the highest one')
      if (compareValues(x, lo) < 0) return lo
      return compareValues(x, hi) > 0 ? hi : x
    },
  },
  least: leastGreatest(true),
  greatest: leastGreatest(false),
  round: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const x = toNumber(v[0])
      const d = v.length > 1 ? toNumber(v[1]) : 0
      const t = bare((a[0] as Arg).type)
      if (isDecimal(t)) return roundDecimal(v[0], d, t, 'round')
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
      if (isDecimal(t)) return roundDecimal(v[0], d, t, 'floor')
      if (isInt(t) || t.base === 'Bool') return d >= 0 ? v[0] : narrow(roundWhole(intValue(v[0]), pow10(-d), 'floor'))
      return directed(toNumber(v[0]), d, t, Math.floor)
    },
  },
  ceil: {
    ret: (a) => bare((a[0] as Arg).type),
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      const d = toNumber(v[1] ?? 0)
      if (isDecimal(t)) return roundDecimal(v[0], d, t, 'ceil')
      if (isInt(t) || t.base === 'Bool') return d >= 0 ? v[0] : narrow(roundWhole(intValue(v[0]), pow10(-d), 'ceil'))
      return directed(toNumber(v[0]), d, t, Math.ceil)
    },
  },
  log10: { ret: fixed(F64), run: (v) => Math.log10(toNumber(v[0])) },
  ln: { ret: fixed(F64), run: (v) => Math.log(toNumber(v[0])) },
  sqrt: { ret: fixed(F64), run: (v) => Math.sqrt(toNumber(v[0])) },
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
  toFloat64: { ret: fixed(F64), run: (v) => floatFrom(v[0]) },
  toFloat32: { ret: fixed(T('Float32')), run: (v) => Math.fround(floatFrom(v[0])) },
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
    nothing: T('Bool'),
    run: (v) => {
      if (typeof v[0] !== 'string') return truthy(v[0])
      const s = v[0].trim().toLowerCase()
      if (['false', 'no', 'disabled', 'disable', 'off', 'n', 'f', '0'].includes(s)) return false
      return true
    },
  },
  toDate: {
    seesNullable: true,
    ret: fixed(T('Date')),
    run: (v, a, _r, env) => {
      const t = bare((a[0] as Arg).type)
      if (isDate(t)) return v[0]
      if (typeof v[0] === 'string') return parseDate(v[0]) ?? (hasNullable((a[0] as Arg).type) ? null : cannotParseDate(v[0], 'Date'))
      if (isDateTime(t) || isDateTime64(t)) {
        const tz = argText(a[1]) ?? typeTimezone(t) ?? env.tz
        const s = toNumber(v[0])
        return Math.floor((s + tzOffset(s, tz)) / DAY)
      }
      const n = toNumber(v[0])
      // A time zone argument makes an epoch-seconds number a local date.
      const tz = argText(a[1])
      if (tz !== undefined && n >= 65536) return Math.floor((n + tzOffset(n, tz)) / DAY)
      if (n < 65536) return n
      // 26.x wraps the number as UInt32 before taking the day; earlier versions did not.
      if (Number.parseInt(env.version, 10) < 26) return Math.floor(n / DAY)
      return Math.floor((typeof v[0] === 'bigint' ? Number(BigInt.asUintN(32, v[0])) : n >>> 0) / DAY)
    },
  },
  toDateTime: {
    seesNullable: true,
    // toDateTime(x, scale[, tz]) is toDateTime64.
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function toDateTime doesn't match: passed 0")
      if (a[1] && !isStringType(a[1].type)) return toDT64().ret(a)
      const tz = (a[1]?.value as string) ?? typeTimezone((a[0] as Arg).type)
      return tz ? T(`DateTime('${tz}')`) : T('DateTime')
    },
    run: (v, a, r, env) => {
      if (a[1] && !isStringType(a[1].type)) return toDT64().run(v, a, r, env)
      const t = bare((a[0] as Arg).type)
      const tz = v[1] ? str(v[1]) : env.tz
      if (typeof v[0] === 'string') {
        // 26.x reads a zero date as the current year rather than the epoch.
        if (Number.parseInt(env.version, 10) >= 26 && /^\s*0{4}-0{1,2}-0{1,2}(?:[ T]|$)/.test(v[0])) {
          const jan1 = Date.UTC(new Date(env.now * 1000).getUTCFullYear(), 0, 1) / 1000
          return jan1 - tzOffset(jan1, tz)
        }
        const p = parseDateTime(v[0], tz)
        return p ?? (hasNullable((a[0] as Arg).type) ? null : 0)
      }
      if (isDate(t)) return toEpochSeconds(v[0], t, tz)
      // A number is a UInt32: negatives clamp to 0 and wide values to UInt32 max.
      const n = Math.floor(toNumber(v[0]))
      return Math.min(Math.max(Number.isFinite(n) ? n : 0, 0), 4294967295)
    },
  },
  toDateTime64: {
    ret: (a) => {
      // A time zone argument wins; otherwise a DateTime source keeps its own zone.
      const tz = (a[2]?.value as string) ?? typeTimezone((a[0] as Arg).type)
      return T(tz ? `DateTime64(${a[1]?.value ?? 3}, '${tz}')` : `DateTime64(${a[1]?.value ?? 3})`)
    },
    run: (v, a, _r, env) => {
      const precision = Number(v[1] ?? 3)
      if (precision > 9) throw new CHError(69, `DateTime64 precision is too big: ${precision}`)
      const major = Number.parseInt(env.version, 10)
      if (typeof v[0] !== 'string') {
        const t = (a[0] as Arg).type
        const tz = v[2] ? str(v[2]) : (typeTimezone(t) ?? env.tz)
        let ticks = timeTicks(v[0], t, precision, tz, major, env.now)
        if (major >= 26) {
          // 26.x spans the whole Int64 range: a value past it saturates.
          const max = 9223372036854775807n
          const min = -9223372036854775808n
          ticks = ticks > max ? max : ticks < min ? min : ticks
        } else if (ticks > 9223372036854775807n) throw new CHError(407, 'Value is out of range for DateTime64')
        return new DateTime64Value(ticks, precision)
      }
      const zeroish = v[0].trim() === '' || /^\s*0{4}-0{1,2}-0{1,2}(?:[ T]|$)/.test(v[0])
      // 26.x stopped accepting the zero date and the empty string here.
      if (zeroish && major >= 26) throw new CHError(41, `Cannot parse datetime '${v[0]}'`)
      if (v[0].trim() === '' && major < 26) return new DateTime64Value(0n, precision)
      const r = parseDateTime64Text(v[0], v[2] ? str(v[2]) : env.tz, major, env.now, precision)
      if ('ticks' in r) return new DateTime64Value(r.ticks, precision)
      if (r.code === 6) throw new CHError(6, `Cannot parse string '${v[0]}' as DateTime64`)
      throw new CHError(41, `Cannot parse datetime '${v[0]}'`)
    },
  },
  // The optional second argument overrides the time zone of the value.
  toUnixTimestamp: {
    seesNullable: true,
    // 23.3 does not accept a Date, and a Date has no time of day for a time zone to change.
    ret: (a, env) => {
      if (isDate((a[0] as Arg).type) && env && Number.parseInt(env.version, 10) < 24)
        throw new CHError(44, 'Illegal column of argument of function toUnixTimestamp')
      return U32
    },
    // The result is UInt32: DateTime and Date wrap, but a DateTime64 outside its range overflows.
    run: (v, a, _r, env) => {
      const x = v[0]
      const t = (a[0] as Arg).type
      const tz = isDate(t) ? env.tz : partTz(a, env)
      if (typeof x === 'string' && hasNullable(t) && parseDateTime(x, tz) === null) return null
      const n = toEpochSeconds(x, t, tz)
      if (bare(t).base === 'DateTime64') {
        const secs = Math.trunc(n)
        if (secs < 0 || secs > 4294967295) throw new CHError(407, 'Convert overflow')
        return secs
      }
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
        if (p) {
          if (bare(t).base === 'DateTime64') {
            const tz = typeTimezone(t) ?? (a[2]?.value as string)
            return T(`DateTime64(${p}${tz ? `, '${tz}'` : ''})`)
          }
          if (bare(t).base === 'DateTime') throw new CHError(43, 'Illegal interval kind for argument data type DateTime')
        }
        // A second or coarser interval truncates a DateTime64 to whole seconds.
        return bare(t).base === 'DateTime64' ? T('DateTime') : bare(t)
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
        const k = kind === 'Nanosecond' ? 9 : kind === 'Microsecond' ? 6 : 3
        const atK = dt64Convert(v[0], k, Number.parseInt(env.version, 10))
        const by = BigInt(Math.trunc(count))
        return new DateTime64Value(by > 1n ? floorDivBig(atK, by) * by : atK, k)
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
      const short = SHORT_DATE_UNITS[raw]
      // 23.3 only knows the singular unit names.
      if (!short && env && Number.parseInt(env.version, 10) < 24 && raw.length > 1 && /s$/i.test(raw))
        throw new CHError(36, `Function dateDiff does not support '${raw}' unit`)
      const unit = short ?? raw.toLowerCase().replace(/s$/, '')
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
      // 23.3 divides each value truncating, so -0.877 to 9.123 counts 9 seconds; from 24.8 it is 10 (floor).
      if (size >= 1)
        return env && Number.parseInt(env.version, 10) < 24 ? Math.trunc(y / size) - Math.trunc(x / size) : Math.floor(y / size) - Math.floor(x / size)
      // Sub-second units arrived in 24.x. Each value is divided in integer ticks (truncating),
      // then the two quotients are subtracted: that counts the boundaries the server counts.
      if (env && Number.parseInt(env.version, 10) < 24) throw new CHError(36, `Function dateDiff does not support '${raw}' unit`)
      const ns = (val: unknown, t: CHType) => timeTicks(val, t, 9, tz, Number.parseInt(env.version, 10), env.now)
      const unitNs = BigInt(Math.round(size * 1e9))
      return Number(ns(v[2], yt) / unitNs - ns(v[1], xt) / unitNs)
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
  current_setting: {
    args: [1, 2],
    // With a second argument an unknown setting answers NULL instead of an error.
    ret: (a) => (a.length > 1 ? makeNullable(S) : S),
    run: (v, a) => {
      if (a.length > 1) return null
      throw new CHError(115, `Unknown setting ${String(v[0])}`)
    },
  },
  zookeeperSessionUptime: { ret: fixed(U32), run: (_v, _a, _r, env) => env.zkSessionUptime },
  // Floats truncate to an integer code; other types are looked up as they are (a Decimal finds nothing).
  errorCodeToName: {
    ret: fixed(T('LowCardinality(String)')),
    nonNullable: true,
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
    // A FixedString always has its declared width, padding included.
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      if (t.base === 'FixedString') return Number((t.args[0] as { lit: string }).lit)
      return Array.isArray(v[0]) ? v[0].length : v[0] instanceof Map ? v[0].size : new TextEncoder().encode(str(v[0])).length
    },
  },
  lengthUTF8: { ret: fixed(U64), run: (v) => [...str(v[0])].length },
  empty: { ret: fixed(U8), run: (v, a) => (isEmptyValue(v[0], (a[0] as Arg).type) ? 1 : 0) },
  notEmpty: { ret: fixed(U8), run: (v, a) => (isEmptyValue(v[0], (a[0] as Arg).type) ? 0 : 1) },
  concat: {
    ret: (a, env) => {
      const ts = a.map((x) => bare(x.type))
      // From 24.8 concatenating only tuples builds a tuple out of their elements.
      if (a.length > 1 && ts.every((t) => t.base === 'Tuple') && Number.parseInt(env?.version ?? '', 10) >= 24)
        return { base: 'Tuple', args: ts.flatMap((t) => tupleElements(t).map((e) => e.type)) }
      // Two or more arrays concatenate element-wise; one array is one array argument, joined as text.
      if (a.length > 1 && ts.every((t) => t.base === 'Array')) return { base: 'Array', args: [supertype(ts.map((t) => inner(t))) ?? T('String')] }
      return S
    },
    run: (v, a, r, env) => {
      const rb = bare(r).base
      if (rb === 'Array' || rb === 'Tuple') return (v as unknown[][]).flat()
      return v.map((x, i) => (typeof x === 'string' ? x : valueText(x, (a[i] as Arg).type, env.tz))).join('')
    },
    lc: true,
  },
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
  substringUTF8: lcString((v, _a, env) => {
    const s = [...str(v[0])]
    const off = toNumber(v[1])
    // An offset of 0 selects nothing, like the byte version.
    if (off === 0) return ''
    let start = off > 0 ? off - 1 : s.length + off
    let len = v[2] === undefined ? undefined : toNumber(v[2])
    // From 26 a start before the string eats into a positive length rather than clamping alone.
    if (start < 0) {
      if (len !== undefined && len >= 0 && Number.parseInt(env.version, 10) >= 26) len = Math.max(0, len + start)
      start = 0
    }
    const end = len === undefined ? undefined : len >= 0 ? start + len : s.length + len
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
  reverse: {
    lc: true,
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function reverse doesn't match: passed 0")
      const t = bare((a[0] as Arg).type)
      if (t.base === 'Nothing') return T('Nullable(Nothing)')
      if (t.base === 'Array') return t
      if (t.base === 'Tuple') return { base: 'Tuple', args: [...t.args].reverse() }
      if (t.base === 'FixedString') return t
      return S
    },
    run: (v, a) => {
      const x = v[0]
      if (x === null) return null
      if (Array.isArray(x)) return [...x].reverse()
      const t = bare((a[0] as Arg).type)
      // FixedString is N raw bytes: reverse the padded value.
      if (t.base === 'FixedString') return [...String(x).padEnd(Number((t.args[0] as { lit: string }).lit), '\0')].reverse().join('')
      return [...String(x)].reverse().join('')
    },
  },
  trimBoth: lcString((v) => trimChars(str(v[0]), v[1] === undefined ? ' ' : str(v[1]), true, true)),
  trimLeft: lcString((v) => trimChars(str(v[0]), v[1] === undefined ? ' ' : str(v[1]), true, false)),
  trimRight: lcString((v) => trimChars(str(v[0]), v[1] === undefined ? ' ' : str(v[1]), false, true)),
  replaceOne: lcString((v) => (str(v[1]) ? str(v[0]).replace(str(v[1]), () => str(v[2])) : str(v[0]))),
  replaceAll: lcString((v) => (str(v[1]) ? str(v[0]).split(str(v[1])).join(str(v[2])) : str(v[0]))),
  replaceRegexpOne: lcString((v) => re2Replace(re2(str(v[1])), str(v[0]), str(v[2]), false)),
  replaceRegexpAll: lcString((v) => re2Replace(re2(str(v[1]), true), str(v[0]), str(v[2]), true)),
  position: { ret: fixed(U64), run: (v) => bytePos(str(v[0]), str(v[1]), false) },
  positionCaseInsensitive: { ret: fixed(U64), run: (v) => bytePos(str(v[0]), str(v[1]), true) },
  startsWith: { ret: fixed(U8), run: (v) => (arrayStarts(v[0], v[1], 'starts') ? 1 : 0) },
  endsWith: { ret: fixed(U8), run: (v) => (arrayStarts(v[0], v[1], 'ends') ? 1 : 0) },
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
    run: (v) => {
      const pattern = str(v[1])
      // An empty pattern finds no match on the server.
      if (!pattern) return []
      return [...str(v[0]).matchAll(re2(pattern, true))].map((m) => (m.length > 1 ? (m[1] ?? '') : m[0]))
    },
  },
  extractAllGroups: {
    args: [2, 2],
    ret: (a) => {
      groupsOf('extractAllGroups', a)
      return T('Array(Array(String))')
    },
    run: (v) => [...str(v[0]).matchAll(re2(str(v[1]), true))].map((m) => m.slice(1).map((x) => x ?? '')),
  },
  splitByChar: (() => {
    const d = splitText('splitByChar', (s, sep) => s.split(sep))
    const checkSep = (sep: unknown) => {
      if (typeof sep === 'string' && new TextEncoder().encode(sep).length !== 1)
        throw new CHError(36, 'Illegal separator for function splitByChar. Must be exactly one byte.')
    }
    const ret = d.ret
    d.ret = (a, env) => {
      if (typeof a[0]?.value === 'string') checkSep(a[0].value)
      return ret(a, env)
    }
    const run = d.run as NonNullable<ScalarDef['run']>
    d.run = (v, a, r, env) => {
      checkSep(v[0])
      return run(v, a, r, env)
    }
    return d
  })(),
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
      for (const [i, x] of a.entries())
        if (!isStringType(bare(x.type))) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function ULIDStringToDateTime`)
      return typeof (a[1] as Arg | undefined)?.value === 'string' ? T(`DateTime64(3, '${(a[1] as Arg).value}')`) : T('DateTime64(3)')
    },
    run: (v) => {
      // ULID is 26 Crockford base32 characters; other bytes are rejected.
      const s = String(v[0]).toUpperCase()
      const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
      if (s.length !== 26) throw new CHError(44, `Invalid ULID string '${String(v[0])}'`)
      if ([...s].some((ch) => !alphabet.includes(ch))) throw new CHError(36, `Invalid ULID string '${String(v[0])}'`)
      let n = 0n
      for (let i = 0; i < 10; i++) n = (n << 5n) | BigInt(alphabet.indexOf(s[i] as string))
      return Number(n & ((1n << 48n) - 1n)) / 1000
    },
  },
  caseWithExpression: {
    nulls: 'skip',
    ret: (a, env) => {
      if (!a.length) throw new CHError(35, "Number of arguments for function caseWithExpression doesn't match: passed 0")
      // 23.x folds a NULL anywhere to NULL; 24.x treats the last argument as the ELSE.
      if (env && Number.parseInt(env.version, 10) < 24 && a.some((x) => isNothing(bare(x.type)))) return T('Nullable(Nothing)')
      // 23.x and 24.x required constant arguments, except the ELSE. 23.x also folds a NULL.
      if (env && Number.parseInt(env.version, 10) <= 24) {
        const old = Number.parseInt(env.version, 10) < 24
        const tail = a.slice(1)
        const checked = a.length % 2 === 0 ? tail.slice(0, -1) : tail
        if (checked.some((x) => !x.konst && !(old && isNothing(x.type)))) throw new CHError(44, 'Argument of function caseWithExpression must be constant')
      }
      if (a.length === 1) return (a[0] as Arg).type
      const results: CHType[] = []
      for (let i = 2; i < a.length; i += 2) results.push((a[i] as Arg).type)
      if (a.length % 2 === 0) results.push((a[a.length - 1] as Arg).type)
      const out = supertype(results)
      if (!out) throw new CHError(386, 'There is no supertype for types of caseWithExpression results')
      return a.length % 2 === 0 ? out : makeNullable(out)
    },
    run: (v, a, _r, env) => {
      if (v.length === 1) return v[0]
      const isNothing = (t: CHType) => t.base === 'Nothing'
      // 23.x folds any NULL argument to NULL, but the equals() type check of every branch runs first.
      if (env && Number.parseInt(env.version, 10) < 24) {
        for (let i = 1; i + 1 < v.length; i += 2) {
          const ct = a[0]?.type ?? T('Nothing')
          const wt = a[i]?.type ?? T('Nothing')
          if (isNothing(ct) !== isNothing(wt)) throw new CHError(43, `Illegal type ${typeToString(isNothing(wt) ? wt : ct)} of argument of function equals`)
        }
        if (v.some((x) => x === null)) return null
      }
      for (let i = 1; i + 1 < v.length; i += 2) {
        // equals() rejects a non-nullable Nothing against any other type.
        const cond = (a[0] as Arg).type
        const when = (a[i] as Arg).type
        if (isNothing(cond) !== isNothing(when))
          throw new CHError(43, `Illegal type ${typeToString(isNothing(when) ? when : cond)} of argument of function equals`)
        if (compareValues(v[0], v[i]) === 0) return v[i + 1]
      }
      if (v.length % 2 !== 0) throw new CHError(36, 'No matching branch and no default value in caseWithExpression')
      return v[v.length - 1]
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
  // MySQL's INET_* helpers: IPv4 as a number and IPv6 as 16 bytes.
  INET_NTOA: {
    args: [1, 1],
    ret: fixed(S),
    run: (v) => {
      const n = Number(v[0]) >>> 0
      return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
    },
  },
  INET_ATON: {
    args: [1, 1],
    ret: fixed(U32),
    run: (v) => {
      const p = String(v[0]).split('.').map(Number)
      return (((p[0] as number) << 24) | ((p[1] as number) << 16) | ((p[2] as number) << 8) | (p[3] as number)) >>> 0
    },
  },
  INET6_NTOA: {
    args: [1, 1],
    ret: fixed(S),
    run: (v) => ip6Text([...stringBytes(String(v[0])).slice(0, 16)]),
  },
  INET6_ATON: {
    args: [1, 1],
    ret: fixed(S),
    run: (v) => {
      const b = ip6Bytes(String(v[0]))
      if (!b) throw new CHError(41, `Cannot parse IPv6 address '${String(v[0])}'`)
      return bytesString(Uint8Array.from(b))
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
  // Internal helpers: only a query planner can call them correctly, so a direct call reports its own error.
  __actionName: {
    // A Nullable argument is rejected, so the function has to see the wrapper.
    nulls: 'skip',
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function __actionName doesn't match: passed ${a.length}`)
      const [name, action] = a as [Arg, Arg]
      if (!name.konst) throw new CHError(44, 'Illegal column of first argument of function __actionName')
      if (!action.konst || hasNullable(action.type) || bare(action.type).base !== 'String')
        throw new CHError(36, 'Second argument of function __actionName must be a constant String')
      return S
    },
    run: (v) => v[0],
  },
  __getScalar: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function __getScalar doesn't match: passed ${a.length}`)
      const arg = a[0] as Arg
      if (!arg.konst || bare(arg.type).base !== 'String') throw new CHError(43, 'Illegal type of argument of function __getScalar')
      throw new CHError(36, 'Function __getScalar can only be used inside a scalar subquery')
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
  // These hash the token stream, not the raw text: literals collapse to a marker and aliases may too.
  normalizedQueryHash: { ret: fixed(U64), run: (v) => normalizedQueryHashText(str(v[0]), false, false) },
  normalizedQueryHashKeepNames: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function normalizedQueryHashKeepNames doesn't match: passed 0")
      return U64
    },
    run: (v) => normalizedQueryHashText(str(v[0]), true, false),
  },
  normalizedQueryHashUnordered: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function normalizedQueryHashUnordered doesn't match: passed 0")
      return U64
    },
    run: (v) => normalizedQueryHashText(str(v[0]), false, true),
  },
  demangle: { ret: fixed(S), run: (v) => str(v[0]) },
  addressToSymbol: { ret: fixed(S), run: (v) => `fakehouse::symbol_${toNumber(v[0]).toString(16)}` },
  addressToLine: { ret: fixed(S), run: (v) => `/src/fakehouse.cpp:${toNumber(v[0]) % 1000}` },
  bar: {
    ret: (a) => {
      if (a.length < 3 || a.length > 4) throw new CHError(42, `Number of arguments for function bar doesn't match: passed ${a.length}, should be 3 or 4`)
      for (let i = 0; i < 3; i++) {
        const t = bare((a[i] as Arg).type)
        if (!(isInt(t) || isFloat(t) || t.base === 'Bool')) throw illegal('bar', t, i + 1)
      }
      // The width is a count, so the server takes only an integer there.
      if (a.length === 4 && !isInt((a[3] as Arg).type) && (a[3] as Arg).type.base !== 'Bool') throw illegal('bar', (a[3] as Arg).type, 4)
      return S
    },
    run: (v) => {
      const [x, lo, hi, w] = v.map(toNumber) as [number, number, number, number]
      const width = w ?? 80
      // An infinite span overflows the fraction; the server reports a bad argument. A NaN span prints nothing.
      if (Math.abs(x - lo) === Infinity || Math.abs(hi - lo) === Infinity) throw new CHError(36, 'Argument for function bar is out of range')
      const frac = Math.max(0, Math.min(1, (x - lo) / (hi - lo))) * width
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
      // Before 24 a tuple source is not supported.
      if (Number.parseInt(env?.version ?? '', 10) < 24 && isTuple(bare((a[0] as Arg).type)))
        throw new CHError(43, 'Illegal type Tuple of argument of function transform')
      // Nor are 128/256-bit integers.
      if (Number.parseInt(env?.version ?? '', 10) < 24 && /^U?Int(128|256)$/.test(bare((a[0] as Arg).type).base))
        throw new CHError(36, 'There is no supertype for the transform arguments')
      // Before 24 the server rejects a DateTime64 branch next to another source type, and a
      // nullable list when the default is not NULL.
      if (Number.parseInt(env?.version ?? '', 10) < 24 && a.length === 4) {
        const src = bare((a[0] as Arg).type)
        const tto = bare(inner(bare((a[2] as Arg).type)))
        const dt = (a[3] as Arg).type
        if (tto.base === 'DateTime64' && src.base !== 'Nothing' && src.base !== 'DateTime64')
          throw new CHError(44, 'Illegal type of argument of function transform')
        const nullableList = [1, 2].some((i) => hasNullable(inner(bare((a[i] as Arg).type))))
        if (!hasNullable(dt) && bare(dt).base !== 'Nothing' && nullableList) throw new CHError(43, 'Illegal type of argument of function transform')
      }
      if (a.length === 4) {
        const tt = inner(bare((a[2] as Arg).type))
        const dt = (a[3] as Arg).type
        // A Decimal branch with an integer default keeps the Decimal's storage class when the
        // default's digits (plus the scale) still fit; otherwise it widens to the next class.
        if (isDecimal(tt) && isInt(bare(dt))) {
          const p = Number((bare(tt).args[0] as { lit: string }).lit)
          const need = intMaxDigits(bare(dt)) + decimalScale(tt)
          if (need <= p) return tt
          return T(`Decimal(${[9, 18, 38, 76].find((b) => b >= need) ?? 76}, ${decimalScale(tt)})`)
        }
        return supertype([tt, dt]) ?? dt
      }
      // Without a default the result type is the common type of the source and
      // the replacement values; no common type means ClickHouse rejects the call.
      const tx = (a[0] as Arg).type
      const tto = inner(bare((a[2] as Arg).type))
      // A replacement array of NULLs has no type of its own: the server rejects it,
      // unless the source is NULL too and the whole call is Nullable(Nothing).
      if (bare(tto).base === 'Nothing' && bare(tx).base !== 'Nothing') throw new CHError(43, 'Illegal type Nothing of argument of function transform')
      if (isDecimal(tx)) return isDecimal(tto) ? (supertype([tto, tx]) ?? tx) : tx
      // A Decimal replacement array keeps its own type: the source does not widen its precision.
      if (isDecimal(tto)) return tto
      const common = supertype([tto, tx])
      if (!common) throw illegal('transform', tx, 1)
      return common
    },
    run: (v, a, _r, env) => {
      const major = Number.parseInt(env.version, 10)
      // A Decimal result needs a Decimal (23.3) or an integer narrower than 64 bits to replace; the code depends on the version.
      const x = bare((a[0] as Arg).type)
      if (v.length === 3 && bare(inner(bare((a[2] as Arg).type))).base.startsWith('Decimal') && !x.base.startsWith('Decimal')) {
        const major = Number.parseInt(env.version, 10)
        if (major < 24) throw new CHError(44, 'Illegal type of argument of function transform')
        if (/^U?Int(64|128|256)$/.test(x.base)) throw new CHError(major < 26 ? 36 : 48, 'There is no supertype for the transform arguments')
      }
      // Before 24.8 a NULL argument makes the whole result NULL, even when a branch matches.
      if (major < 24 && v.some((x) => x === null)) return null
      const from = v[1] as unknown[]
      const to = v[2] as unknown[]
      // A NULL source matches a NULL in the from list; otherwise it takes the default.
      if (major >= 24 && v[0] === null) {
        const i = from.indexOf(null)
        return i >= 0 ? to[i] : v.length === 4 ? v[3] : null
      }
      // Before 24 an enum source with a string list is an illegal argument combination.
      if (x.base.startsWith('Enum') && Number.parseInt(env.version, 10) < 24 && bare(inner(bare((a[1] as Arg).type))).base === 'String')
        throw new CHError(43, 'Illegal type of argument of function transform')
      // Before 24 the lookup keeps the last duplicate in the list; later versions keep the first.
      const hits = from.map((x) => compareValues(x, v[0]) === 0)
      let i = major < 24 ? hits.lastIndexOf(true) : hits.indexOf(true)
      if (i < 0 && x.base.startsWith('Enum')) {
        // The source list converts to the enum's type: a name that is not a member is an error,
        // and a member matches by its number.
        const vals = enumValues(x)
        const nums = from.map((f) => {
          if (typeof f !== 'string') return f
          const n = vals.get(f)
          if (n === undefined) throw new CHError(Number.parseInt(env.version, 10) < 24 ? 43 : 691, `Unknown element '${f}' of enum ${typeToString(x)}`)
          return n
        })
        const key = typeof v[0] === 'number' ? v[0] : (vals.get(String(v[0])) ?? v[0])
        i = nums.findIndex((n) => n === key)
      }
      if (i >= 0) return to[i]
      return v.length === 4 ? v[3] : v[0]
    },
    nulls: 'skip',
  },
  JSONExtractString: {
    ret: fixed(S),
    run: (v) => {
      const x = jsonPath(v[0], v.slice(1))
      // A non-string value keeps its JSON text; null and a missing path answer ''.
      return typeof x === 'string' ? x : x === undefined || x === null ? '' : JSON.stringify(x)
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
  JSONExtractBool: {
    ret: fixed(U8),
    // Only booleans and whole numbers convert; a fraction is false.
    run: (v) => {
      const x = jsonPath(v[0], v.slice(1))
      return typeof x === 'boolean' ? Number(x) : typeof x === 'number' && Number.isInteger(x) && x !== 0 ? 1 : 0
    },
  },
  JSONHas: { ret: fixed(U8), run: (v) => (jsonPath(v[0], v.slice(1)) === undefined ? 0 : 1) },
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
      // An array of indexes picks several elements.
      if (isArray((a[1] as Arg).type)) return { base: 'Array', args: [stripLC(inner(t))] }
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
      const pick = (n: number) => {
        const i = toNumber(n)
        const x = i > 0 ? arr[i - 1] : i < 0 ? arr[arr.length + i] : undefined
        return x === undefined ? undefined : x
      }
      if (Array.isArray(v[1])) {
        const el = inner(ret)
        return (v[1] as unknown[]).map((n) => pick(toNumber(n)) ?? defaultFor(el))
      }
      return pick(toNumber(v[1])) ?? defaultFor(ret)
    },
  },
  tupleElement: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      const idx = (a[1] as Arg).value
      // A numeric string is a position too (untuple asks for tupleElement(x, '1')).
      const pos = typeof idx === 'number' ? idx : typeof idx === 'string' && /^\d+$/.test(idx) ? Number(idx) : null
      const pick = (els: { name?: string; type: CHType }[]) => (pos !== null ? els[pos - 1] : els.find((e) => e.name === idx))
      if (a.length >= 3) {
        if (isArray(t)) {
          const el = pick(tupleElements(inner(t)))
          return el ? { base: 'Array', args: [el.type] } : (a[2] as Arg).type
        }
        const el = pick(tupleElements(t))
        return el ? el.type : (a[2] as Arg).type
      }
      // An array of tuples picks the element from every tuple, however many array levels wrap it.
      let et = t
      let depth = 0
      while (isArray(et)) {
        et = inner(et)
        depth++
      }
      const el = pick(tupleElements(et))
      if (!el) throw new CHError(10, `Tuple doesn't have element ${String(idx)}`)
      let rt = el.type
      for (let i = 0; i < depth; i++) rt = { base: 'Array', args: [rt] }
      return rt
    },
    run: (v, a, ret) => {
      const t = bare((a[0] as Arg).type)
      const idx = v[1]
      const pos = typeof idx === 'number' ? idx : typeof idx === 'string' && /^\d+$/.test(idx) ? Number(idx) : null
      const pick = (els: { name?: string; type: CHType }[]) => (pos !== null ? pos - 1 : els.findIndex((e) => e.name === idx))
      if (a.length >= 3) {
        if (isArray(t)) {
          const i = pick(tupleElements(inner(t)))
          if (i < 0 || bare(ret).base !== 'Array') return v[2]
          return (v[0] as unknown[][]).map((tt) => tt[i])
        }
        const i = pick(tupleElements(t))
        return i < 0 || i >= (v[0] as unknown[]).length ? v[2] : (v[0] as unknown[])[i]
      }
      let et = t
      let depth = 0
      while (isArray(et)) {
        et = inner(et)
        depth++
      }
      const i = pick(tupleElements(et))
      const mapDeep = (xs: unknown[], d: number): unknown[] =>
        d <= 1 ? (xs as unknown[][]).map((tt) => tt[i]) : (xs as unknown[][]).map((x) => mapDeep(x as unknown[], d - 1))
      return depth ? mapDeep(v[0] as unknown[], depth) : (v[0] as unknown[])[i]
    },
  },
  has: {
    ret: fixed(U8),
    run: (v) => ((v[0] instanceof Map ? [...v[0].keys()] : (v[0] as unknown[])).some((x) => compareValues(x, v[1]) === 0) ? 1 : 0),
    nulls: 'skip',
  },
  notHas: {
    ret: fixed(U8),
    run: (v) => ((v[0] instanceof Map ? [...v[0].keys()] : (v[0] as unknown[])).some((x) => compareValues(x, v[1]) === 0) ? 0 : 1),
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
  arraySum: {
    ret: (a) => sumType(inner(bare((a[0] as Arg).type))),
    run: (v, a, r) => {
      const el = inner(bare((a[0] as Arg).type))
      if (isInt(bare(el)) || bare(el).base === 'Bool' || bare(el).base.startsWith('Enum')) return sumWrap(v[0] as unknown[], r)
      return (v[0] as unknown[]).reduce((s: number, x) => s + toNumber(x), 0)
    },
  },
  arrayCumSum: cumSum(false),
  arrayCumSumNonNegative: cumSum(true),
  runningDifference: runningDifference(),
  runningDifferenceStartingWithFirstValue: runningDifference(),
  arraySort: { ret: (a) => bare((a[0] as Arg).type), run: (v) => [...(v[0] as unknown[])].sort(compareValues) },
  arrayReverseSort: { ret: (a) => bare((a[0] as Arg).type), run: (v) => [...(v[0] as unknown[])].sort((x, y) => compareValues(y, x)) },
  arrayReverse: { ret: (a) => bare((a[0] as Arg).type), run: (v) => [...(v[0] as unknown[])].reverse() },
  arrayDistinct: {
    // NULLs are dropped, so the element type is never Nullable.
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      return isArray(t) ? { base: 'Array', args: [stripNullable(inner(t))] } : t
    },
    run: (v) => uniqueValues((v[0] as unknown[]).filter((x) => x !== null)),
  },
  arrayUnion: {
    ret: (a, env) => {
      const major = Number.parseInt(env?.version ?? '', 10)
      const nested: CHType[] = []
      let hasDecimal = false
      let hasNonDecimal = false
      a.forEach((x, i) => {
        const t = bare(x.type)
        if (t.base !== 'Array') throw new CHError(43, `Argument ${i} for function arrayUnion must be an array but it has type ${typeToString(x.type)}`)
        const el = inner(t)
        // DataTypeNothing elements are skipped; a Nullable(Nothing) is kept.
        if (el.base === 'Nothing') return
        nested.push(el)
        if (isDecimal(bare(el))) hasDecimal = true
        else hasNonDecimal = true
      })
      // Decimal and non-decimal elements never share a supertype, and the server says so itself.
      if (hasDecimal && hasNonDecimal) throw new CHError(43, 'Illegal types of arguments for function arrayUnion')
      if (!nested.length) return T('Array(Nothing)')
      const st = supertype(nested, major)
      if (!st) throw new CHError(386, `There is no supertype for types ${nested.map(typeToString).join(', ')}`)
      return { base: 'Array', args: [st] }
    },
    run: (v, _a, r) => {
      // The set's key type is the common element type without its Nullable wrapper.
      const t = stripNullable(inner(bare(r)))
      const map = new UnionMap()
      let hasNull = false
      for (const arr of v as unknown[][]) {
        for (const x of arr) {
          if (x === null) {
            hasNull = true
            continue
          }
          if (numericUnionType(t)) {
            const bytes = scalarBytesOf(x, t)
            let h: bigint
            if (bytes.length <= 8) h = intHash64(leBig(bytes))
            else if (bytes.length === 16) h = intHash64(leBig(bytes, 0, 8) ^ leBig(bytes, 8, 8))
            else h = intHash64(leBig(bytes, 0, 8) ^ leBig(bytes, 8, 8) ^ leBig(bytes, 16, 8) ^ leBig(bytes, 24, 8))
            map.insert(`${h}|${valueKey(x)}`, x, h, toNumber(x) === 0)
          } else {
            const bytes = unionKeyBytes(x, t)
            map.insert(bytesKey(bytes), x, refHash(bytes), bytes.length === 0)
          }
        }
      }
      // NULL is written once, after every value.
      const out = map.values()
      if (hasNull) out.push(null)
      return out
    },
  },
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
    // range needs the raw argument types: Nullable is rejected, and a NULL argument short-circuits.
    nulls: 'skip',
    ret: (a, env) => {
      if (a.some((x) => bare(x.type).base === 'Nothing')) return T('Nullable(Nothing)')
      // Before 24.1 any Nullable argument is rejected; later only a NULL value inside one is.
      if (Number.parseInt(env?.version ?? '', 10) < 24 && a.some((x) => hasNullable(x.type)))
        throw new CHError(43, 'Arguments of function range cannot be Nullable')
      // Only integers up to 64 bits are accepted; 128/256-bit arguments are an illegal column.
      if (a.some((x) => /^U?Int(128|256)$/.test(bare(x.type).base))) throw new CHError(44, 'Illegal type of argument of function range')
      // An IPv4 address is its UInt32 everywhere a number is expected.
      const norm = (x: Arg) => (bare(x.type).base === 'IPv4' ? T('UInt32') : x.type)
      const t = supertype(a.map((x) => bare(norm(x))))
      if (!t || !a.every((x) => isInt(norm(x)) || bare(x.type).base === 'Bool')) throw illegal('range', (a.find((x) => !isInt(norm(x))) ?? (a[0] as Arg)).type)
      return { base: 'Array', args: [t] }
    },
    run: (v, a, ret) => {
      // A NULL value: plain NULL returns NULL, a NULL inside a Nullable argument is an error (36 from 24.1).
      if (v.some((x) => x === null)) {
        if (v.some((x, i) => x === null && hasNullable((a[i] as Arg).type) && bare((a[i] as Arg).type).base !== 'Nothing'))
          throw new CHError(36, 'Arguments of function range cannot be Nullable')
        return null
      }
      // An IPv4 value is a dotted quad; it counts as its UInt32.
      const asBig = (x: unknown) => (typeof x === 'string' ? BigInt(x.split('.').reduce((s, p) => s * 256 + Number(p), 0)) : BigInt(x as bigint))
      const [s, e, step] = (v.length === 1 ? [0, v[0], 1] : [v[0], v[1], v[2] ?? 1]).map(asBig)
      if (!step) throw new CHError(36, 'The third argument of function range must not be zero')
      // A negative step walks down from the start to the end (exclusive).
      const [sb, eb, st] = [s as bigint, e as bigint, step as bigint]
      const n = st > 0n ? (eb > sb ? (eb - sb + st - 1n) / st : 0n) : eb < sb ? (sb - eb - st - 1n) / -st : 0n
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
  array: {
    ret: (a, env) => {
      const major = env ? Number.parseInt(env.version, 10) : 999
      const st = supertype(
        a.map((x) => x.type),
        major
      )
      // 23.x has no 128-bit supertype for a signed/unsigned 64-bit mix of literal types.
      if (major < 24 && st && hasInt128(st) && !a.some((x) => hasWideInt(x.type))) throw new CHError(386, 'There is no supertype for array elements')
      // Before Variant (26.x) a mix with no common type is an error, not a String fallback.
      if (!st && major < 26) throw new CHError(386, 'There is no supertype for array elements')
      const el = st ?? (major >= 26 ? (variantOf(a.map((x) => x.type)) ?? S) : S)
      const narrow = a.every((x) => x.konst) && !a.some((x) => hasWideInt(x.type))
      return {
        base: 'Array',
        args: [
          narrow
            ? narrowWide(
                el,
                a.map((x) => x.value)
              )
            : el,
        ],
      }
    },
    run: (v, a, ret) => {
      const el = inner(ret)
      if (bare(el).base !== 'Variant') return v
      // Keep the alternative each element came from: a Date and a UInt8 are both numbers.
      return v.map((x, i) => {
        if (x === null || x === undefined) return x
        const src = bare((a[i] as Arg).type)
        const alt = variantAlternatives(el).find((t) => typeToString(bare(t)) === typeToString(src)) ?? variantMatch(x, el)
        return alt ? new VariantValue(x, alt) : x
      })
    },
    nulls: 'skip',
  },
  map: {
    // A NULL value is a NULL map element, not a NULL map.
    nulls: 'skip',
    ret: (a, env) => {
      const major = env ? Number.parseInt(env.version, 10) : 999
      const all = a.every((x) => x.konst) && !a.some((x) => hasWideInt(x.type))
      const kt = supertype(
        a.filter((_, i) => i % 2 === 0).map((x) => x.type),
        major
      )
      const vt = supertype(
        a.filter((_, i) => i % 2 === 1).map((x) => x.type),
        major
      )
      // 23.x has no 128-bit supertype for a signed/unsigned 64-bit mix of literal types.
      if (major < 24 && (!kt || !vt)) throw new CHError(386, 'There is no supertype for map elements')
      if (major < 24) {
        for (const x of [kt, vt]) if (x && hasInt128(x) && !a.some((y) => hasWideInt(y.type))) throw new CHError(386, 'There is no supertype for map elements')
      }
      const k = kt ?? S
      const val = vt ?? S
      return {
        base: 'Map',
        args: [
          all
            ? narrowWide(
                k,
                a.filter((_, i) => i % 2 === 0).map((x) => x.value)
              )
            : k,
          all
            ? narrowWide(
                val,
                a.filter((_, i) => i % 2 === 1).map((x) => x.value)
              )
            : val,
        ],
      }
    },
    run: (v) => {
      const m = new Map()
      for (let i = 0; i + 1 < v.length; i += 2) m.set(v[i], v[i + 1])
      return m
    },
  },
  mapFromArrays: {
    args: [2, 2],
    ret: (a) => {
      const ks = bare((a[0] as Arg).type)
      const vs = bare((a[1] as Arg).type)
      if (!isArray(ks) || !isArray(vs)) throw illegal('mapFromArrays', !isArray(ks) ? ks : vs)
      return { base: 'Map', args: [inner(ks), inner(vs)] }
    },
    run: (v) => {
      const m = new Map<unknown, unknown>()
      const ks = v[0] as unknown[]
      const vs = v[1] as unknown[]
      ks.forEach((k, i) => {
        m.set(k, vs[i])
      })
      return m
    },
  },
  getSubcolumn: {
    args: [2, 2],
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (!isTuple(t)) throw illegal('getSubcolumn', t)
      const name = a[1]?.konst && typeof a[1].value === 'string' ? a[1].value : undefined
      if (name === undefined) throw new CHError(44, 'Second argument for function getSubcolumn must be a constant string')
      const el = tupleElements(t).find((e) => e.name === name)
      if (!el) throw new CHError(47, `Unknown subcolumn ${name}`)
      return el.type
    },
    run: (v, a) => {
      const idx = tupleElements(bare((a[0] as Arg).type)).findIndex((e) => e.name === str(v[1]))
      return (v[0] as unknown[])[idx]
    },
  },
  mapKeys: { ret: (a) => ({ base: 'Array', args: [inner(bare((a[0] as Arg).type), 0)] }), run: (v) => [...(v[0] as Map<unknown, unknown>).keys()] },
  mapValues: { ret: (a) => ({ base: 'Array', args: [inner(bare((a[0] as Arg).type), 1)] }), run: (v) => [...(v[0] as Map<unknown, unknown>).values()] },
  mapContainsKey: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (t.base !== 'Map') throw illegal('mapContainsKey', t)
      return U8
    },
    run: (v) => ([...(v[0] as Map<unknown, unknown>).keys()].some((k) => compareValues(k, v[1]) === 0) ? 1 : 0),
  },
  mapEntries: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (t.base !== 'Map') throw illegal('mapEntries', t)
      return {
        base: 'Array',
        args: [
          {
            base: 'Tuple',
            args: [
              { field: 'key', type: inner(t, 0) },
              { field: 'value', type: inner(t, 1) },
            ],
          },
        ],
      }
    },
    run: (v) => [...(v[0] as Map<unknown, unknown>)].map(([k, x]) => [k, x]),
  },
  mapRemove: {
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (t.base !== 'Map') throw illegal('mapRemove', t)
      return (a[0] as Arg).type
    },
    run: (v) => {
      const m = new Map(v[0] as Map<unknown, unknown>)
      for (const k of [...m.keys()]) if (compareValues(k, v[1]) === 0) m.delete(k)
      return m
    },
  },
  // Time-series tags are read as a map or an array of (key, value) pairs.
  timeSeriesTagsToGroup: {
    args: [1, 1],
    ret: () => U64,
    run: (v) => {
      const tags = tagsOf(v[0]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      let h = 14695981039346656037n
      for (const [k, x] of tags)
        for (const ch of `${k}=${x};`) {
          h ^= BigInt(ch.codePointAt(0) as number)
          h = (h * 1099511628211n) & 0xffffffffffffffffn
        }
      return tags.length ? h : 0
    },
    nulls: 'skip',
  },
  timeSeriesTagsToMap: {
    args: [1, 1],
    ret: () => T('Map(String, String)'),
    run: (v) => new Map(tagsOf(v[0])),
    nulls: 'skip',
  },
  toTypeName: {
    ret: fixed(S),
    run: (_v, a, _r, env) => (Number.parseInt(env.version, 10) >= 24 ? typeNameMultiline((a[0] as Arg).type) : typeToString((a[0] as Arg).type)),
    nulls: 'skip',
  },
  toLowCardinality: { ret: (a) => ({ base: 'LowCardinality', args: [(a[0] as Arg).type] }), run: (v) => v[0] },
  // defaultValueOfTypeName: the default value of the type named by a constant string.
  defaultValueOfTypeName: {
    args: [1, 1],
    ret: (a) => {
      const arg = a[0] as Arg
      if (!isStringType(bare(arg.type))) throw illegal('defaultValueOfTypeName', arg.type)
      if (!arg.konst || typeof arg.value !== 'string') throw new CHError(44, 'Argument of function defaultValueOfTypeName must be a constant string')
      try {
        return parseType(arg.value)
      } catch {
        throw new CHError(50, `Unknown data type family: ${arg.value}`)
      }
    },
    run: (_v, _a, r) => defaultValue(r),
  },
  toUUID: {
    ret: fixed(T('UUID')),
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      // A number does not convert to UUID on the server.
      if (isNumber(t) || t.base === 'Bool') throw new CHError(48, `Conversion from ${typeToString(t)} to UUID is not supported`)
      return str(v[0])
    },
  },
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
  materialize: { ret: (a) => (a[0] as Arg).type, run: (v) => v[0], nulls: 'skip' },
}

// The old planner names these aliases after the function they share, not the name written.
FUNCTIONS.vectorSum = FUNCTIONS.tuplePlus as ScalarDef
FUNCTIONS.vectorDifference = FUNCTIONS.tupleMinus as ScalarDef
FUNCTIONS.scalarProduct = FUNCTIONS.dotProduct as ScalarDef

// SQL-standard spellings: char_length counts characters, power is pow.
FUNCTIONS.power = FUNCTIONS.pow as ScalarDef
FUNCTIONS.char_length = FUNCTIONS.lengthUTF8 as ScalarDef
FUNCTIONS.character_length = FUNCTIONS.lengthUTF8 as ScalarDef
// MySQL spellings.
FUNCTIONS.to_base64 = FUNCTIONS.base64Encode as ScalarDef
FUNCTIONS.from_base64 = FUNCTIONS.base64Decode as ScalarDef
FUNCTIONS.isnull = FUNCTIONS.isNull as ScalarDef
FUNCTIONS.instr = FUNCTIONS.positionCaseInsensitive as ScalarDef
FUNCTIONS.mod = FUNCTIONS.modulo as ScalarDef
FUNCTIONS.moduloOrZero = {
  ...(FUNCTIONS.modulo as ScalarDef),
  run: (v, a, r, env) => {
    if (toNumber(v[1]) === 0) return isFloat(bare(r)) ? 0 : wrapInt(0, r)
    return (FUNCTIONS.modulo as ScalarDef).run(v, a, r, env)
  },
} as ScalarDef

// intDivOrZero gains tuple support; before 24.1 a tuple argument divides as Float64 (or NULL by zero).
const intDivOrZeroBase = TEXT_FUNCTIONS.intDivOrZero as ScalarDef
FUNCTIONS.intDivOrZero = {
  ret: (a, env) => {
    if (isArray(a[0]?.type as CHType) || isArray(a[1]?.type as CHType)) return arith('intDiv').ret(a, env)
    if (!isTuple(a[0]?.type as CHType)) return intDivOrZeroBase.ret(a, env)
    if (Number.parseInt(env?.version ?? '', 10) < 24) return { base: 'Tuple', args: tupleElements(bare((a[0] as Arg).type)).map(() => F64) }
    return tupleElementwise('intDiv', 'intDivOrZero').ret(a, env)
  },
  run: (v, a, r, env) => {
    const xt = bare((a[0] as Arg).type)
    const yt = bare((a[1] as Arg).type)
    if (isArray(xt) || isArray(yt)) {
      const xs = isArray(xt) ? (v[0] as unknown[]) : null
      const ys = isArray(yt) ? (v[1] as unknown[]) : null
      const ex = isArray(xt) ? inner(xt) : xt
      const ey = isArray(yt) ? inner(yt) : yt
      const er = bare(r).base === 'Array' ? inner(r) : r
      const n = (xs ?? ys)!.length
      return Array.from({ length: n }, (_, i) => {
        const xi = xs ? xs[i] : v[0]
        const yi = ys ? ys[i] : v[1]
        if (toNumber(yi) === 0) return wrapInt(0, er)
        return arithOne('intDiv', xi, bare(ex), yi, bare(ey), er, env, a)
      })
    }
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

/** Element-wise intDiv/modulo of a tuple with a tuple or a number; OrZero turns a zero divisor into 0. */
function tupleByNumber(name: string, op: string, byNumber: boolean, orZero: boolean): ScalarDef {
  const base = arith(op)
  return zeroArg(
    {
      ret: (a, env) => {
        if (a.length !== 2) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}, should be 2`)
        const t0 = bare((a[0] as Arg).type)
        const t1 = bare((a[1] as Arg).type)
        if (byNumber ? t0.base !== 'Tuple' : t0.base !== 'Tuple' && t1.base !== 'Tuple') throw illegal(name, (a[0] as Arg).type, 1)
        const major = Number.parseInt(env?.version ?? '', 10)
        const e0 = t0.base === 'Tuple' ? tupleElements(t0) : null
        const e1 = t1.base === 'Tuple' ? tupleElements(t1) : null
        const els = e0 ?? (e1 as NonNullable<typeof e1>)
        return {
          base: 'Tuple',
          args: els.map((_e, i) =>
            arithmeticType(op, e0 ? (e0[i] as { type: CHType }).type : (a[0] as Arg).type, e1 ? (e1[i] as { type: CHType }).type : (a[1] as Arg).type, major)
          ),
        }
      },
      run: (v, a, ret, env) => {
        const div = v[1]
        const zero = (d: unknown) => Number(d) === 0
        if (orZero && (Array.isArray(div) ? div.some(zero) : zero(div))) {
          const xs = Array.isArray(v[0]) ? (v[0] as unknown[]) : null
          if (!xs) return 0
          return xs.map((x, i) => {
            const d = Array.isArray(div) ? div[i] : div
            return zero(d) ? 0 : Math.trunc(toNumber(x) / Number(d))
          })
        }
        return base.run!(v, a, ret, env)
      },
    },
    (env) => (name === 'tupleIntDivOrZero' && Number.parseInt(env?.version ?? '', 10) >= 26 ? 35 : 42)
  )
}

/** date_bin/time_bucket: toStartOfInterval anchored at an origin (the epoch by default). */
function intervalBin(): ScalarDef {
  const base = FUNCTIONS.toStartOfInterval as ScalarDef
  return {
    args: [2, 3],
    ret: (a, env) => {
      if (a.length < 2) throw new CHError(42, "Number of arguments for function date_bin doesn't match: passed 0")
      const st = base.ret(a.slice(0, 2), env)
      return a[2] ? (supertype([st, (a[2] as Arg).type]) ?? st) : st
    },
    run: (v, a, ret, env) => {
      if (v.length < 3) return base.run(v, a, ret, env)
      const t = bare((a[0] as Arg).type)
      const ot = bare((a[2] as Arg).type)
      const it = (a[1] as Arg).type
      const kind = bare(it).base.replace(/^Interval/, '')
      const count = toNumber(v[1])
      const tz = typeTimezone(t) ?? argText(a[2]) ?? env.tz
      const x = toEpochSeconds(v[0], t, tz)
      const o = toEpochSeconds(v[2], ot, tz)
      // The origin keeps its own units (days for a Date); comparisons are in seconds.
      const at = (units: number) => addInterval(toNumber(v[2]), ot, units, it, 1, ret, tz) as number
      const secs = (z: number) => (isDate(ret) ? z * DAY : z)
      if (CAL_UNITS.has(kind)) {
        const cx = civil(x, tz)
        const co = civil(o, tz)
        const perUnit = kind === 'Year' ? 12 : kind === 'Quarter' ? 3 : 1
        let units = Math.floor(((cx.y - co.y) * 12 + (cx.m - co.m)) / perUnit)
        while (units > 0 && secs(at(units)) > x) units--
        return at(Math.floor(units / count) * count)
      }
      let units = Math.floor((x - o) / intervalSeconds(it))
      units = Math.floor(units / count) * count
      return at(units)
    },
  }
}

let uuidLastMs = -1
let uuidCounter = 0 /** UUIDv7 with a monotonic counter, so calls in the same millisecond still compare in call order. */
const uuidV7Run: NonNullable<ScalarDef['run']> = (v) => {
  const ms = Math.floor(toNumber(v[0]) * 1000)
  if (ms === uuidLastMs) uuidCounter++
  else {
    uuidLastMs = ms
    uuidCounter = 0
  }
  const bytes = new Uint8Array(16)
  let t = ms
  for (let i = 5; i >= 0; i--) {
    bytes[i] = t & 0xff
    t = Math.floor(t / 256)
  }
  const counter = uuidCounter & 0xfff
  bytes[6] = 0x70 | (counter >> 8)
  bytes[7] = counter & 0xff
  bytes[8] = 0x80 | Math.floor(Math.random() * 0x40)
  for (let i = 9; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  const h = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

const MORE_FUNCTIONS: Record<string, ScalarDef> = {
  // NULL-safe comparison: NULL is a value of its own, so (NULL, NULL) is equal and (NULL, 1) is distinct.
  isDistinctFrom: {
    nulls: 'skip',
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function isDistinctFrom doesn't match: passed ${a.length}`)
      return U8
    },
    run: (v) => (nullSafeEqual(v[0], v[1]) ? 0 : 1),
  },
  isNotDistinctFrom: {
    nulls: 'skip',
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function isNotDistinctFrom doesn't match: passed ${a.length}`)
      return U8
    },
    run: (v) => (nullSafeEqual(v[0], v[1]) ? 1 : 0),
  },
  // The pattern must match the whole string (unlike match, which searches).
  similarTo: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function similarTo doesn't match: passed ${a.length}`)
      return U8
    },
    run: (v) => (re2(`^(?:${str(v[1])})$`).test(str(v[0])) ? 1 : 0),
  },
  notSimilarTo: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function notSimilarTo doesn't match: passed ${a.length}`)
      return U8
    },
    run: (v) => (re2(`^(?:${str(v[1])})$`).test(str(v[0])) ? 0 : 1),
  },
  timeSeriesPrometheusValueToString: { ret: oneNum(S), run: (v) => String(toNumber(v[0])) },
  // KQL names for the arithmetic functions; a scalar argument maps over an array.
  // The same arithmetic as modulo, registered under its own name (the old planner names it as written).
  moduloLegacy: {
    ...arith('modulo'),
    // The legacy result keeps only the right operand's width (moduloLegacy(-199, 200) is Int8).
    ret: (a, env) => {
      const x = bare(a[0]?.type as CHType)
      const y = bare(a[1]?.type as CHType)
      if (isInt(x) && isInt(y)) return intType(!isUnsigned(x) && x.base !== 'Bool', Math.min(64, bits(y)))
      return arith('modulo').ret(a, env)
    },
    // The legacy remainder is wrapped to that narrower type (-199 % 200 as Int8 is 57).
    run: (v, a, ret, env) => {
      const r = arith('modulo').run(v, a, ret, env)
      return typeof r === 'number' && isInt(ret) ? wrapInt(r, ret) : r
    },
  },
  kqlMultiply: arithMap('kqlMultiply', 'multiply'),
  kqlDivide: arithMap('kqlDivide', 'divide', (x, y) => (isInt(x) && isInt(y) ? 'intDiv' : 'divide')),
  divideExact: arithMap('divideExact', 'divide', (x, y) => (isInt(x) && isInt(y) ? 'intDiv' : 'divide')),
  // avg2 is the mean of its arguments in their common type (integers truncate).
  avg2: {
    nulls: 'skip',
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function avg2 doesn't match: passed 0")
      const types = a.map((x) => x.type)
      const real = types.filter((t) => bare(t).base !== 'Nothing')
      const st = real.length ? (supertype(real) ?? (real[0] as CHType)) : T('Nothing')
      const b = bare(st)
      const out = isFloat(b) || isDecimal(b) ? F64 : b
      return types.some((t) => hasNullable(t) || bare(t).base === 'Nothing') ? makeNullable(out) : out
    },
    run: (v, a, r) => {
      const xs = v.filter((x) => x !== null).map(toNumber)
      if (!xs.length) return null
      const avg = xs.reduce((s, x) => s + x, 0) / xs.length
      void a
      return isInt(r) ? wrapInt(avg, r) : avg
    },
  },
  // Parses "k1=v1,k2=v2" into a Map.
  extractKeyValuePairs: keyValuePairs('extractKeyValuePairs'),
  extractKeyValuePairsWithEscaping: keyValuePairs('extractKeyValuePairsWithEscaping'),
  // arrayElementOrNull: the element (or NULL when the index is out of range), never an error.
  arrayElementOrNull: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function arrayElementOrNull doesn't match: passed ${a.length}`)
      const t = bare((a[0] as Arg).type)
      if (t.base === 'Map') return makeNullable(inner(t, 1))
      if (t.base === 'Array') {
        const el = makeNullable(inner(t))
        return isArray(bare((a[1] as Arg).type)) ? { base: 'Array', args: [el] } : el
      }
      return T('Nullable(Nothing)')
    },
    run: (v) => {
      const arr = v[0]
      if (arr instanceof Map) return arr.has(v[1]) ? arr.get(v[1]) : null
      const at = (i: unknown): unknown => {
        const n = toNumber(i)
        const j = n < 0 ? (arr as unknown[]).length + n : n - 1
        return j >= 0 && j < (arr as unknown[]).length ? (arr as unknown[])[j] : null
      }
      return Array.isArray(v[1]) ? (v[1] as unknown[]).map(at) : at(v[1])
    },
  },
  // The *Ranked variants rank a flat array; the depth argument only matters for nested arrays.
  arrayEnumerateDenseRanked: rankedArray('arrayEnumerateDenseRanked', true),
  arrayEnumerateUniqRanked: rankedArray('arrayEnumerateUniqRanked', false),
  // RFC 3492 punycode; IDNA adds the xn-- prefix per label.
  punycodeEncode: { ret: oneArgString('punycodeEncode'), run: (v) => punyEncode(str(v[0])) },
  punycodeDecode: {
    ret: oneArgString('punycodeDecode'),
    run: (v) => {
      const r = punyDecode(str(v[0]))
      if (r === null) throw new CHError(36, `Cannot decode punycode: ${str(v[0])}`)
      return r
    },
  },
  tryPunycodeDecode: { ret: oneArgString('tryPunycodeDecode'), run: (v) => punyDecode(str(v[0])) ?? '' },
  idnaEncode: { ret: oneArgString('idnaEncode'), run: (v) => idna(str(v[0]), true) },
  idnaDecode: { ret: oneArgString('idnaDecode'), run: (v) => idna(str(v[0]), false) },
  tryIdnaEncode: { ret: oneArgString('tryIdnaEncode'), run: (v) => idna(str(v[0]), true) },
  caseFoldUTF8: { ret: oneArgString('caseFoldUTF8'), run: (v) => str(v[0]).toLowerCase() },
  removeDiacriticsUTF8: {
    ret: oneArgString('removeDiacriticsUTF8'),
    run: (v) =>
      str(v[0])
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, ''),
  },
  isValidASCII: { ret: oneArgString('isValidASCII', U8), run: (v) => (asciiText(str(v[0])) ? 1 : 0) },
  __divideIntegers: arith('intDiv'),
  tumbleStart: intervalWindow('tumbleStart', 'start'),
  tumbleEnd: intervalWindow('tumbleEnd', 'end'),
  tumble: intervalWindow('tumble', 'tuple'),
  hopStart: intervalWindow('hopStart', 'hopStart'),
  hopEnd: intervalWindow('hopEnd', 'hopEnd'),
  hop: intervalWindow('hop', 'hopTuple'),
  // Iceberg partitions: counts since 1970 of the unit (54 is 2024 as a year).
  // digits(number[, offset[, length]]): a window over the decimal digits, 1-based from the left.
  digits: {
    ret: (a) => {
      if (a.length < 2 || a.length > 3) throw new CHError(42, `Number of arguments for function digits doesn't match: passed ${a.length}, should be 2 to 3`)
      for (const x of a) {
        const t = bare(x.type)
        if (!isInt(t) && !isNothing(t)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument of function digits`)
      }
      return a.some((x) => hasNullable(x.type)) ? makeNullable(U64) : U64
    },
    nulls: 'skip',
    run: (v) => {
      if (v.some((x) => x === null || x === undefined)) return null
      const num = BigInt.asUintN(64, toBig(v[0]))
      const total = BigInt(num.toString().length)
      const offset = toBig(v[1])
      const hasLength = v.length > 2
      let length = hasLength ? toBig(v[2]) : 0n
      if (offset === 0n) throw new CHError(69, 'Indices in number are 1-based')
      let first = offset > 0n ? offset : total + offset + 1n
      if (first > total) return 0n
      let count: bigint
      if (!hasLength) {
        first = first < 1n ? 1n : first
        count = total - first + 1n
      } else if (length === 0n) {
        return 0n
      } else if (length < 0n) {
        const last = total + length
        if (last < 1n) return 0n
        first = first < 1n ? 1n : first
        if (last < first) return 0n
        count = last - first + 1n
      } else {
        if (first <= 0n) {
          const skipped = 1n - first
          if (length <= skipped) return 0n
          length -= skipped
          first = 1n
        }
        count = length < total - first + 1n ? length : total - first + 1n
      }
      const suffix = total - first - count + 1n
      const shifted = num / 10n ** suffix
      return count >= 20n ? shifted : shifted % 10n ** count
    },
  },
  // kqlBin(value, step): Kusto's bin(), rounding down to a multiple of step.
  kqlBin: {
    ret: (a, env) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function kqlBin doesn't match: passed ${a.length}, should be 2`)
      const [x, y] = a as [Arg, Arg]
      if (!isNumber(bare(x.type)) || !isNumber(bare(y.type))) throw new CHError(43, 'Illegal type of argument of function kqlBin')
      if (isFloat(bare(x.type)) || isFloat(bare(y.type))) return F64
      // The unsigned chain intDiv then multiply widens the way the server's does (UInt8 -> UInt16).
      const quotient = (FUNCTIONS.intDiv as ScalarDef).ret([x, y], env)
      return (FUNCTIONS.multiply as ScalarDef).ret([{ ...x, type: quotient }, y], env)
    },
    run: (v, a) => {
      const [x, y] = v as [unknown, unknown]
      const ft = isFloat(bare((a[0] as Arg).type)) || isFloat(bare((a[1] as Arg).type))
      if (ft) {
        const step = Number(y)
        if (step < 0) return null
        return step === 0 ? Number(x) : Math.floor(Number(x) / step) * step
      }
      const step = toBig(y)
      if (step < 0n) return null
      if (step === 0n) return v[0]
      // intDiv truncates toward zero, so a negative value with a positive step needs one more step down.
      let q = toBig(x) / step
      if (toBig(x) < 0n && toBig(x) % step !== 0n) q -= 1n
      const r = q * step
      return (INT_BITS[bare((a[0] as Arg).type).base] ?? 64) > 64 ? r : Number(r)
    },
  },
  icebergDay: icebergPart(DAY),
  icebergHour: icebergPart(3600),
  icebergMonth: {
    ret: oneNum(T('Int32')),
    run: (v, a, _r, env) => {
      const c = civil(epochOf(v[0], a, env), tzOf(a, env))
      return (c.y - 1970) * 12 + c.m - 1
    },
  },
  icebergYear: {
    ret: oneNum(T('Int32')),
    run: (v, a, _r, env) => civil(epochOf(v[0], a, env), tzOf(a, env)).y - 1970,
  },
  mapConcat: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function mapConcat doesn't match: passed 0")
      return (a[0] as Arg).type
    },
    run: (v) => {
      const out = new Map<unknown, unknown>()
      for (const x of v) for (const [k, y] of x as Map<unknown, unknown>) out.set(k, y)
      return out
    },
  },
  mapContainsKeyLike: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function mapContainsKeyLike doesn't match: passed ${a.length}`)
      return U8
    },
    run: (v) => {
      const rx = likeToRegex(str(v[1]), 's')
      return [...(v[0] as Map<unknown, unknown>).keys()].some((k) => rx.test(String(k))) ? 1 : 0
    },
  },
  mapExtractKeyLike: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function mapExtractKeyLike doesn't match: passed ${a.length}`)
      return (a[0] as Arg).type
    },
    run: (v) => {
      const rx = likeToRegex(str(v[1]), 's')
      return new Map([...(v[0] as Map<unknown, unknown>)].filter(([k]) => rx.test(String(k))))
    },
  },
  mapSort: sortedMap(false),
  mapReverseSort: sortedMap(true),
  tupleConcat: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function tupleConcat doesn't match: passed 0")
      return { base: 'Tuple', args: a.flatMap((x) => tupleElements(bare(x.type)).map((e) => e.type)) }
    },
    run: (v) => v.flatMap((x) => x as unknown[]),
  },
  // The zero-argument error is 35 here, and the element-wise work is the ordinary arithmetic.
  tupleIntDiv: zeroArg(arith('intDiv'), (env) => (Number.parseInt(env?.version ?? '', 10) < 26 ? 42 : 35)),
  tupleModulo: zeroArg(arith('modulo'), (env) => (Number.parseInt(env?.version ?? '', 10) < 26 ? 42 : 35)),
  tupleIntDivOrZero: tupleByNumber('tupleIntDivOrZero', 'intDiv', false, true),
  tupleIntDivByNumber: tupleByNumber('tupleIntDivByNumber', 'intDiv', true, false),
  tupleIntDivOrZeroByNumber: tupleByNumber('tupleIntDivOrZeroByNumber', 'intDiv', true, true),
  tupleModuloByNumber: tupleByNumber('tupleModuloByNumber', 'modulo', true, false),
  timeDiff: {
    args: [2, 2],
    ret: fixed(I64),
    run: (v, a, _r, env) =>
      Math.floor(toEpochSeconds(v[1], (a[1] as Arg).type, typeTimezone((a[1] as Arg).type) ?? env.tz)) -
      Math.floor(toEpochSeconds(v[0], (a[0] as Arg).type, typeTimezone((a[0] as Arg).type) ?? env.tz)),
  },
  greatCircleAngle: {
    args: [4, 4],
    ret: (a) => {
      if (a.length !== 4) throw new CHError(42, `Number of arguments for function greatCircleAngle doesn't match: passed ${a.length}, should be 4`)
      a.forEach((x, i) => {
        if (!isInt(x.type) && !isFloat(x.type)) throw illegal('greatCircleAngle', x.type, i + 1)
      })
      return F64
    },
    run: (v) => {
      const [lon1, lat1, lon2, lat2] = v.map(toNumber) as [number, number, number, number]
      return sphereAngle(lon1, lat1, lon2, lat2)
    },
  },
  greatCircleDistance: {
    args: [4, 4],
    ret: (a, env) => {
      if (a.length !== 4) throw new CHError(42, `Number of arguments for function greatCircleDistance doesn't match: passed ${a.length}, should be 4`)
      a.forEach((x, i) => {
        if (!isInt(x.type) && !isFloat(x.type)) throw illegal('greatCircleDistance', x.type, i + 1)
      })
      // 23.3 returned Float32.
      return Number.parseInt(env?.version ?? '', 10) < 24 ? T('Float32') : F64
    },
    run: (v) => {
      // Spherical distance in meters (Earth radius 6371 km).
      const [lon1, lat1, lon2, lat2] = v.map((x) => (toNumber(x) * Math.PI) / 180) as [number, number, number, number]
      const dLat = lat2 - lat1
      const dLon = lon2 - lon1
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
      return 2 * 6371000 * Math.asin(Math.sqrt(h))
    },
  },
  // date_bin / time_bucket: toStartOfInterval anchored at an origin (the epoch by default).
  date_bin: intervalBin(),
  time_bucket: intervalBin(),
  current_schemas: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function current_schemas doesn't match: passed ${a.length}, should be 1`)
      if (bare((a[0] as Arg).type).base !== 'Bool') throw illegal('current_schemas', (a[0] as Arg).type)
      return { base: 'Array', args: [S] }
    },
    run: () => ['default'],
  },
  // flatten/arrayFlatten: nested arrays become one flat array.
  flatten: {
    args: [1, 1],
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      if (!isArray(t)) throw illegal('flatten', t)
      let el = inner(t)
      while (bare(el).base === 'Array') el = inner(bare(el))
      return { base: 'Array', args: [el] }
    },
    run: (v, a) => {
      const out: unknown[] = []
      const go = (x: unknown, t: CHType): void => {
        const b = bare(t)
        if (b.base === 'Array' && Array.isArray(x)) for (const y of x) go(y, inner(b))
        else out.push(x)
      }
      go(v[0], (a[0] as Arg).type)
      return out
    },
  },
  // UUIDv7: a 48-bit millisecond timestamp, a version nibble, a monotonic counter and random bits.
  dateTimeToUUIDv7: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function dateTimeToUUIDv7 doesn't match: passed ${a.length}, should be 1`)
      if (!isDateTime((a[0] as Arg).type) && !isDateTime64((a[0] as Arg).type)) throw illegal('dateTimeToUUIDv7', (a[0] as Arg).type)
      return T('UUID')
    },
    run: uuidV7Run,
    stateful: () => uuidV7Run,
  },
  printf: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function printf doesn't match: passed 0")
      return S
    },
    run: (v) => {
      let i = 1
      return str(v[0]).replace(/%([-+ 0#]*\d*(?:\.\d+)?)([diouxXeEfFgGsc%])/g, (m, _flags: string, conv: string) => {
        if (conv === '%') return '%'
        const x = v[i++]
        if (x === undefined) return m
        switch (conv) {
          case 'd':
          case 'i':
            return String(Math.trunc(toNumber(x)))
          case 'u':
            return String(Math.trunc(toNumber(x)) >>> 0)
          case 'f':
          case 'F':
            return String(toNumber(x))
          case 'x':
            return Math.trunc(toNumber(x)).toString(16)
          case 'X':
            return Math.trunc(toNumber(x)).toString(16).toUpperCase()
          case 'o':
            return Math.trunc(toNumber(x)).toString(8)
          default:
            return str(x)
        }
      })
    },
  },
  // Snowflake: milliseconds since the epoch in the top 42 bits.
  dateTimeToSnowflakeID: snowflakeFrom(),
  dateTime64ToSnowflakeID: snowflakeFrom(),
  snowflakeIDToDateTime: {
    ret: oneNum(T('DateTime')),
    run: (v) => Number(BigInt.asUintN(32, (toBig(v[0]) >> 22n) / 1000n)),
  },
  snowflakeIDToDateTime64: {
    ret: oneNum(T('DateTime64(3)')),
    run: (v) => Number(toBig(v[0]) >> 22n) / 1000,
  },
  // Two-bit masks used by the analyzer's boolean short-circuit: bit 0 combines with the
  // function's operation and bit 1 with the opposite one (AND: 0=and, 1=or; OR: 0=or, 1=and).
  ...(() => {
    const mask = (and: boolean, name: string): ScalarDef => ({
      args: [2, 2],
      ret: () => U8,
      run: (v, a) => {
        const ts = a.map((x) => bare(x.type))
        if (!ts.every(isNumber))
          throw new CHError(43, `Illegal types ${typeToString(ts[0] as CHType)} and ${typeToString(ts[1] as CHType)} of arguments of function ${name}`)
        if (!ts.every((t) => t.base === 'UInt8')) throw new CHError(36, `It's a bug! Only UInt8 type is supported by ${name}`)
        const [x, y] = v.map((n) => toNumber(n) & 0xff) as [number, number]
        return and ? ((x | y) & 2) | (x & y & 1) : ((x | y) & 1) | (x & y & 2)
      },
    })
    return { __bitBoolMaskAnd: mask(true, '__bitBoolMaskAnd'), __bitBoolMaskOr: mask(false, '__bitBoolMaskOr') }
  })(),
  // Internal filter helper: (filter id, value) always accepts, as long as the id is a String.
  __applyFilter: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function __applyFilter doesn't match: passed ${a.length}, should be 2`)
      if (!isStringType((a[0] as Arg).type)) throw new CHError(43, "First argument of function '__applyFilter' must be a String filter id")
      return U8
    },
    run: () => 1,
  },
  bitNot: {
    ret: (a, env) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function bitNot doesn't match: passed ${a.length}`)
      const t = bare((a[0] as Arg).type)
      // A FixedString keeps its type: its bytes are complemented as a bit set (IPv6 addresses).
      if (t.base === 'FixedString') return t
      if (isStringType(t)) {
        if (Number.parseInt(env?.version ?? '', 10) < 24) throw illegal('bitNot', (a[0] as Arg).type)
        return S
      }
      if (t.base === 'Float32') return T('Int32')
      if (isFloat(t) || isDecimal(t)) return T('Int64')
      return t.base === 'Bool' ? U8 : t
    },
    run: (v, a, r) => {
      const at = bare((a[0] as Arg).type)
      if (isStringType(at)) {
        const bytes = stringBytes(String(v[0]))
        const n = at.base === 'FixedString' ? Number((at.args[0] as { lit: string }).lit) : bytes.length
        return bytesString(Uint8Array.from({ length: n }, (_, i) => ~(bytes[i] ?? 0) & 0xff))
      }
      // A wide value is complemented as the integer it is, not as its rounded double.
      if (typeof v[0] === 'bigint') {
        const width = INT_BITS[bare(r).base] ?? (bare(r).base === 'IPv6' ? 128 : 64)
        return narrow(isUnsigned(r) || bare(r).base === 'IPv6' ? BigInt.asUintN(width, ~v[0]) : BigInt.asIntN(width, ~v[0]))
      }
      return wrapInt(~Math.trunc(toNumber(v[0])), r)
    },
  },
  // RFC 4648 base32 (upper case, no padding).
  base32Encode: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function base32Encode doesn't match: passed 0")
      return S
    },
    run: (v) => {
      const bytes = stringBytes(str(v[0]))
      let out = ''
      let bits = 0
      let val = 0
      for (const b of bytes) {
        val = ((val << 8) | b) >>> 0
        bits += 8
        while (bits >= 5) {
          bits -= 5
          out += BASE32[Math.floor(val / 2 ** bits) % 32]
        }
      }
      if (bits) out += BASE32[(val * 2 ** (5 - bits)) % 32]
      return out
    },
  },
  tryBase32Decode: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function tryBase32Decode doesn't match: passed 0")
      return S
    },
    run: (v) => {
      const s = str(v[0]).replace(/=+$/, '')
      let bits = 0
      let val = 0
      const out: number[] = []
      for (const c of s) {
        const i = BASE32.indexOf(c)
        if (i < 0) return ''
        val = ((val << 5) | i) >>> 0
        bits += 5
        if (bits >= 8) {
          bits -= 8
          out.push(Math.floor(val / 2 ** bits) % 256)
        }
      }
      return new TextDecoder().decode(new Uint8Array(out))
    },
  },
  // RFC 4648 base32, the strict variant of tryBase32Decode: a bad character is an error.
  base32Decode: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function base32Decode doesn't match: passed 0")
      return S
    },
    run: (v) => {
      const s = str(v[0]).replace(/=+$/, '')
      let bits = 0
      let val = 0
      const out: number[] = []
      for (const c of s) {
        const i = BASE32.indexOf(c.toUpperCase())
        if (i < 0) throw new CHError(6, `Cannot decode base32 string '${str(v[0])}'`)
        val = ((val << 5) | i) >>> 0
        bits += 5
        if (bits >= 8) {
          bits -= 8
          out.push(Math.floor(val / 2 ** bits) % 256)
        }
      }
      return new TextDecoder().decode(new Uint8Array(out))
    },
  },
  // Field names of a tuple, or the 1-based position when an element is unnamed.
  tupleNames: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function tupleNames doesn't match: passed ${a.length}`)
      if (!isTuple((a[0] as Arg).type)) throw illegal('tupleNames', (a[0] as Arg).type)
      return T('Array(String)')
    },
    run: (_v, a) => tupleElements(bare((a[0] as Arg).type)).map((e, i) => e.name ?? String(i + 1)),
  },
  jaroSimilarity: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function jaroSimilarity doesn't match: passed ${a.length}`)
      return F64
    },
    run: (v) => jaro([...str(v[0])], [...str(v[1])]),
  },
  jaroWinklerSimilarity: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function jaroWinklerSimilarity doesn't match: passed ${a.length}`)
      return F64
    },
    run: (v) => jaroWinkler([...str(v[0])], [...str(v[1])]),
  },
  damerauLevenshteinDistance: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function damerauLevenshteinDistance doesn't match: passed ${a.length}`)
      return U64
    },
    run: (v) => damerau([...str(v[0])], [...str(v[1])]),
  },
  // A sort key that orders digit runs by value: each run is stripped of leading zeros and
  // prefixed with a character for its length ('1' is '01', '123' is '2123').
  naturalSortKey: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function naturalSortKey doesn't match: passed ${a.length}`)
      return S
    },
    run: (v) =>
      str(v[0]).replace(/\d+/g, (m) => {
        const t = m.replace(/^0+/, '') || '0'
        return String.fromCharCode(48 + t.length - 1) + t
      }),
  },
  // The literal parts of a LIKE pattern; a pattern with a wildcard yields nothing.
  tokensForLikePattern: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function tokensForLikePattern doesn't match: passed ${a.length}`)
      return T('Array(String)')
    },
    run: (v) => {
      const s = str(v[0])
      return /[%_]/.test(s) ? [] : s.split(/[^0-9A-Za-z]+/).filter(Boolean)
    },
  },
  currentSchemas: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function currentSchemas doesn't match: passed ${a.length}`)
      return T('Array(String)')
    },
    run: () => ['default'],
  },
  // The table-name budget left by the database's data path: the path escapes every byte
  // outside [A-Za-z0-9_] as a three-character escape (a backslash as two).
  getMaxTableNameLengthForDatabase: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function getMaxTableNameLengthForDatabase doesn't match: passed ${a.length}`)
      if (!isStringType((a[0] as Arg).type)) throw illegal('getMaxTableNameLengthForDatabase', (a[0] as Arg).type)
      return U64
    },
    run: (v) => {
      const name = str(v[0])
      if (!name) throw new CHError(117, "Incorrect name for a database. It shouldn't be empty")
      let escaped = 0
      for (const b of stringBytes(name)) escaped += b === 0x5c ? 2 : /[0-9A-Za-z_]/.test(String.fromCharCode(b)) ? 1 : 3
      return 213 - escaped
    },
  },
  bech32Encode: {
    ret: (a) => {
      if (!a.length) throw new CHError(35, 'Unsupported method for function bech32Encode')
      if (a.length < 2 || a.length > 3) throw new CHError(42, `Number of arguments for function bech32Encode doesn't match: passed ${a.length}`)
      return S
    },
    run: (v, a) => {
      const hrp = str(v[0])
      const bytes = [...stringBytes(str(v[1]))]
      let words: number[]
      let encoding: 'bech32' | 'bech32m'
      if (v.length === 3 && isStringType(bare((a[2] as Arg).type))) {
        const variant = str(v[2])
        if (variant !== 'bech32' && variant !== 'bech32m')
          throw new CHError(36, `Invalid encoding variant '${variant}' for function bech32Encode, expected 'bech32' or 'bech32m'`)
        encoding = variant
        words = convertBits(bytes, 8, 5, true) ?? []
      } else {
        const witness = v.length === 3 ? Number(v[2]) : 1
        if (witness > 16) throw new CHError(36, `Invalid witness version ${witness} for function bech32Encode, expected value in range [0, 16]`)
        encoding = witness > 0 ? 'bech32m' : 'bech32'
        words = [witness, ...(convertBits(bytes, 8, 5, true) ?? [])]
      }
      return bech32EncodeText(hrp, words, encoding)
    },
  },
  bech32Decode: {
    ret: (a, env) => {
      // 25.8 reports the arity error for no arguments; 26 reports an unsupported method.
      if (!a.length) throw new CHError(Number.parseInt(env?.version ?? '', 10) >= 26 ? 35 : 42, 'Unsupported method for function bech32Decode')
      if (a.length > 2) throw new CHError(42, `Number of arguments for function bech32Decode doesn't match: passed ${a.length}`)
      return T('Tuple(String, String)')
    },
    run: (v) => {
      const raw = v.length === 2
      if (raw && str(v[1]) !== 'raw') throw new CHError(36, `Invalid mode '${str(v[1])}' for function bech32Decode, expected 'raw'`)
      const dec = bech32DecodeText(str(v[0]))
      if (!dec || !dec.data.length) return ['', '']
      const bytes = convertBits(raw ? dec.data : dec.data.slice(1), 5, 8, false)
      return bytes ? [dec.hrp, bytesString(Uint8Array.from(bytes))] : ['', '']
    },
  },
  char: {
    ret: (a, env) => {
      if (!a.length) throw new CHError(Number.parseInt(env?.version ?? '', 10) < 24 ? 43 : 35, "Number of arguments for function char doesn't match: passed 0")
      return S
    },
    run: (v) => {
      // The arguments are the bytes of a UTF-8 string: a wide value wraps to Int64 first, then the low byte.
      const bytes = v.map((x) => {
        const n = typeof x === 'bigint' ? Number(BigInt.asIntN(64, x)) : Math.trunc(toNumber(x))
        return n & 0xff
      })
      // Invalid bytes become U+FFFD, as the server's JSON output does.
      return new TextDecoder().decode(Uint8Array.from(bytes))
    },
  },
}
Object.assign(FUNCTIONS, MORE_FUNCTIONS)
FUNCTIONS.arrayFlatten = FUNCTIONS.flatten as ScalarDef
FUNCTIONS.OCTET_LENGTH = { ...(FUNCTIONS.length as ScalarDef) }
// The plain JSONExtract* functions share the family's path and Nullable rules.
for (const name of ['JSONExtractString', 'JSONExtractRaw', 'JSONExtractInt', 'JSONExtractUInt', 'JSONExtractFloat', 'JSONExtractBool']) {
  const d = FUNCTIONS[name] as ScalarDef
  const ret = d.ret
  d.ret = (a) => {
    checkPaths(name, a, 1, a.length)
    return ret(a)
  }
  d.strictNullable = true
  d.seesNullable = true
}
// The region functions need the geobase dictionary; the recorded servers have none configured.
for (const name of [
  'regionToName',
  'regionToCity',
  'regionToArea',
  'regionToDistrict',
  'regionToCountry',
  'regionToContinent',
  'regionToTopContinent',
  'regionToPopulation',
  'regionIn',
  'regionHierarchy',
])
  FUNCTIONS[name] = {
    ret: () => {
      throw new CHError(156, `Function ${name} requires the geobase dictionary, which is not configured`)
    },
    run: () => {
      throw new CHError(156, `Function ${name} requires the geobase dictionary, which is not configured`)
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
      let x = v[0]
      // A Dynamic argument converts by the interval it holds, through seconds.
      if (isDynamicValue(x)) {
        const from = bare(x.type)
        x = x.value
        if (from.base.startsWith('Interval') && from.base !== `Interval${unit}`) {
          const s = intervalSeconds(from)
          const d = intervalSeconds(T(`Interval${unit}`))
          if (s && d) x = Math.trunc(toNumber(x) * (s / d))
        }
      }
      if (typeof x === 'bigint') return narrow(BigInt.asIntN(64, x))
      const n = toNumber(x)
      return Number.isFinite(n) ? narrow(BigInt.asIntN(64, BigInt(Math.trunc(n)))) : 0
    },
  }
}
FUNCTIONS.substr = FUNCTIONS.substring as ScalarDef
FUNCTIONS.mid = FUNCTIONS.substring as ScalarDef
FUNCTIONS.getSizeOfEnumType = {
  args: [1, 1],
  ret: (a) => {
    const t = bare((a[0] as Arg).type)
    if (t.base === 'Enum8') return T('UInt8')
    if (t.base === 'Enum16') return T('UInt16')
    throw new CHError(43, `Illegal type ${typeToString(t)} of argument of function getSizeOfEnumType`)
  },
  run: (_v, a) => enumValues(bare((a[0] as Arg).type)).size,
}
FUNCTIONS.indexOfAssumeSorted = {
  args: [2, 2],
  ret: (a) => {
    if (!isArray((a[0] as Arg).type)) throw new CHError(43, `Illegal type ${typeToString((a[0] as Arg).type)} of argument of function indexOfAssumeSorted`)
    // The needle must share a type with the array elements.
    if (!supertype([inner(bare((a[0] as Arg).type)), (a[1] as Arg).type])) throw new CHError(169, 'Bad type of field in function indexOfAssumeSorted')
    return T('UInt64')
  },
  run: (v) => {
    const arr = v[0] as unknown[]
    let lo = 0
    let hi = arr.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (compareValues(arr[mid], v[1]) < 0) lo = mid + 1
      else hi = mid
    }
    return lo < arr.length && compareValues(arr[lo], v[1]) === 0 ? lo + 1 : 0
  },
}
// SQL-standard spelling, resolved in any case from 24.8 (23.3 does not know it).
FUNCTIONS.current_timestamp = {
  ...(FUNCTIONS.now as ScalarDef),
  run: (v, a, r, env) => {
    if (Number.parseInt(env.version, 10) < 24) throw new CHError(46, 'Unknown function current_timestamp')
    return (FUNCTIONS.now as ScalarDef).run(v, a, r, env)
  },
}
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
// The MySQL-style spelling shares the function: the analyzer keeps REGEXP_EXTRACT, the old planner names it regexpExtract.
FUNCTIONS.REGEXP_EXTRACT = FUNCTIONS.regexpExtract as ScalarDef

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
  'hex',
  'unhex',
  'length',
  'octet_length',
  'abs',
  'floor',
  'ceil',
  'least',
  'greatest',
  'now',
  'current_timestamp',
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
  'timediff',
  'date_bin',
  'time_bucket',
  'log10',
  'log',
  'sqrt',
  'exp',
  'pow',
  'power',
  'char_length',
  'character_length',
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
  'repeat',
  'initcap',
  'revision',
  'isnull',
  'instr',
  'mod',
  'moduloorzero',
  'to_base64',
  'from_base64',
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
  'arrayUnion',
  '__bitBoolMaskAnd',
  '__bitBoolMaskOr',
  'bar',
  'decodeURLComponent',
  'empty',
  'encodeURLComponent',
  'endsWith',
  'current_setting',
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
  'notMatch',
  'notMatchCaseInsensitive',
  'positionCaseInsensitive',
  'position',
  'pow',
  'replaceAll',
  'replaceOne',
  'replaceRegexpAll',
  'replaceRegexpOne',
  'reverse',
  'right',
  'parseISO8601Duration',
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
  'timeSeriesTagsToGroup',
  'timeSeriesTagsToMap',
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
  // SQL-style spellings the server lists in upper case.
  if (lower === 'json_array_length') return FUNCTIONS.JSONArrayLength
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

/** Time-series tags as (key, value) pairs: a map or an array of pairs (or plain values). */
function tagsOf(x: unknown): [string, string][] {
  if (x instanceof Map) return [...x.entries()].map(([k, v]) => [String(k), String(v)])
  if (Array.isArray(x)) return x.map((e) => (Array.isArray(e) ? [String(e[0]), String(e[1])] : [String(e), '']))
  return []
}

export function sumType(t: CHType): CHType {
  const b = bare(t)
  if (isDecimal(b)) return T(`Decimal(${decimalStorageBits(b) === 256 ? 76 : 38}, ${decimalScale(b)})`)
  if (isFloat(b)) return F64
  if (b.base.startsWith('Enum')) return I64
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
