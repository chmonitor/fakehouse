/**
 * Aggregate functions with the -If, -Distinct, -OrNull, -OrDefault, -Array
 * and -ForEach combinators. Each runs over the argument tuples of the rows in
 * one group (or one window frame).
 */

import { CHError } from '../errors'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  hasNullable,
  INT_BITS,
  inner,
  isArray,
  isDecimal,
  isFloat,
  isInt,
  isNothing,
  isNumber,
  isTimeLike,
  isTuple,
  isUnsigned,
  makeNullable,
  parseType,
  stripLC,
  stripNullable,
  T,
  tupleElements,
  typeToString,
} from '../types'
import type { Env } from './functions'
import { sumType, sumWrap, wrapInt } from './functions'
import { stringBytes, valueText } from './text'
import { compareValues, rowKey, toNumber, truthy, valueKey } from './values'

/** Incremental state of an aggregate over a sliding window frame. */
export interface WindowState {
  add: (row: unknown[]) => void
  remove: (row: unknown[]) => void
  value: () => unknown
}

export interface AggDef {
  /** paramTypes are the parameter expressions' types, when the caller knows them. */
  ret: (args: CHType[], params: unknown[], env?: Env, paramTypes?: CHType[]) => CHType
  run: (rows: unknown[][], params: unknown[], args: CHType[], env: Env) => unknown
  /**
   * Sliding-window state: when present, a frame that only moves forward reuses
   * the state instead of recomputing the aggregate over every row of the frame.
   */
  window?: (params: unknown[], args: CHType[], ret: CHType) => WindowState
  /**
   * The server's argument checks, in its order: argument count (42), kinds (43), parameter count.
   * One letter per argument (see KINDS); `?` makes the rest optional, a letter before `*` repeats.
   * A leading `!` checks kinds before the count; `#` means window only (36); `:N` needs N
   * parameters (`;N` reports a missing one as 36). Default 'x'.
   */
  a?: string
  /** Keeps NULL argument rows and does not make the result Nullable. */
  nullAware?: boolean
  /** Result is never Nullable even with Nullable arguments. */
  notNullable?: boolean
  /** A NULL-only argument is an error, not a NULL result. */
  rejectsNothing?: boolean
}

const U64 = T('UInt64')
const F64 = T('Float64')

/** Sorted (value, weight) pairs, their total weight and a level to one value: the rule of one quantile family. */
type Pick = (p: [number, number][], w: number, level: number) => number

const at = (p: [number, number][], k: number) => (p[Math.max(0, Math.min(p.length - 1, k))] as [number, number])[0]
// The first value whose running weight passes k (the k-th of the expanded values).
const nth = (p: [number, number][], k: number) => {
  let acc = 0
  for (const [v, w] of p) {
    acc += w
    if (acc > k) return v
  }
  return at(p, p.length - 1)
}
// Linear interpolation between the neighbours of level * (n - 1) in the expanded values.
const lin: Pick = (p, w, l) => {
  const pos = Math.max(0, Math.min(w - 1, l * (w - 1)))
  const lo = nth(p, Math.floor(pos))
  return lo + (nth(p, Math.floor(pos) + 1) - lo) * (pos - Math.floor(pos))
}
const idx: Pick = (p, w, l) => (w ? nth(p, l < 1 ? Math.floor(l * w) : w - 1) : Number.NaN)
const PICKS: Record<string, Pick> = {
  lin,
  idx,
  exc: (p, _w, l) => {
    const h = l * (p.length + 1)
    const k = Math.floor(h)
    return k >= p.length ? at(p, k) : k < 1 ? at(p, 0) : at(p, k - 1) + (h - k) * (at(p, k) - at(p, k - 1))
  },
  low: (p, w, l) => (l === 0.5 ? at(p, Math.ceil(p.length / 2) - 1) : idx(p, w, l)),
  high: (p, w, l) => (l === 0.5 ? at(p, Math.floor(p.length / 2)) : idx(p, w, l)),
  // Points at the middle of each value's weight, interpolated (quantileInterpolatedWeighted).
  iw: (p, w, l) => {
    const m: [number, number][] = []
    for (const [v, x] of p) {
      const last = m[m.length - 1]
      if (last && last[0] === v) last[1] += x
      else m.push([v, x])
    }
    let acc = 0
    const c = m.map(([v, x]): [number, number] => {
      acc += x
      return [v, w ? (acc - 0.5 * x) / w : x]
    })
    let i =
      c.length < 2 || l >= (c[c.length - 2] as [number, number])[1] ? Math.max(0, c.length - 2) : c.findIndex((_, j) => l <= (c[j + 1] as [number, number])[1])
    i = Math.max(0, i)
    const [yl0, xl] = c[i] as [number, number]
    const [yr0, xr] = c[Math.min(i + 1, c.length - 1)] as [number, number]
    const yl = l > xr ? yr0 : yl0
    const yr = l < xl ? yl0 : yr0
    return yl + (yr - yl) * ((l - xl) / (xr - xl) || 0)
  },
  // Histogram rule: the first value whose running weight reaches ceil(level * total).
  cum: (p, w, l) => nth(p, Math.ceil(w * l) - 1),
  // t-digest with one centroid per value, as the server keeps them for small inputs.
  td: (p, w, l) => {
    const x = l * w
    let [prev, prevN] = p[0] as [number, number]
    let prevX = 0
    let sum = 0
    if (p.length === 1) return prev
    for (const [m, c] of p) {
      const cur = sum + c * 0.5
      if (cur >= x) {
        const left = prevX + (prevN === 1 ? 0.5 : 0)
        const right = cur - (c === 1 ? 0.5 : 0)
        return x <= left ? prev : x >= right ? m : prev + ((x - left) / (right - left)) * (m - prev)
      }
      sum += c
      prev = m
      prevN = c
      prevX = cur
    }
    return at(p, p.length - 1)
  },
}

const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
const MAPS: Record<string, (x: number) => number> = {
  // quantileTiming reads milliseconds as unsigned integers and caps them at 30 seconds.
  t: (x) => (x >= 0 ? Math.min(30000, Math.trunc(x)) : Number.NaN),
  // bfloat16: the upper half of a Float32.
  b: (x) => {
    f32[0] = x
    u32[0] = (u32[0] as number) & 0xffff0000
    return f32[0] as number
  },
}

/**
 * quantileX, quantilesX and medianX from one row: the pick rule, the result type (F64, F32 or the
 * argument's own type), the second argument (w: an integer weight, d: an ignored determinator) and
 * a value mapping.
 */
function quantileDef(pick: Pick, rt: string, second: string, map: ((x: number) => number) | undefined, plural: boolean): AggDef {
  const type = (args: CHType[]) => {
    const t = bare(args[0] as CHType)
    return isTimeLike(t) || isDecimal(t) || rt === 'same' ? t : T(rt === 'f32' ? 'Float32' : 'Float64')
  }
  return {
    a: `!q${second === 'w' ? 'i' : second ? 'x' : ''}${plural ? ':1' : ''}`,
    ret: (args) => (plural ? { base: 'Array', args: [type(args)] } : type(args)),
    run: (rows, params, args) => {
      const t = type(args)
      const p = rows
        .map((r): [number, number] => [map ? map(toNumber(r[0])) : toNumber(r[0]), second === 'w' ? toNumber(r[1]) : 1])
        .filter((x) => !Number.isNaN(x[0]))
        .sort((a, b) => a[0] - b[0])
      const w = p.reduce((s, x) => s + x[1], 0)
      const one = (level: unknown) => {
        if (!p.length) return isFloat(t) ? Number.NaN : 0
        const v = pick(p, w, toNumber(level))
        return isInt(t) || isTimeLike(t) ? Math.trunc(v) : rt === 'f32' ? Math.fround(v) : v
      }
      return plural ? params.map(one) : one(params.length ? params[0] : 0.5)
    },
  }
}

/** min/max ignore NULL and NaN inputs; a tuple or map counts as such when any element is. */
const ignoredByMinMax = (v: unknown): boolean => {
  if (v === null || v === undefined) return true
  if (typeof v === 'number') return Number.isNaN(v)
  if (Array.isArray(v)) return v.some(ignoredByMinMax)
  if (v instanceof Map) return [...v].some(([k, x]) => ignoredByMinMax(k) || ignoredByMinMax(x))
  return false
}

/**
 * Before 24, min/max only dropped a NULL or NaN at the top level; inside a tuple or map a
 * NULL was the smallest value and a NaN compared unordered (equal), so the first one stuck.
 */
const oldMinMaxCompare = (a: unknown, b: unknown): number => {
  const nullish = (v: unknown) => v === null || v === undefined
  if (nullish(a)) return nullish(b) ? 0 : -1
  if (nullish(b)) return 1
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) || Number.isNaN(b)) return 0
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = oldMinMaxCompare(a[i], b[i])
      if (c) return c
    }
    return a.length - b.length
  }
  if (a instanceof Map && b instanceof Map) {
    const ea = [...a]
    const eb = [...b]
    for (let i = 0; i < Math.min(ea.length, eb.length); i++) {
      const c =
        oldMinMaxCompare((ea[i] as [unknown, unknown])[0], (eb[i] as [unknown, unknown])[0]) ||
        oldMinMaxCompare((ea[i] as [unknown, unknown])[1], (eb[i] as [unknown, unknown])[1])
      if (c) return c
    }
    return ea.length - eb.length
  }
  return compareValues(a, b)
}

const minmax = (dir: 1 | -1): AggDef => ({
  ret: (args) => args[0] as CHType,
  run: (rows, _p, args, env) => {
    const old = Number.parseInt(env.version, 10) < 24
    let best: unknown
    for (const r of rows) {
      const x = r[0]
      // A NULL or NaN at the top level is always dropped; from 24 a tuple or map holding one is too.
      if (x === null || x === undefined || (typeof x === 'number' && Number.isNaN(x))) continue
      if (!old && ignoredByMinMax(x)) continue
      if (best === undefined || (old ? oldMinMaxCompare(x, best) : compareValues(x, best)) * dir > 0) best = x
    }
    if (best === undefined) return defaultOf(args[0] as CHType)
    return best
  },
})

const KINDS: Record<string, (t: CHType, first: CHType) => boolean> = {
  n: isNumber,
  e: (t) => isNumber(t) || t.base.startsWith('Enum'),
  q: (t) => isNumber(t) || isTimeLike(t),
  i: (t) => isInt(t) || t.base === 'Bool',
  u: (t) => /^(UInt8|Bool)$/.test(t.base),
  s: (t, f) => typeToString(t) === typeToString(f),
  a: isArray,
  m: (t) => isArray(t) || isTuple(t),
  g: (t) => t.base === 'AggregateFunction',
  d: (t) => /^(Dynamic|JSON|Object)/.test(t.base),
  x: () => true,
}

function checkArgs(name: string, sig: string, args: CHType[], params: unknown[], version = '') {
  const [, early, body = '', win, pc, pn] = /^(!?)([a-z?*]*)(#?)(?:([:;])(\d))?/.exec(sig) as string[]
  const major = Number.parseInt(version, 10) || 0
  // Before 25 groupConcat took no separator at all, so a second argument was an arity error.
  if (name === 'groupConcat' && args.length > 1 && major && major < 25)
    throw new CHError(42, `Number of arguments for aggregate function groupConcat doesn't match: passed ${args.length}`)
  const ks: string[] = []
  let min = 0
  let max = 0
  let opt = false
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (c === '?') opt = true
    else {
      ks.push(c)
      if (body[i + 1] === '*') {
        max = Number.POSITIVE_INFINITY
        i++
      } else {
        max++
        if (!opt) min++
      }
    }
  }
  const kinds = () => {
    const j = args.findIndex((t, j) => j < max && !isNothing(t) && !KINDS[ks[Math.min(j, ks.length - 1)] as string]?.(bare(t), bare(args[0] as CHType)))
    if (j >= 0) throw new CHError(43, `Illegal type ${typeToString(args[j] as CHType)} of argument #${j + 1} for aggregate function ${name}`)
  }
  // 23.3 checks the argument count before the kinds; later versions check the kinds first.
  if (early && !(major && major < 24)) kinds()
  // A window-only function called outside OVER is a bad-argument error before 26,
  // where rank/denseRank instead report the argument count.
  if (win && major && (major < 24 || (major < 26 && /^(rank|denseRank)$/.test(name))))
    throw new CHError(36, `Window function ${name} can only be used with OVER`)
  if (win && major >= 26 && /^(rank|denseRank)$/.test(name))
    throw new CHError(42, `Number of arguments for aggregate function ${name} doesn't match: passed ${args.length}`)
  if (args.length < min || args.length > max) throw new CHError(42, `Number of arguments for aggregate function ${name} doesn't match: passed ${args.length}`)
  kinds()
  if (params.length < Number(pn ?? 0)) throw new CHError(pc === ';' ? 36 : 42, `Aggregate function ${name} requires ${pn} parameters`)
  if (win) throw new CHError(36, `Window function ${name} can only be used with OVER`)
}

function defaultOf(t: CHType): unknown {
  const b = stripLC(t)
  if (b.base === 'Nullable') return null
  if (/String/.test(b.base)) return ''
  if (b.base === 'Array') return []
  return 0
}

const M64 = (1n << 64n) - 1n

/** ClickHouse's intHash64, the 64-bit MurmurHash3 finalizer. */
function intHash64(x: bigint): bigint {
  x ^= x >> 33n
  x = (x * 0xff51afd7ed558ccdn) & M64
  x ^= x >> 33n
  x = (x * 0xc4ceb9fe1a85ec53n) & M64
  x ^= x >> 33n
  return x
}

/** The 32-bit hash a uniq sketch counts, or null for a value it hashes another way (floats, strings...). */
function uniqHash(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) return null
  return Number(intHash64(BigInt.asUintN(64, BigInt(v))) & 0xffffffffn) >>> 0
}

/** uniqCombined's HyperLogLogCounter estimate over 32-bit hashes, at precision K. */
function hllEstimate(hashes: number[], K: number): number {
  const m = 1 << K
  const maxRank = 32 - K + 1
  const regs = new Uint8Array(m)
  for (const h of hashes) {
    const rest = h >>> K
    const rank = rest === 0 ? maxRank : Math.min(maxRank, 32 - Math.clz32(rest & -rest))
    const b = h & (m - 1)
    if (rank > (regs[b] as number)) regs[b] = rank
  }
  let sum = 0
  let zeros = 0
  for (const r of regs) {
    sum += 2 ** -r
    if (r === 0) zeros++
  }
  let e = ((0.7213 / (1 + 1.079 / m)) * m * m) / sum
  if (e <= 2.5 * m) {
    if (zeros) e = m * Math.log(m / zeros)
  } else if (e > (1 / 30) * 2 ** 32) e = -(2 ** 32) * Math.log(1 - e / 2 ** 32)
  return Math.round(e)
}

/** uniqCombined: exact distinct 32-bit hashes while the sketch is small, then HLL. */
function uniqCombinedCount(rows: unknown[][], params: unknown[], args: CHType[]): number {
  const exact = () => new Set(rows.map((r) => rowKey(r))).size
  const t = args.length === 1 ? bare(args[0] as CHType) : null
  if (!t || (t.base !== 'UInt64' && t.base !== 'Int64')) return exact()
  const hashes: number[] = []
  for (const r of rows) {
    const h = uniqHash(r[0])
    if (h === null) return exact()
    hashes.push(h)
  }
  const K = params.length ? toNumber(params[0]) : 17
  if (!(Number.isInteger(K) && K >= 1 && K <= 32)) return exact()
  const distinct = new Set(hashes).size
  // The sketch keeps an exact set until it holds 2^(K-4) distinct hashes.
  return K >= 4 && distinct <= 2 ** (K - 4) ? distinct : hllEstimate(hashes, K)
}

export const AGGREGATES: Record<string, AggDef> = {
  count: { a: '?x', ret: () => U64, run: (rows) => rows.length, notNullable: true },
  sum: {
    a: 'e',
    ret: (args) => sumType(args[0] as CHType),
    run: (rows, _p, args) => {
      const rt = sumType(args[0] as CHType)
      if (isFloat(rt) || !(isInt(bare(rt)) || bare(rt).base === 'Bool' || bare(rt).base.startsWith('Enum'))) {
        let s = 0
        for (const r of rows) s += toNumber(r[0])
        return isFloat(rt) ? s : Math.round(s * 1e9) / 1e9
      }
      // The server's integer accumulator is 64-bit (or wider) and wraps on overflow.
      return sumWrap(
        rows.map((r) => r[0]),
        rt
      )
    },
  },
  sumWithOverflow: { a: 'n', ret: (args) => bare(args[0] as CHType), run: (rows) => rows.reduce((s, r) => s + toNumber(r[0]), 0) },
  avg: {
    a: 'n',
    ret: () => F64,
    run: (rows, _p, args) => {
      if (!rows.length) return Number.NaN
      const t = bare(args[0] as CHType)
      // An integer average sums in the server's 64-bit accumulator, which wraps on overflow.
      if (isInt(t) || t.base === 'Bool') {
        let sum = 0n
        for (const r of rows) sum += typeof r[0] === 'bigint' ? (r[0] as bigint) : BigInt(Math.trunc(toNumber(r[0])))
        const wide = (INT_BITS[t.base] ?? 0) > 64
        const bits = wide ? (INT_BITS[t.base] as number) : 64
        const wrapped = isUnsigned(t) || t.base === 'Bool' ? BigInt.asUintN(bits, sum) : BigInt.asIntN(bits, sum)
        return Number(wrapped) / rows.length
      }
      return rows.reduce((s, r) => s + toNumber(r[0]), 0) / rows.length
    },
  },
  min: minmax(-1),
  max: minmax(1),
  any: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[0]?.[0] : defaultOf(args[0] as CHType)) },
  anyLast: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[rows.length - 1]?.[0] : defaultOf(args[0] as CHType)) },
  anyHeavy: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => {
      if (!rows.length) return defaultOf(args[0] as CHType)
      const counts = new Map<unknown, [unknown, number]>()
      for (const r of rows) {
        const v = r[0]
        const k = typeof v === 'object' && v !== null ? JSON.stringify(v) : v
        const hit = counts.get(k)
        if (hit) hit[1]++
        else counts.set(k, [v, 1])
      }
      let best: [unknown, number] | undefined
      for (const c of counts.values()) if (!best || c[1] > best[1]) best = c
      return best?.[0]
    },
  },
  argMax: {
    a: 'xx',
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args, env) => {
      // 24.x and 25.x keep the last maximum on a tie; 23.3 and 26.x keep the first.
      const major = Number.parseInt(env.version, 10)
      let best: unknown[] | undefined
      for (const r of rows) {
        const c = best ? compareValues(r[1], best[1]) : 1
        if (c > 0 || (c === 0 && major >= 24 && major < 26)) best = r
      }
      return best ? best[0] : defaultOf(args[0] as CHType)
    },
  },
  argMin: {
    a: 'xx',
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => {
      let best: unknown[] | undefined
      for (const r of rows) if (!best || compareValues(r[1], best[1]) < 0) best = r
      return best ? best[0] : defaultOf(args[0] as CHType)
    },
  },
  uniq: { a: 'xx*', ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqExact: { a: 'xx*', ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqCombined: {
    a: 'xx*',
    ret: () => U64,
    run: (rows, params, args) => uniqCombinedCount(rows, params, args),
    notNullable: true,
  },
  uniqHLL12: { a: 'xx*', ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  groupArray: {
    ret: (args, params, env, paramTypes) => {
      zeroParam('groupArray', params, paramTypes, env)
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, params) => {
      const all = rows.map((r) => r[0])
      return params.length ? all.slice(0, toNumber(params[0])) : all
    },
    notNullable: true,
  },
  groupUniqArray: {
    ret: (args, params, env, paramTypes) => {
      zeroParam('groupUniqArray', params, paramTypes, env)
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, params) => {
      // A zero max_elements keeps nothing.
      if (params.length && toNumber(params[0]) === 0) return []
      const seen = new Map<string, unknown>()
      for (const r of rows) seen.set(valueKey(r[0]), r[0])
      return [...seen.values()]
    },
    notNullable: true,
  },
  groupArrayDistinct: {
    ret: (args) => ({ base: 'Array', args: [stripNullable(args[0] as CHType)] }),
    run: (rows) => [...new Map(rows.map((r) => [valueKey(r[0]), r[0]])).values()],
    notNullable: true,
  },
  topK: topK(false),

  varPop: moments((m) => variance(m, 0)),
  varSamp: moments((m) => variance(m, 1)),
  stddevPop: moments((m) => Math.sqrt(variance(m, 0))),
  stddevSamp: moments((m) => Math.sqrt(variance(m, 1))),
  skewPop: moments((m) => central(m, 3) / variance(m, 0) ** 1.5),
  skewSamp: moments((m) => central(m, 3) / variance(m, 1) ** 1.5),
  kurtPop: moments((m) => central(m, 4) / variance(m, 0) ** 2),
  kurtSamp: moments((m) => central(m, 4) / variance(m, 1) ** 2),
  varPopStable: welford(([n, c]) => c / n),
  varSampStable: welford(([n, c]) => c / (n - 1)),
  stddevPopStable: welford(([n, c]) => Math.sqrt(c / n)),
  stddevSampStable: welford(([n, c]) => Math.sqrt(c / (n - 1))),
  covarPopStable: welford(([n, c]) => c / n, 2),
  covarSampStable: welford(([n, c]) => c / (n - 1), 2),
  corrStable: welford(([, c, x, y]) => c / Math.sqrt(x * y), 2),
  covarPop: pairs(cov(0)),
  covarSamp: pairs(cov(1)),
  corr: pairs(corr),
  covarPopMatrix: pairs(cov(0), true),
  covarSampMatrix: pairs(cov(1), true),
  corrMatrix: pairs(corr, true),
  simpleLinearRegression: {
    a: 'nn',
    ret: () => T('Tuple(k Float64, b Float64)'),
    run: (rows) => {
      // Least squares fit y = k * x + b.
      const n = rows.length
      let sx = 0
      let sy = 0
      let sxx = 0
      let sxy = 0
      for (const r of rows) {
        const x = toNumber(r[0])
        const y = toNumber(r[1])
        sx += x
        sy += y
        sxx += x * x
        sxy += x * y
      }
      const k = (n * sxy - sx * sy) / (n * sxx - sx * sx)
      return [k, (sy - k * sx) / n]
    },
  },
  sumMap: mapAgg('sum'),
  minMap: mapAgg('min'),
  maxMap: mapAgg('max'),
  avgWeighted: {
    a: 'nn',
    ret: () => F64,
    run: (rows) => {
      let s = 0
      let w = 0
      for (const r of rows) {
        s += toNumber(r[0]) * toNumber(r[1])
        w += toNumber(r[1])
      }
      return s / w
    },
  },
  first_value_respect_nulls: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => (rows.length ? rows[0]?.[0] : defaultOf(args[0] as CHType)),
    nullAware: true,
  },
  last_value_respect_nulls: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => (rows.length ? rows[rows.length - 1]?.[0] : defaultOf(args[0] as CHType)),
    nullAware: true,
  },
  deltaSum: {
    a: 'n',
    ret: (args) => bare(args[0] as CHType),
    run: (rows) => rows.reduce((s, r, i) => s + Math.max(0, i ? toNumber(r[0]) - toNumber((rows[i - 1] as unknown[])[0]) : 0), 0),
  },
  // deltaSumTimestamp(value, timestamp): the rows are taken in timestamp order.
  deltaSumTimestamp: {
    a: 'nx',
    ret: (args, _p, env) => {
      // From 25.x an 8-bit timestamp (or Bool) is rejected.
      if (env && Number.parseInt(env.version, 10) >= 25) {
        const ts = bare(args[1] as CHType)
        if (ts.base === 'UInt8' || ts.base === 'Bool')
          throw new CHError(43, `Illegal type ${typeToString(ts)} of argument for aggregate function deltaSumTimestamp, this type is not supported.`)
      }
      return bare(args[0] as CHType)
    },
    run: (rows) =>
      rows
        .map((r, i) => [r, i] as const)
        .sort((p, q) => compareValues(p[0][1], q[0][1]) || p[1] - q[1])
        .reduce((s, [r], i, all) => s + Math.max(0, i ? toNumber(r[0]) - toNumber((all[i - 1] as readonly [unknown[], number])[0][0]) : 0), 0),
  },
  groupArrayMovingSum: moving(false),
  groupArrayMovingAvg: moving(true),
  groupArrayInsertAt: {
    a: 'xi',
    ret: (args) => ({ base: 'Array', args: [args[0] as CHType] }),
    run: (rows, [dflt, size], args) => {
      // The first value written at a position wins; gaps hold the default (the first parameter).
      const out: unknown[] = []
      for (const [x, pos] of rows) {
        const p = toNumber(pos)
        if ((size === undefined || p < toNumber(size)) && !(p in out)) out[p] = x
      }
      if (size !== undefined) out.length = Math.max(out.length, toNumber(size))
      return Array.from(out, (x) => (x === undefined ? (dflt ?? defaultOf(args[0] as CHType)) : x))
    },
  },
  groupArrayLast: {
    a: 'x;1',
    ret: (args, [n]) => ({ base: 'Array', args: [positive('groupArrayLast', n) && stripNullable(args[0] as CHType)] }),
    run: (rows, [n]) => {
      // A ring buffer: the last n values, by position modulo n.
      const out: unknown[] = []
      rows.forEach((r, i) => {
        out[i % toNumber(n)] = r[0]
      })
      return out
    },
    notNullable: true,
  },
  groupArraySorted: {
    a: 'x;1',
    ret: (args, [n], env, paramTypes) => {
      if (!zeroParam('groupArraySorted', [n], paramTypes, env)) positive('groupArraySorted', n)
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, [n]) =>
      rows
        .map((r) => r[0])
        .sort(compareValues)
        .slice(0, toNumber(n)),
    notNullable: true,
  },
  groupConcat: {
    a: 'x?s',
    ret: () => T('String'),
    run: (rows, [sep = '', limit], args) => {
      const t = args[0] as CHType
      return rows
        .slice(0, limit === undefined ? undefined : toNumber(limit))
        .map((r) => valueText(r[0], t, 'UTC'))
        .join(String(sep))
    },
  },
  topKWeighted: topK(true),
  rankCorr: {
    a: 'nn',
    ret: () => F64,
    run: (rows) => {
      // Spearman: 1 - 6 Σd² / (n (n² - 1)) over ranks, ties sharing their mean rank.
      const rank = (j: number) => {
        const order = rows.map((r, i) => [toNumber(r[j]), i] as [number, number]).sort((a, b) => a[0] - b[0])
        const out: number[] = []
        for (let i = 0; i < order.length; ) {
          let k = i
          while (k + 1 < order.length && (order[k + 1] as [number, number])[0] === (order[i] as [number, number])[0]) k++
          for (let q = i; q <= k; q++) out[(order[q] as [number, number])[1]] = (i + k) / 2 + 1
          i = k + 1
        }
        return out
      }
      if (rows.some((r) => Number.isNaN(toNumber(r[0]) + toNumber(r[1])))) return Number.NaN
      const [x, y] = [rank(0), rank(1)]
      const n = rows.length
      const d = x.reduce((s, v, i) => s + (v - (y[i] as number)) ** 2, 0)
      return 1 - (6 * d) / (n * (n * n - 1))
    },
  },
  regr_count: { a: 'nn', ret: () => U64, run: (rows) => rows.length },
  regr_avgx: regr(([n, x]) => x / n),
  regr_avgy: regr(([n, , y]) => y / n),
  regr_sxx: regr(([n, x, , , xx]) => xx - (x * x) / n),
  regr_syy: regr(([n, , y, , , yy]) => yy - (y * y) / n),
  regr_sxy: regr(([n, x, y, xy]) => xy - (x * y) / n),
  regr_slope: regr(([n, x, y, xy, xx]) => (xy - (x * y) / n) / (xx - (x * x) / n)),
  regr_intercept: regr(([n, x, y, xy, xx]) => y / n - ((xy - (x * y) / n) / (xx - (x * x) / n)) * (x / n)),
  regr_r2: regr(([n, x, y, xy, xx, yy]) => (xy - (x * y) / n) ** 2 / ((xx - (x * x) / n) * (yy - (y * y) / n))),
  groupBitmapAnd: bitmapOp('And'),
  groupBitmapOr: bitmapOp('Or'),
  groupBitmapXor: bitmapOp('Xor'),
  argAndMax: argAnd(1),
  argAndMin: argAnd(-1),
  boundingRatio: {
    a: 'nn',
    ret: () => F64,
    run: (rows) => {
      // Slope between the points with the smallest and the largest x.
      let lo: unknown[] | undefined
      let hi: unknown[] | undefined
      for (const r of rows) {
        if (!lo || toNumber(r[0]) < toNumber(lo[0])) lo = r
        if (!hi || toNumber(r[0]) > toNumber(hi[0])) hi = r
      }
      return lo && hi ? (toNumber(hi[1]) - toNumber(lo[1])) / (toNumber(hi[0]) - toNumber(lo[0])) : Number.NaN
    },
  },
  groupBitOr: bits((a, b) => a | b),
  groupBitAnd: bits((a, b) => a & b),
  groupBitXor: bits((a, b) => a ^ b),
  groupBitmap: { a: 'i', ret: (args) => bare(args[0] as CHType), run: (rows) => new Set(rows.map((r) => valueKey(r[0]))).size },
  uniqUpTo: {
    a: 'xx*',
    ret: (_a, [n = 5]) => {
      if (!Number.isInteger(n) || (n as number) < 0 || (n as number) >= 2 ** 64) throw new CHError(70, `Conversion of parameter ${n} of uniqUpTo overflows`)
      if ((n as number) > 100) throw new CHError(69, 'Too large parameter for aggregate function uniqUpTo. Maximum: 100')
      return U64
    },
    run: (rows, [n = 5]) => Math.min(new Set(rows.map((r) => rowKey(r))).size, (n as number) + 1),
    notNullable: true,
  },
  sumKahan: {
    a: 'n',
    ret: () => F64,
    run: (rows) => {
      let s = 0
      let c = 0
      for (const r of rows) {
        const y = toNumber(r[0]) - c
        const t = s + y
        c = t - s - y
        s = t
      }
      return s
    },
  },
  sumCount: {
    a: 'n',
    ret: (args) => ({ base: 'Tuple', args: [sumType(args[0] as CHType), U64] }),
    run: (rows, p, args, env) => [(AGGREGATES.sum as AggDef).run(rows, p, args, env), rows.length],
  },
  entropy: {
    a: 'xx*',
    ret: () => F64,
    run: (rows) => {
      const freq = new Map<string, number>()
      for (const r of rows) freq.set(rowKey(r), (freq.get(rowKey(r)) ?? 0) + 1)
      let h = 0
      for (const f of freq.values()) h -= (f / rows.length) * Math.log2(f / rows.length)
      return h
    },
  },
  gini: {
    a: 'n',
    ret: () => F64,
    // Collects every value (the coefficient needs them sorted), like the server's state.
    run: (rows) => {
      const vals: number[] = []
      for (const r of rows) {
        const x = toNumber(r[0])
        if (Number.isNaN(x)) continue
        if (!Number.isFinite(x)) throw new CHError(36, 'Aggregate function `gini` does not support infinite values')
        if (x < 0) throw new CHError(36, 'Aggregate function `gini` does not support negative values')
        vals.push(x)
      }
      const n = vals.length
      if (n < 2) return Number.NaN
      vals.sort((a, b) => a - b)
      const max = vals[n - 1] as number
      if (max === 0) return Number.NaN
      // Adjacent differences sum the pairwise differences: sum_{i<j}(x_j - x_i) = sum_i i*(n-i)*(x_{i+1} - x_i).
      let sum = 0
      for (const x of vals) sum += x / max
      let pair = 0
      for (let i = 0; i + 1 < n; i++) pair += (((vals[i + 1] as number) - (vals[i] as number)) / max) * (i + 1) * (n - i - 1)
      return pair / (n * sum)
    },
  },
  singleValueOrNull: {
    ret: (args) => makeNullable(args[0] as CHType),
    run: (rows) => (rows.length && rows.every((r) => valueKey(r[0]) === valueKey(rows[0]?.[0])) ? rows[0]?.[0] : null),
  },
  nothing: { a: '?x*', ret: (args) => args[0] ?? T('Nothing'), run: (_r, _p, args) => (args[0] ? defaultOf(args[0]) : null) },
  nothingNull: {
    a: '?x*',
    ret: (_a, _p, env) => {
      // 23.3 lists the name but has no aggregate behind it.
      if (env && Number.parseInt(env.version, 10) < 24) throw new CHError(63, 'Unknown aggregate function nothingNull')
      return T('Nullable(Nothing)')
    },
    run: () => null,
  },
  nothingUInt64: { a: '?x*', ret: () => U64, run: () => 0, notNullable: true },
  categoricalInformationValue: {
    a: 'uuu*',
    rejectsNothing: true,
    ret: (a) => {
      // A NULL-only column has no usable type; NULL among typed values is fine.
      for (const t of a)
        if (bare(t).base === 'Nothing') throw new CHError(43, 'Illegal type Nothing of argument for aggregate function categoricalInformationValue')
      return T('Array(Float64)')
    },
    notNullable: true,
    run: (rows, _p, args) => {
      // Per category, rows with the category set split by the target (the last argument).
      const k = args.length - 1
      const c = Array.from({ length: k + 1 }, (): [number, number] => [0, 0])
      for (const r of rows) {
        const y = truthy(r[k]) ? 1 : 0
        c.forEach((x, i) => {
          if (i === k || truthy(r[i])) x[y]++
        })
      }
      const [n0, n1] = c.pop() as [number, number]
      return c.map(([x0, x1]) => (x0 / n0 - x1 / n1) * (Math.log(x0 / n0) - Math.log(x1 / n1)))
    },
  },
}
AGGREGATES.COUNT = AGGREGATES.count as AggDef
AGGREGATES.uniqTheta = AGGREGATES.uniqCombined64 = AGGREGATES.uniq as AggDef
for (const [k, v] of Object.entries({ any: 'first', anyLast: 'last' }))
  for (const n of [`${k}_respect_nulls`, `${k}RespectNulls`, `${k === 'any' ? 'anyValue' : k}RespectNulls`, `${v}ValueRespectNulls`])
    AGGREGATES[n] = AGGREGATES[`${v}_value_respect_nulls`] as AggDef

for (const s of (
  '/lin/f64 Deterministic/lin/f64/d Exact/idx/same ExactLow/low/same ExactHigh/high/same ExactInclusive/lin/f64 ExactExclusive/exc/f64 ExactWeighted/cum/same/w ' +
  'Timing/idx/f32//t TimingWeighted/idx/f32/w/t TDigest/td/f32 TDigestWeighted/td/f32/w BFloat16/cum/f64//b BFloat16Weighted/cum/f64/w/b ' +
  'InterpolatedWeighted/iw/same/w ExactWeightedInterpolated/lin/f64/w'
).split(' ')) {
  const [k, pick, rt, second = '', map = ''] = s.split('/') as string[]
  AGGREGATES[`quantile${k}`] = AGGREGATES[`median${k}`] = quantileDef(PICKS[pick as string] as Pick, rt as string, second, MAPS[map], false)
  AGGREGATES[`quantiles${k}`] = quantileDef(PICKS[pick as string] as Pick, rt as string, second, MAPS[map], true)
}

/**
 * exponentialTimeDecayedSum/Count/Avg/Max: a row's weight is exp(-(t_last - t) / alpha),
 * so older rows fade by their time distance from the last one.
 */
function expDecayed(kind: 'sum' | 'count' | 'avg' | 'max'): AggDef {
  const value = (r: unknown[]) => (kind === 'count' ? 1 : toNumber(r[0]))
  const time = (r: unknown[]) => toNumber(kind === 'count' ? r[0] : r[1])
  const fold = (rows: unknown[][], alpha: number) => {
    let [sum, weight, max, last] = [0, 0, 0, 0]
    rows.forEach((r, i) => {
      const x = value(r)
      const t = time(r)
      const decay = i ? Math.exp(-(t - last) / alpha) : 0
      sum = i ? sum * decay + x : x
      weight = i ? weight * decay + 1 : 1
      max = i ? Math.max(max * decay, x) : x
      last = t
    })
    return kind === 'sum' ? sum : kind === 'count' ? weight : kind === 'avg' ? (weight ? sum / weight : Number.NaN) : max
  }
  const def: AggDef = {
    // A missing value/time pair is bad arguments before 24, an arity error after.
    a: 'x?x:0',
    ret: (args, params, env) => {
      const old = Number.parseInt(env?.version ?? '', 10) < 24
      // Before 24 a missing parameter or argument is bad arguments; after, an error 42.
      if (!params.length) throw new CHError(old ? 36 : 42, `Aggregate function exponentialTimeDecayed${kind} requires 1 parameter`)
      // Count weighs each row by 1, so its time is the only argument.
      if (args.length < (kind === 'count' ? 1 : 2))
        throw new CHError(old ? 36 : 42, `Aggregate function exponentialTimeDecayed${kind} requires ${kind === 'count' ? 1 : 2} arguments`)
      return F64
    },
    run: (rows, params) => fold(rows, toNumber(params[0])),
  }
  // Sum, count and average are plain add/remove terms; max has no cheap removal.
  if (kind === 'max') return def
  def.window = (params, _args, ret) => {
    const alpha = toNumber(params[0])
    let [sum, weight, last, n] = [0, 0, 0, 0]
    const live = (r: unknown[]) => !r.some((x) => x === null)
    return {
      add: (r) => {
        if (!live(r)) return
        const t = time(r)
        if (n) {
          const decay = Math.exp(-(t - last) / alpha)
          sum = sum * decay + value(r)
          weight = weight * decay + 1
        } else {
          sum = value(r)
          weight = 1
        }
        last = t
        n++
      },
      // The frame only moves forward, so the row is always the oldest one.
      remove: (r) => {
        if (!live(r)) return
        const decay = Math.exp(-(last - time(r)) / alpha)
        sum -= value(r) * decay
        weight -= decay
        if (--n === 0) [sum, weight] = [0, 0]
      },
      value: () => (kind === 'sum' ? sum : kind === 'count' ? weight : n && weight ? sum / weight : hasNullable(ret) ? null : Number.NaN),
    }
  }
  return def
}
AGGREGATES.exponentialTimeDecayedSum = expDecayed('sum')
AGGREGATES.exponentialTimeDecayedCount = expDecayed('count')
AGGREGATES.exponentialTimeDecayedAvg = expDecayed('avg')
AGGREGATES.exponentialTimeDecayedMax = expDecayed('max')

/** exponentialMovingAverage: y = d*y + (1-d)*x with half-life alpha per time unit (d = 2^(-dt/alpha)). */
AGGREGATES.exponentialMovingAverage = {
  a: 'xx:1',
  ret: () => F64,
  run: (rows, params) => {
    const alpha = toNumber(params[0])
    let y = 0
    let last: number | undefined
    for (const r of rows) {
      const t = toNumber(r[1])
      const d = 2 ** (-(last === undefined ? 1 : t - last) / alpha)
      y = d * y + (1 - d) * toNumber(r[0])
      last = t
    }
    return y
  },
}

// groupArraySample is not computed, but its parameters are checked before the "not implemented" error.
AGGREGATES.groupArraySample = {
  a: 'x*:1',
  ret: (args, params, env, paramTypes) => {
    // A zero max_elements is answered (with nothing); sampling itself is not computed.
    if (zeroParam('groupArraySample', params, paramTypes, env)) return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    throw new CHError(48, 'fakehouse does not implement aggregate function groupArraySample')
  },
  run: () => [],
}

// Contingency-table statistics: cramersV, cramersVBiasCorrected, theilsU and contingency.
function pairTable(rows: unknown[][]) {
  const cells = new Map<string, Map<string, number>>()
  const xs = new Map<string, number>()
  const ys = new Map<string, number>()
  for (const r of rows) {
    const x = valueKey(r[0])
    const y = valueKey(r[1])
    const m = cells.get(x) ?? (cells.set(x, new Map()).get(x) as Map<string, number>)
    m.set(y, (m.get(y) ?? 0) + 1)
    xs.set(x, (xs.get(x) ?? 0) + 1)
    ys.set(y, (ys.get(y) ?? 0) + 1)
  }
  return { cells, xs, ys, n: rows.length }
}
const entropy = (m: Map<string, number>, n: number): number => {
  let h = 0
  for (const c of m.values()) {
    const p = c / n
    h -= p * Math.log(p)
  }
  return h
}
function mutualInfo(t: ReturnType<typeof pairTable>): number {
  let i = 0
  for (const [x, m] of t.cells)
    for (const [y, o] of m) {
      const p = o / t.n
      i += p * Math.log(p / (((t.xs.get(x) as number) / t.n) * ((t.ys.get(y) as number) / t.n)))
    }
  return i
}
const statAgg = (f: (t: ReturnType<typeof pairTable>, env: Env) => number): AggDef => ({
  a: 'xx',
  ret: (args) => {
    // Composite arguments are not implemented, as on the server.
    if (args.some((t) => isArray(t) || isTuple(t) || bare(t).base === 'Map')) throw new CHError(48, 'fakehouse does not implement this aggregate function')
    return F64
  },
  run: (rows, _p, _a, env) => f(pairTable(rows), env),
})
/** Before 26.1 the pair statistics ignored empty cells and reported the Theil index negated. */
const newStats = (env: Env) => Number.parseInt(env.version, 10) >= 26
/** Pearson chi-squared: over every cell from 26.1, over the non-empty cells before. */
function chiSquareVersioned(t: ReturnType<typeof pairTable>, all: boolean): number {
  let c = 0
  for (const [x, m] of t.cells)
    for (const [y, o] of m) {
      const e = ((t.xs.get(x) as number) * (t.ys.get(y) as number)) / t.n
      c += (o - e) ** 2 / e
    }
  if (all) for (const [x, rx] of t.xs) for (const [y, cy] of t.ys) if (!t.cells.get(x)?.has(y)) c += (rx * cy) / t.n
  return c
}
AGGREGATES.contingency = statAgg((t, env) => {
  const c = chiSquareVersioned(t, newStats(env))
  // The old code divided the statistic by n before the contingency coefficient.
  return newStats(env) ? Math.sqrt(c / (c + t.n)) : Math.sqrt(c / (c + t.n * t.n))
})
AGGREGATES.cramersV = statAgg((t, env) => Math.sqrt(chiSquareVersioned(t, newStats(env)) / (t.n * Math.min(t.xs.size - 1, t.ys.size - 1))))
AGGREGATES.cramersVBiasCorrected = statAgg((t, env) => {
  const n = t.n
  const r = t.xs.size
  const k = t.ys.size
  // The same chi-squared as cramersV: empty cells count from 26.1 on.
  const phi2 = chiSquareVersioned(t, newStats(env)) / n
  const phi2corr = Math.max(0, phi2 - ((k - 1) * (r - 1)) / (n - 1))
  const rcorr = r - (r - 1) ** 2 / (n - 1)
  const kcorr = k - (k - 1) ** 2 / (n - 1)
  return Math.sqrt(phi2corr / Math.min(kcorr - 1, rcorr - 1))
})
AGGREGATES.theilsU = statAgg((t, env) => {
  const u = mutualInfo(t) / entropy(t.xs, t.n)
  return newStats(env) ? u : -u
})

// ---------------------------------------------------------------------------
// Two-sample tests. The second argument is the sample index: 0 is one sample,
// every other value the other; the first argument is the measured value.

interface Moments {
  n: number
  mean: number
  m2: number
}
function samples(rows: unknown[][]): [Moments, Moments] {
  const g: [Moments, Moments] = [
    { n: 0, mean: 0, m2: 0 },
    { n: 0, mean: 0, m2: 0 },
  ]
  for (const r of rows) {
    const x = toNumber(r[0])
    const s = g[toNumber(r[1]) === 0 ? 0 : 1] as Moments
    s.n++
    const d = x - s.mean
    s.mean += d / s.n
    s.m2 += d * (x - s.mean)
  }
  return g
}
const sampleVariance = (s: Moments) => (s.n > 1 ? s.m2 / (s.n - 1) : Number.NaN)

/** lgamma via the Lanczos approximation (g = 7, 9 terms). */
function lgamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x)
  x -= 1
  let a = c[0] as number
  const t = x + 7.5
  for (let i = 1; i < 9; i++) a += (c[i] as number) / (x + i)
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a)
}
/** Continued fraction of the incomplete beta function (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300
  let c = 1
  let d = 1 - ((a + b) * x) / (a + 1)
  if (Math.abs(d) < FPMIN) d = FPMIN
  d = 1 / d
  let h = d
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < 1e-16) break
  }
  return h
}
/** Regularized incomplete beta I_x(a, b). */
function incBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b
}
/** Two-sided p-value of Student's t. */
const tPValue = (t: number, df: number) => (t === 0 ? 1 : incBeta(df / 2, 0.5, df / (df + t * t)))

function tTest(welch: boolean): AggDef {
  return {
    a: 'xx',
    ret: () => T('Tuple(t_statistic Float64, p_value Float64)'),
    run: (rows) => {
      const [x, y] = samples(rows)
      const vx = sampleVariance(x)
      const vy = sampleVariance(y)
      const t = welch
        ? (x.mean - y.mean) / Math.sqrt(vx / x.n + vy / y.n)
        : (x.mean - y.mean) / Math.sqrt((((x.n - 1) * vx + (y.n - 1) * vy) / (x.n + y.n - 2)) * (1 / x.n + 1 / y.n))
      const df = welch ? (vx / x.n + vy / y.n) ** 2 / ((vx / x.n) ** 2 / (x.n - 1) + (vy / y.n) ** 2 / (y.n - 1)) : x.n + y.n - 2
      return [t, tPValue(t, df)]
    },
  }
}
AGGREGATES.studentTTest = tTest(false)
AGGREGATES.welchTTest = tTest(true)

// Stochastic regression aggregates: target and at least one feature. Before 24 a short argument
// list is a plain count mismatch (42), later it is TOO_FEW_ARGUMENTS_FOR_FUNCTION (35).
const stochasticRegression = (name: string): AggDef => ({
  a: 'xx*',
  ret: (args, _params, env) => {
    if (args.length < 2)
      throw new CHError(
        Number.parseInt(env?.version ?? '', 10) < 24 ? 42 : 35,
        `Aggregate function ${name} requires at least two arguments: target and model's parameters`
      )
    throw new CHError(48, `fakehouse does not implement aggregate function ${name}`)
  },
  run: () => null,
})
AGGREGATES.stochasticLinearRegression = stochasticRegression('stochasticLinearRegression')
AGGREGATES.stochasticLogisticRegression = stochasticRegression('stochasticLogisticRegression')

AGGREGATES.studentTTestOneSample = {
  a: 'x*',
  ret: (args) => {
    if (args.length < 2) throw new CHError(36, 'Aggregate function studentTTestOneSample requires two arguments: sample_data and population_mean')
    return T('Tuple(t_statistic Float64, p_value Float64)')
  },
  run: (rows) => {
    const xs = rows.map((r) => toNumber(r[0]))
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1))
    const popMean = rows.length ? toNumber((rows[0] as unknown[])[1]) : 0
    const t = (mean - popMean) / (sd / Math.sqrt(xs.length))
    return [t, tPValue(t, xs.length - 1)]
  },
}

AGGREGATES.analysisOfVariance = {
  a: 'xx',
  ret: (args) => {
    // The group key must be a native unsigned integer (up to 64 bits).
    const g = bare(args[1] as CHType)
    if (!isInt(g) || !isUnsigned(g) || (INT_BITS[g.base] ?? 64) > 64)
      throw new CHError(36, 'Second argument of aggregate function analysisOfVariance should be a native unsigned integer')
    return T('Tuple(f_statistic Float64, p_value Float64)')
  },
  run: (rows) => {
    // The server keeps per-group count, sum and sum of squares and does the variance in one
    // pass, so huge values cancel to zero rather than to the true small F.
    const groups = new Map<number, [number, number, number]>()
    let sum = 0
    for (const r of rows) {
      const x = toNumber(r[0])
      const k = toNumber(r[1])
      if (!(k >= 0 && k < 1048576))
        throw new CHError(36, 'Too many groups for analysis of variance (should be no more than 1048576, got at least one group with a bigger index)')
      sum += x
      const g = groups.get(k) ?? [0, 0, 0]
      g[0]++
      g[1] += x
      g[2] += x * x
      groups.set(k, g)
    }
    if (groups.size < 2) throw new CHError(36, 'There should be more than one group to calculate f-statistics')
    let ssb = 0
    let ssw = 0
    for (const [c, s, q] of groups.values()) {
      ssb += (s * s) / c
      ssw += q - (s * s) / c
    }
    ssb -= (sum * sum) / rows.length
    const d1 = groups.size - 1
    const d2 = rows.length - groups.size
    const f = ssb / d1 / (ssw / d2)
    // The F CDF is I_{d1 f/(d1 f + d2)}(d1/2, d2/2).
    const p = 1 - incBeta(d1 / 2, d2 / 2, (d1 * f) / (d1 * f + d2))
    return [f, p]
  },
}

// intervalLengthSum(x, y): the length of the union of the [min(x, y), max(x, y)] intervals. Both
// arguments share one template type on the server.
AGGREGATES.intervalLengthSum = {
  a: 'xx',
  ret: (args) => {
    for (const [i, t] of args.entries()) {
      const b = bare(t)
      if (!isNumber(b) && !isTimeLike(b))
        throw new CHError(43, `Illegal type ${typeToString(t)} of argument #${i + 1} for aggregate function intervalLengthSum`)
      if (i && typeToString(b) !== typeToString(bare(args[0] as CHType)))
        throw new CHError(43, `Illegal type ${typeToString(t)} of argument #2 for aggregate function intervalLengthSum`)
    }
    return T('UInt64')
  },
  run: (rows) => {
    const ivs = rows
      .map((r) => [toNumber(r[0]), toNumber(r[1])] as [number, number])
      .map(([x, y]) => [Math.min(x, y), Math.max(x, y)] as [number, number])
      .sort((p, q) => p[0] - q[0])
    let total = 0
    let start = 0
    let end = 0
    let open = false
    for (const [s, e] of ivs) {
      if (!open) {
        ;[start, end, open] = [s, e, true]
      } else if (s <= end) end = Math.max(end, e)
      else {
        total += end - start
        ;[start, end] = [s, e]
      }
    }
    if (open) total += end - start
    return total
  },
}

// sumMapFiltered(keys)(arrays...): sumMap that keeps only the keys named in its parameter.
function mapFiltered(overflow: boolean): AggDef {
  const base = mapAgg('sum', overflow)
  const filterOf = (params: unknown[]) => {
    if (!params.length || !Array.isArray(params[0]))
      throw new CHError(43, 'Aggregate function sumMapFiltered requires a constant array of keys as its parameter')
    return params[0] as unknown[]
  }
  return {
    ...base,
    ret: (args, params, env) => {
      filterOf(params)
      return base.ret(args, [], env)
    },
    run: (rows, params, args, env) => {
      const keys = new Set(filterOf(params).map(valueKey))
      const filtered = rows.map((r) => {
        const [ks, ...vs] = (r.length === 1 ? r[0] : r) as unknown[][]
        const idx: number[] = []
        ;(ks ?? []).forEach((k, i) => {
          if (keys.has(valueKey(k))) idx.push(i)
        })
        return [idx.map((i) => (ks as unknown[])[i]), ...vs.map((v) => idx.map((i) => v[i]))]
      })
      return base.run(filtered, [], args, env)
    },
  }
}
AGGREGATES.sumMapWithOverflow = mapAgg('sum', true)
AGGREGATES.sumMapFiltered = mapFiltered(false)
AGGREGATES.sumMapFilteredWithOverflow = mapFiltered(true)

// Aggregates fakehouse does not compute: the server's argument checks, then error 48 (or the code after =).
for (const s of (
  'MVTEncode groupFormat hierarchicalKMeans groupArraySample histogram meanZTest sequenceCount sequenceMatch sequenceMatchEvents ' +
  'sparkbar windowFunnel largestTriangleThreeBuckets ' +
  'timeSeriesAvgToGrid timeSeriesChangesToGrid timeSeriesCountToGrid timeSeriesFirstToGrid timeSeriesIncreaseToGrid timeSeriesLinearRegressionToGrid ' +
  'timeSeriesMadToGrid timeSeriesMaxToGrid timeSeriesMinToGrid timeSeriesPresentToGrid timeSeriesQuantileToGrid timeSeriesResetsToGrid timeSeriesStddevToGrid ' +
  'timeSeriesStdvarToGrid timeSeriesSumToGrid timeSeriesTimestampOfFirstToGrid timeSeriesTimestampOfLastToGrid timeSeriesTimestampOfMaxToGrid ' +
  'timeSeriesTimestampOfMinToGrid timeSeriesDeltaToGrid timeSeriesDerivToGrid timeSeriesInstantDeltaToGrid timeSeriesInstantRateToGrid timeSeriesLastToGrid ' +
  'timeSeriesPredictLinearToGrid timeSeriesRateToGrid'
)
  .split(' ')
  .map((n) => `${n}/x*:1`)
  .concat(
    (
      'analysisOfVariance/xx contingency/xx cramersV/xx cramersVBiasCorrected/xx mannWhitneyUTest/xx studentTTest/xx theilsU/xx ' +
      'welchTTest/xx ' +
      'approx_top_sum/xx kolmogorovSmirnovTest/xx ' +
      'retention/uuu* intervalLengthSum/xs maxIntersections/xs maxIntersectionsPosition/xs ' +
      'distinctDynamicTypes/d distinctJSONPaths/d ' +
      'distinctJSONPathsAndTypes/d groupArrayIntersect/a sumMapFiltered/mm* sumMapFilteredWithOverflow/mm* sumMapWithOverflow/mm* sumMappedArrays/mm* ' +
      'minMappedArrays/mm* maxMappedArrays/mm* lagInFrame/x*# leadInFrame/x*# row_number/x*# lag/x*# lead/x*# cume_dist/x*# percentRank/x*# ntile/x# nth_value/xx# ' +
      'nonNegativeDerivative/xx# rank/# denseRank/# deltaSumTimestamp/nx gini/n ' +
      'estimateCompressionRatio approx_top_k  ' +
      '' +
      '' +
      'quantileDD/!q:1 ' +
      'quantileGK/!q:1 quantilesDD/!q:1 quantilesGK/!q:1 quantilePrometheusHistogram/xs quantilesPrometheusHistogram/xs mergedJSONPatch/xs groupNumericIndexedVector/xs ' +
      'sequenceNextNode/x*=63 timeSeriesBottomKMasks/x*=63 timeSeriesLimitKMasks/x*=63 timeSeriesTopKMasks/x*=63 timeSeriesGroupArray/x*=63 ' +
      'timeSeriesLastTwoSamples/x*=63 flameGraph/x*=446 aggThrow/x*=503'
    ).split(' ')
  )) {
  const [name, a, code] = s.split(/[/=]/) as [string, string?, string?]
  AGGREGATES[name] ??= {
    a,
    ret: () => {
      throw new CHError(Number(code ?? 48), `fakehouse does not implement aggregate function ${name}`)
    },
    run: () => null,
  }
}

/** One weighted point of the histogram: a mean and the mass it stands for. */
interface HistPoint {
  mean: number
  weight: number
}

const HIST_LIMIT = 250
const fuse = (a: HistPoint, b: HistPoint): HistPoint => ({
  mean: a.mean + (b.weight * (b.mean - a.mean)) / (b.weight + a.weight),
  weight: a.weight + b.weight,
})

/**
 * The server's adaptive histogram: Ben-Haim's distance-compression algorithm.
 * Points accumulate until twice the bin limit, then the closest neighbours fuse
 * down to the limit. The reported bins interpolate between the surviving means.
 */
class HistogramData {
  private size = 0
  private lower = Number.POSITIVE_INFINITY
  private upper = Number.NEGATIVE_INFINITY
  private sortedPrefix = 0
  private lastInserted = Number.NEGATIVE_INFINITY
  private points: HistPoint[] = []

  add(value: number, weight: number, maxBins: number): void {
    if (!Number.isFinite(value)) throw new CHError(117, "Invalid value (inf or nan) for aggregation by 'histogram' function")
    this.points[this.size++] = { mean: value, weight }
    // The common case is an already increasing input: only the tail needs sorting.
    if (this.sortedPrefix === this.size - 1 && this.lastInserted <= value) this.sortedPrefix++
    this.lastInserted = value
    this.lower = Math.min(this.lower, value)
    this.upper = Math.max(this.upper, value)
    if (this.size >= maxBins * 2) this.compress(maxBins)
  }

  private compress(maxBins: number): void {
    const cmp = (a: HistPoint, b: HistPoint) => a.mean - b.mean
    if (this.sortedPrefix === 0) {
      this.points.length = this.size
      this.points.sort(cmp)
    } else if (this.sortedPrefix < this.size) {
      const head = this.points.slice(0, this.sortedPrefix)
      const tail = this.points.slice(this.sortedPrefix, this.size).sort(cmp)
      const merged: HistPoint[] = []
      let i = 0
      let j = 0
      while (i < head.length && j < tail.length)
        merged.push(cmp(head[i] as HistPoint, tail[j] as HistPoint) <= 0 ? (head[i++] as HistPoint) : (tail[j++] as HistPoint))
      while (i < head.length) merged.push(head[i++] as HistPoint)
      while (j < tail.length) merged.push(tail[j++] as HistPoint)
      this.points = merged
    }
    this.sortedPrefix = this.size
    this.lastInserted = this.size ? (this.points[this.size - 1] as HistPoint).mean : Number.NEGATIVE_INFINITY
    if (this.size <= maxBins) return

    let newSize = this.size
    const previous: number[] = []
    const next: number[] = []
    const active: boolean[] = []
    for (let i = 0; i <= this.size; i++) {
      previous[i] = i - 1
      next[i] = i + 1
      active[i] = true
    }
    active[this.size] = false
    next[this.size] = 0
    previous[0] = this.size

    const remove = (i: number) => {
      previous[next[i] as number] = previous[i] as number
      next[previous[i] as number] = next[i] as number
      active[i] = false
    }
    const quality = (i: number) => (this.points[next[i] as number] as HistPoint).mean - (this.points[i] as HistPoint).mean

    // std::priority_queue<pair<Mean, UInt32>, ..., greater<>>: smallest distance, then smallest index.
    const heap: [number, number][] = []
    const less = (a: [number, number], b: [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
    const push = (item: [number, number]) => {
      heap.push(item)
      let i = heap.length - 1
      while (i > 0) {
        const p = (i - 1) >> 1
        if (!less(heap[i] as [number, number], heap[p] as [number, number])) break
        ;[heap[i], heap[p]] = [heap[p] as [number, number], heap[i] as [number, number]]
        i = p
      }
    }
    const pop = (): [number, number] => {
      const top = heap[0] as [number, number]
      const last = heap.pop()
      if (heap.length && last) {
        heap[0] = last
        let i = 0
        for (;;) {
          const l = 2 * i + 1
          const r = l + 1
          let small = i
          if (l < heap.length && less(heap[l] as [number, number], heap[small] as [number, number])) small = l
          if (r < heap.length && less(heap[r] as [number, number], heap[small] as [number, number])) small = r
          if (small === i) break
          ;[heap[i], heap[small]] = [heap[small] as [number, number], heap[i] as [number, number]]
          i = small
        }
      }
      return top
    }
    for (let i = 0; i + 1 < this.size; i++) push([quality(i), i])

    while (newSize > maxBins && heap.length) {
      const [distance, left] = pop()
      const right = next[left] as number
      if (!active[left] || !active[right] || quality(left) > distance) continue
      this.points[left] = fuse(this.points[left] as HistPoint, this.points[right] as HistPoint)
      remove(right)
      if (active[next[left] as number]) push([quality(left), left])
      if (active[previous[left] as number]) push([quality(previous[left] as number), previous[left] as number])
      newSize--
    }

    let left = 0
    for (let right = 0; right < this.size; right++) {
      if (active[right]) this.points[left++] = this.points[right] as HistPoint
    }
    this.size = newSize
    this.points.length = newSize
    this.sortedPrefix = newSize
    this.lastInserted = newSize ? (this.points[newSize - 1] as HistPoint).mean : Number.NEGATIVE_INFINITY
  }

  /** Fuse points whose text output would differ only in the last digit. */
  private unique(): void {
    if (!this.size) return
    let left = 0
    for (let right = 1; right < this.size; right++) {
      const minDiff = 10 * ((this.points[left] as HistPoint).mean + (this.points[right] as HistPoint).mean) * Number.EPSILON
      if ((this.points[left] as HistPoint).mean + Math.abs(minDiff) >= (this.points[right] as HistPoint).mean) {
        this.points[left] = fuse(this.points[left] as HistPoint, this.points[right] as HistPoint)
      } else {
        left++
        this.points[left] = this.points[right] as HistPoint
      }
    }
    this.size = left + 1
  }

  result(maxBins: number): [number, number, number][] {
    this.compress(maxBins)
    this.unique()
    const out: [number, number, number][] = []
    for (let i = 0; i < this.size; i++) {
      const point = this.points[i] as HistPoint
      const prev = this.points[i - 1]
      const next = this.points[i + 1]
      const lower = i === 0 ? this.lower : (point.mean + (prev as HistPoint).mean) / 2
      const upper = i + 1 === this.size ? this.upper : (point.mean + (next as HistPoint).mean) / 2
      const lowerWeight = i === 0 ? point.weight : ((prev as HistPoint).weight + point.weight * 3) / 4
      const upperWeight = i + 1 === this.size ? point.weight : ((next as HistPoint).weight + point.weight * 3) / 4
      out.push([lower, upper, (lowerWeight + upperWeight) / 2])
    }
    return out
  }
}

const histogramBins = (params: unknown[]): number => {
  if (params.length !== 1) throw new CHError(42, "Number of arguments for aggregate function histogram doesn't match: the bucket count is required")
  const n = toNumber(params[0])
  if (!Number.isInteger(n)) throw new CHError(36, 'Bin count should be an integer')
  if (n === 0) throw new CHError(36, 'Bin count should be positive')
  if (n > HIST_LIMIT) throw new CHError(69, `Unsupported bins count. Should not be greater than ${HIST_LIMIT}`)
  return n
}

AGGREGATES.histogram = {
  a: 'x',
  ret: (_args, params) => {
    histogramBins(params)
    return T('Array(Tuple(Float64, Float64, Float64))')
  },
  run: (rows, params) => {
    const maxBins = histogramBins(params)
    const data = new HistogramData()
    for (const row of rows) data.add(toNumber(row[0]), 1, maxBins)
    return data.result(maxBins)
  },
}

/** topK and topKWeighted: the most frequent values (by count or summed weight), ties in first-seen order. */
function topK(weighted: boolean): AggDef {
  return {
    a: weighted ? 'xi' : 'x',
    ret: (args, params) => {
      if (params.some((p) => toNumber(p) < 1 || toNumber(p) > 0xffffff)) throw new CHError(69, 'Too large parameter for aggregate function topK')
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, [n = 10]) => {
      const counts = new Map<string, [unknown, number]>()
      for (const r of rows) {
        const k = valueKey(r[0])
        const c = counts.get(k) ?? (counts.set(k, [r[0], 0]).get(k) as [unknown, number])
        c[1] += weighted ? toNumber(r[1]) : 1
      }
      return [...counts.values()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, toNumber(n))
        .map((x) => x[0])
    },
    notNullable: true,
  }
}

/** groupArrayMovingSum and groupArrayMovingAvg over a window of the last N values (all of them by default). */
function moving(avg: boolean): AggDef {
  const name = avg ? 'groupArrayMovingAvg' : 'groupArrayMovingSum'
  return {
    ret: (args, params, env, paramTypes) => {
      // 23.3 accepted a signed zero (and kept nothing); 24.8 and later reject any zero.
      if (Number.parseInt(env?.version ?? '', 10) < 24) {
        if (!zeroParam(name, params, paramTypes, env) && params.length) positive(name, params[0])
      } else if (params.length) positive(name, params[0])
      const t = sumType(args[0] as CHType)
      return { base: 'Array', args: [avg && !isDecimal(t) ? F64 : t] }
    },
    run: (rows, params, args) => {
      const w = params.length ? toNumber(params[0]) : rows.length
      // A zero window keeps no element: a sum of nothing is 0, an average of nothing is NULL.
      if (w === 0) return rows.map(() => (avg ? null : 0))
      const v = rows.map((r) => toNumber(r[0]))
      // Decimal averages divide the scaled integer and truncate, as the server does.
      const k = isDecimal(args[0] as CHType) ? 10 ** decimalScale(args[0] as CHType) : 0
      let s = 0
      return v.map((x, i) => {
        s += x - (i >= w ? (v[i - w] as number) : 0)
        return !avg ? s : k ? Math.trunc(Math.round(s * k) / w) / k : s / w
      })
    },
  }
}

function positive(name: string, n: unknown): true {
  if (!(Number.isInteger(n) && (n as number) > 0)) throw new CHError(36, `Parameter for aggregate function ${name} should be a positive integer`)
  return true
}

/**
 * A max_elements parameter, including zero. Before 25.8 an unsigned zero errors but a signed
 * one is accepted and keeps nothing; 25.8 and later reject zero whatever its type.
 * Returns true when the parameter is a (signed, pre-25.8) zero.
 */
function zeroParam(name: string, params: unknown[], paramTypes?: CHType[], env?: Env): boolean {
  if (!params.length) return false
  if (toNumber(params[0]) !== 0) {
    positiveParam(name, params, env)
    return false
  }
  const t = paramTypes?.[0] === undefined ? undefined : bare(paramTypes[0] as CHType)
  const signedInt = t !== undefined && isInt(t) && !isUnsigned(t)
  if (Number.parseInt(env?.version ?? '', 10) >= 25 || !signedInt) positive(name, params[0])
  return true
}

/** A max_elements parameter: 25.8 and later reject a non-positive one whatever its type; older servers did not. */
function positiveParam(name: string, params: unknown[], env?: Env): void {
  if (params.length && !(Number.parseInt(env?.version ?? '', 10) < 25)) positive(name, params[0])
}

/** regr_*(y, x) from the sums n, Σx, Σy, Σxy, Σx², Σy². */
function regr(f: (m: N6) => number): AggDef {
  return { a: 'nn', ret: () => F64, run: (rows) => f(pairSums(rows, 1, 0)) }
}

/** argAndMax(x, y), argAndMin(x, y): the tuple (x, y) at the extreme y. */
function argAnd(dir: 1 | -1): AggDef {
  return {
    a: 'xx',
    ret: (args) => ({ base: 'Tuple', args: [args[0] as CHType, args[1] as CHType] }),
    run: (rows, _p, args) => {
      let best: unknown[] | undefined
      for (const r of rows) if (!best || compareValues(r[1], best[1]) * dir > 0) best = r
      return best ? [best[0], best[1]] : args.map(defaultOf)
    },
  }
}

/** groupBitmapAnd, -Or, -Xor: the cardinality of the combined bitmaps of groupBitmap (or groupBitmapAnd...) states. */
function bitmapOp(op: string): AggDef {
  const chain = (t: CHType): CHType => {
    const st = stateOf(t)
    if (!st || !/^groupBitmap(And|Or|Xor)?$/.test(st.r.base))
      throw new CHError(43, `Illegal type ${typeToString(t)} of argument for aggregate function groupBitmap${op}`)
    return st.r.base === 'groupBitmap' ? bare(st.args[0] as CHType) : chain(st.args[0] as CHType)
  }
  const combine = (o: string, [first, ...sets]: Set<string>[]) => {
    let a = first as Set<string>
    for (const s of sets) {
      const prev = a
      a = new Set(o === 'Or' ? [...prev, ...s] : o === 'And' ? [...prev].filter((k) => s.has(k)) : [...prev, ...s].filter((k) => !(prev.has(k) && s.has(k))))
    }
    return a
  }
  const bitmap = (v: unknown, t: CHType): Set<string> => {
    const st = stateOf(t) as NonNullable<ReturnType<typeof stateOf>>
    const rows = stateRows(v)
    if (st.r.base === 'groupBitmap') return new Set(rows.map((r) => valueKey(r[0])))
    return rows.length
      ? combine(
          st.r.base.slice(11),
          rows.map((r) => bitmap(r[0], st.args[0] as CHType))
        )
      : new Set()
  }
  return {
    a: 'g',
    ret: (args) => chain(args[0] as CHType),
    run: (rows, _p, args) =>
      rows.length
        ? combine(
            op,
            rows.map((r) => bitmap(r[0], args[0] as CHType))
          ).size
        : 0,
  }
}

/** groupBitOr, groupBitAnd, groupBitXor in BigInt, so 64-bit values keep every bit. */
function bits(op: (a: bigint, b: bigint) => bigint): AggDef {
  return {
    a: 'i',
    ret: (args) => bare(args[0] as CHType),
    run: (rows) => {
      if (!rows.length) return 0
      const acc = rows.map((r) => BigInt(r[0] as number)).reduce(op)
      return typeof rows[0]?.[0] === 'bigint' ? acc : Number(acc)
    },
  }
}

/** sumMap, minMap, maxMap over (keys, values...) arrays or one tuple of them: per key, sorted by key. */
function mapAgg(op: 'sum' | 'min' | 'max', overflow = false): AggDef {
  const parts = (args: CHType[]) => (args.length === 1 && isTuple(args[0] as CHType) ? tupleElements(bare(args[0] as CHType)).map((e) => e.type) : args)
  return {
    nullAware: true,
    a: 'xx*',
    ret: (args) => {
      const ts = parts(args)
      if (ts.length < 2 || !ts.every(isArray) || ts.some((t) => isNothing(inner(bare(t)))))
        throw new CHError(43, `Aggregate function ${op}Map requires an array of keys and arrays of values`)
      return {
        base: 'Tuple',
        args: ts.map((t, i) => {
          const el = stripNullable(inner(bare(t)))
          return { base: 'Array', args: [i && op === 'sum' && !overflow ? sumType(el) : el] }
        }),
      }
    },
    run: (rows, _p, args, env) => {
      const old = Number.parseInt(env.version, 10) < 24
      const zero = parts(args)
        .slice(1)
        .map((t) => defaultValue(stripNullable(inner(bare(t)))))
      const acc = new Map<string, [unknown, unknown[]]>()
      for (const r of rows) {
        const [ks, ...vs] = (r.length === 1 ? r[0] : r) as unknown[][]
        ;(ks ?? []).forEach((k, i) => {
          const key = valueKey(k)
          const e = acc.get(key) ?? (acc.set(key, [k, vs.map(() => undefined)]).get(key) as [unknown, unknown[]])
          vs.forEach((col, j) => {
            // 23.3 resets the value on NULL; later servers ignore it, keeping the default for a
            // key that only ever saw NULL.
            if (col[i] === null) {
              if (old && op !== 'sum') e[1][j] = zero[j]
              return
            }
            const x = col[i]
            const cur = e[1][j]
            if (cur === undefined) e[1][j] = x
            else if (op === 'sum')
              e[1][j] = overflow ? wrapInt(toNumber(cur) + toNumber(x), inner(bare(parts(args)[j + 1] as CHType))) : toNumber(cur) + toNumber(x)
            else if (compareValues(x, cur) * (op === 'min' ? -1 : 1) > 0) e[1][j] = x
          })
        })
      }
      // sumMap drops keys whose sums are all zero, unless the values are Nullable.
      const keep = parts(args).map((t) => op !== 'sum' || hasNullable(inner(bare(t))))
      const entries = [...acc.values()]
        .filter((e) => op !== 'sum' || e[1].some((x, j) => x !== undefined && (keep[j + 1] || toNumber(x) !== 0)))
        .sort((a, b) => compareValues(a[0], b[0]))
      return [entries.map((e) => e[0]), ...zero.map((z, j) => entries.map((e) => e[1][j] ?? z))]
    },
  }
}

// The plain statistics accumulate power sums and the *Stable ones Welford's running means, as on the
// server: the two round differently and results are compared to the last bit.
function moments(f: (m: N5) => number): AggDef {
  return {
    a: 'n',
    ret: () => F64,
    run: (rows) => {
      const m: N5 = [0, 0, 0, 0, 0]
      for (const r of rows) {
        const x = toNumber(r[0])
        m[0]++
        m[1] += x
        m[2] += x * x
        m[3] += x * x * x
        m[4] += x * x * x * x
      }
      return f(m)
    },
  }
}

type N5 = [number, number, number, number, number]
type N6 = [...N5, number]

function variance([n, s1, s2]: N5, samp: number): number {
  return Math.max(0, (s2 - (s1 * s1) / n) / (n - samp))
}

function central([n, s1, s2, s3, s4]: N5, k: number): number {
  const u = s1 / n
  return (k === 3 ? s3 - (3 * s2 - 2 * s1 * u) * u : s4 - (4 * s3 - (6 * s2 - 3 * s1 * u) * u) * u) / n
}

function welford(f: (s: [number, number, number, number]) => number, arity = 1): AggDef {
  return {
    a: arity === 2 ? 'xx' : 'x',
    ret: (args, _p, env) => {
      // 23.3 reports a non-numeric argument as an illegal type; later versions as unimplemented.
      if (args.some((t) => !isNumber(t) && !isNothing(t)))
        throw new CHError(env && Number.parseInt(env.version, 10) < 24 ? 43 : 48, `Statistics are not implemented for ${typeToString(args[0] as CHType)}`)
      return F64
    },
    run: (rows) => {
      let [n, mx, my, co, sx, sy] = [0, 0, 0, 0, 0, 0]
      for (const r of rows) {
        const x = toNumber(r[0])
        const y = toNumber(r[arity - 1])
        const dx = x - mx
        const dy = y - my
        n++
        mx += dx / n
        my += dy / n
        co += (x - mx) * dy
        sx += dx * (x - mx)
        sy += dy * (y - my)
      }
      return f([n, co, sx, sy])
    },
  }
}

/** Sums n, Σx, Σy, Σxy, Σx², Σy² of two columns. */
function pairSums(rows: unknown[][], i: number, j: number): N6 {
  const m: N6 = [0, 0, 0, 0, 0, 0]
  for (const r of rows) {
    const x = toNumber(r[i])
    const y = toNumber(r[j])
    m[0]++
    m[1] += x
    m[2] += y
    m[3] += x * y
    m[4] += x * x
    m[5] += y * y
  }
  return m
}
function cov(samp: number) {
  return ([n, x, y, xy]: N6) => (xy - (x * y) / n) / (n - samp)
}
function corr([n, x, y, xy, xx, yy]: N6): number {
  return (n * xy - x * y) / Math.sqrt((n * xx - x * x) * (n * yy - y * y))
}

/** covarPop, corr...; the *Matrix forms take any number of columns and answer every pair. */
function pairs(f: (m: N6) => number, matrix = false): AggDef {
  return {
    a: matrix ? 'nn*' : 'nn',
    ret: () => (matrix ? T('Array(Array(Float64))') : F64),
    run: (rows, _p, args) => (matrix ? args.map((_, i) => args.map((_, j) => f(pairSums(rows, i, j)))) : f(pairSums(rows, 0, 1))),
  }
}

const CI_AGG = new Set(['count', 'sum', 'avg', 'min', 'max', 'any', 'median'])
const ALIASES: Record<string, string> = { countDistinct: 'uniqExact', COUNTDISTINCT: 'uniqExact', first_value: 'any', last_value: 'anyLast', any_value: 'any' }

export interface ResolvedAgg {
  base: string
  def: AggDef
  combinators: string[]
}

function baseAgg(name: string): AggDef | undefined {
  if (AGGREGATES[name]) return AGGREGATES[name]
  const lower = name.toLowerCase()
  if (CI_AGG.has(lower)) return AGGREGATES[lower]
  return undefined
}

/** Resolve `sumIf`, `uniqExactArray`, `minOrNull`, `countDistinctIf`... */
export function resolveAggregate(name: string): ResolvedAgg | null {
  const combos: string[] = []
  let rest = name
  for (let guard = 0; guard < 6; guard++) {
    const alias = ALIASES[rest] ?? ALIASES[rest.toLowerCase()] ?? (rest.toLowerCase() === 'countdistinct' ? 'uniqExact' : undefined)
    const def = baseAgg(alias ?? rest)
    if (def) {
      const ordered = combos.reverse()
      // A combinator applied twice in a row (-IfIf, -ArrayArray) is an illegal aggregation.
      for (let i = 1; i < ordered.length; i++)
        if (ordered[i] === ordered[i - 1]) throw new CHError(184, `Illegal aggregate function combinator ${ordered[i]} for function ${alias ?? rest}`)
      return { base: alias ?? rest, def, combinators: ordered }
    }
    const m = /(If|Distinct|OrNull|OrDefault|Array|ForEach|State|Merge|SimpleState|Resample|ArgMin|ArgMax)$/.exec(rest)
    if (!m || m.index === 0) return null
    combos.push(m[1] as string)
    rest = rest.slice(0, m.index)
  }
  return null
}

export const isAggregateName = (name: string) => resolveAggregate(name) !== null

/** An aggregate function state (-State): the argument rows it has seen, so -Merge and finalizeAggregation can finish it later. */
export class AggState {
  /** text is the state's serialized bytes (as binary string text), what toString and hex print. */
  constructor(
    readonly rows: unknown[][],
    readonly text = ''
  ) {}
  toString(): string {
    return this.text
  }
}

/** Bytes as binary string text: bytes above 0x7f become lone low surrogates that stringBytes turns back. */
const byteText = (bytes: number[]): string => bytes.map((b) => (b < 0x80 ? String.fromCharCode(b) : String.fromCharCode(0xdc00 + b))).join('')
const varUInt = (n: number): number[] => {
  const out: number[] = []
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0))
    n = Math.floor(n / 128)
  } while (n)
  return out
}
const le = (n: number, width: number): number[] => Array.from({ length: width }, (_, i) => Math.floor(n / 2 ** (8 * i)) & 0xff)

/** Native bytes of one scalar value (integers and strings), for states that embed values. */
function serializeScalarText(v: unknown, t: CHType): string {
  const b = bare(t)
  if (isStringLike(b)) return String(v)
  const bits = INT_BITS[b.base] ?? 64
  const n = BigInt.asUintN(bits, BigInt(typeof v === 'boolean' ? +v : Math.trunc(toNumber(v))))
  return byteText(Array.from({ length: bits / 8 }, (_, i) => Number((n >> BigInt(8 * i)) & 255n)))
}
const isStringLike = (t: CHType) => t.base === 'String' || t.base === 'FixedString'

/**
 * Serialized bytes of an aggregate state, for toString/hex. Only the functions whose
 * format the oracle pins down are written; anything else has no text.
 */
function serializeStateText(r: ResolvedAgg, rows: unknown[][], params: unknown[], args: CHType[], env: Env, n = r.combinators.length): string {
  if (n === 0) return serializeBaseText(r.base, rows, params, args, env)
  const outer = r.combinators[n - 1]
  switch (outer) {
    case 'State':
      return serializeStateText(r, rows, params, args, env, n - 1)
    case 'ForEach': {
      const width = Math.max(0, ...rows.map((row) => ((row[0] as unknown[]) ?? []).length))
      const types = args.map((t) => inner(bare(t)))
      const out = le(width, 8)
      for (let i = 0; i < width; i++) {
        const sub = rows.map((row) => (row as unknown[][]).map((a) => a[i])).filter((x) => x[0] !== undefined)
        out.push(...Array.from(serializeStateText(r, sub, params, types, env, n - 1), (c) => c.charCodeAt(0) & 0xff))
      }
      return byteText(out)
    }
    default:
      return serializeStateText(r, rows, params, args, env, n - 1)
  }
}

function serializeBaseText(base: string, rows: unknown[][], params: unknown[], args: CHType[], env: Env): string {
  const major = Number.parseInt(env.version, 10)
  if (base === 'count') return byteText(varUInt(rows.length))
  if (base === 'avg') {
    // Avg keeps the sum then the count: the sum in the argument's accumulator type, the count as a varint.
    const t = bare(args[0] as CHType)
    if (!(isInt(t) || t.base === 'Bool')) return ''
    let sum = 0n
    for (const row of rows) if (row[0] !== null) sum += typeof row[0] === 'bigint' ? (row[0] as bigint) : BigInt(Math.trunc(toNumber(row[0])))
    const bits = (INT_BITS[t.base] ?? 64) > 64 ? (INT_BITS[t.base] as number) : 64
    const wrapped = isUnsigned(t) || t.base === 'Bool' ? BigInt.asUintN(bits, sum) : BigInt.asIntN(bits, sum)
    const out: number[] = []
    for (let n = wrapped, i = 0; i < bits / 8; i++, n >>= 8n) out.push(Number(n & 255n))
    out.push(...varUInt(rows.length))
    return byteText(out)
  }
  if (base === 'sumMap' || base === 'sumMapFiltered' || base === 'sumMapWithOverflow' || base === 'sumMapFilteredWithOverflow') {
    // The sums as a Map: varint size then each key and its summed value, keys in order.
    const filter = base.startsWith('sumMapFiltered') ? (params[0] as unknown[]) : null
    const keyType = inner(bare(args[0] as CHType))
    const valType = sumType(inner(bare(args[1] as CHType)))
    const sums = new Map<string, { k: unknown; v: number }>()
    for (const row of rows) {
      const keys = row[0] as unknown[]
      const vals = row[1] as unknown[]
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        if (filter && !filter.some((f) => valueKey(f) === valueKey(k))) continue
        const id = valueKey(k)
        const hit = sums.get(id)
        if (hit) hit.v += toNumber(vals[i])
        else sums.set(id, { k, v: toNumber(vals[i]) })
      }
    }
    const entries = [...sums.values()].sort((a, b) => compareValues(a.k, b.k))
    const out: number[] = [...varUInt(entries.length)]
    for (const e of entries) {
      out.push(...Array.from(serializeScalarText(e.k, keyType), (c) => c.charCodeAt(0) & 0xff))
      out.push(...Array.from(serializeScalarText(e.v, valType), (c) => c.charCodeAt(0) & 0xff))
    }
    return byteText(out)
  }
  if (base === 'uniq') {
    const arg = args[0]
    const nullable = arg !== undefined && hasNullable(arg)
    const hashes: number[] = []
    for (const row of rows) {
      if (row[0] === null) continue
      const h = uniqHash(row[0])
      // A value hashed another way (strings, floats) is not reproduced: leave the state without text.
      if (h === null) return ''
      hashes.push(h)
    }
    const distinct = [...new Set(hashes)]
    // uniq keeps a set of 32-bit hashes: [version 0 from 26.x][flag 0][varint size][hashes].
    const out: number[] = nullable ? [1] : []
    if (major >= 26) out.push(0)
    out.push(0, ...varUInt(distinct.length))
    for (const h of distinct) out.push(...le(h, 4))
    return byteText(out)
  }
  return ''
}

/** The rows of a state; anything else (a state cast from bytes) is unreadable to fakehouse. */
export function stateRows(v: unknown): unknown[][] {
  if (!(v instanceof AggState)) throw new CHError(33, 'Cannot read all data of the aggregate function state')
  return v.rows
}

/**
 * Reject state bytes a cast cannot hold, for the functions whose format is known: a
 * short fixed-width read is CANNOT_READ_ALL_DATA (33) and a huge container size is
 * TOO_LARGE_ARRAY_SIZE (128), as the server reports them.
 */
export function checkStateBytes(v: string, name: string): void {
  const bytes = stringBytes(v)
  if (/^topK/.test(name)) {
    // A version byte and a 64-bit capacity come first.
    if (bytes.length < 9) throw new CHError(33, 'Cannot read all data of the aggregate function state')
    return
  }
  if (/^minDistinct/.test(name)) {
    // -Distinct keeps a set: a varint size, then the values. A size past any real array is refused.
    let n = 0
    let shift = 1
    for (let i = 0; i < bytes.length && i < 10; i++) {
      const b = bytes[i] as number
      n += (b & 0x7f) * shift
      shift *= 128
      if (!(b & 0x80)) break
    }
    if (n > 2 ** 32) throw new CHError(128, 'Too large array size')
    return
  }
  if (/^minForEach/.test(name)) {
    // -ForEach keeps an Array of nested states: its UInt64 size comes first.
    let n = 0n
    for (let i = 0; i < Math.min(8, bytes.length); i++) n |= BigInt(bytes[i] as number) << BigInt(8 * i)
    if (n > 2n ** 32n) throw new CHError(128, 'Too large array size')
  }
}

const stateName = (r: ResolvedAgg, n: number, params: unknown[]) =>
  r.base + r.combinators.slice(0, n).join('') + (params.length ? `(${params.map((p) => (typeof p === 'string' ? `'${p}'` : String(p))).join(', ')})` : '')

/** The function, parameters and argument types an AggregateFunction(...) type describes. */
export function stateOf(t: CHType): { r: ResolvedAgg; name: string; params: unknown[]; args: CHType[] } | null {
  const b = bare(t)
  if (b.base !== 'AggregateFunction') return null
  const [head = '', ...rest] = b.args.map((a) => ('lit' in a ? a.lit : typeToString(a as CHType)))
  const m = /^(\w+)(?:\((.*)\))?$/s.exec(head)
  const r = m && resolveAggregate(m[1] as string)
  if (!r) return null
  const params = m[2] ? m[2].split(',').map((p) => (Number.isNaN(Number(p)) ? p.trim().replace(/^'|'$/g, '') : Number(p))) : []
  return { r, name: m[1] as string, params, args: rest.map((x) => parseType(x)) }
}

/** The state argument of -Merge: an AggregateFunction of the same function, else error 43. */
function mergeSource(r: ResolvedAgg, n: number, args: CHType[]) {
  const st = args.length === 1 ? stateOf(args[0] as CHType) : null
  const want = r.base + r.combinators.slice(0, n - 1).join('')
  if (!st || st.name !== want)
    throw new CHError(
      43,
      `Illegal type ${args[0] ? typeToString(args[0]) : 'nothing'} of argument for aggregate function ${want}Merge, expected AggregateFunction(${want}, ...)`
    )
  return st
}

/** Return type of an aggregate call; combinators apply from the outermost (last) one in. */
/** A Nullable anywhere inside a Tuple makes the whole value nullable. */
const nullableDeep = (t: CHType): boolean => hasNullable(t) || (bare(t).base === 'Tuple' && tupleElements(bare(t)).some((e) => nullableDeep(e.type)))

export function aggregateType(r: ResolvedAgg, args: CHType[], params: unknown[], n = r.combinators.length, env?: Env, paramTypes?: CHType[]): CHType {
  const outer = r.combinators[n - 1]
  const next = (a: CHType[], p = params) => aggregateType(r, a, p, n - 1, env, paramTypes)
  switch (outer) {
    case undefined: {
      // An argument that is only NULL makes every aggregate but count and uniq NULL.
      if (!r.def.rejectsNothing && !/^(count|uniq)/.test(r.base) && args.some((t) => hasNullable(t) && isNothing(t))) return T('Nullable(Nothing)')
      checkArgs(r.base, r.def.a ?? 'x', args.map(stripLC), params, env?.version)
      const ret = r.def.ret(
        args.map((t) => (r.def.nullAware ? t : stripNullable(t))),
        params,
        env,
        paramTypes
      )
      // From 26.x a Nullable inside a Tuple makes the whole result Nullable; earlier only a top-level one does.
      const major = Number.parseInt(env?.version ?? '', 10)
      const nullableArg = major >= 26 ? args.some((t) => nullableDeep(t)) : args.some((t) => hasNullable(t))
      if (nullableArg && !r.def.notNullable && !r.def.nullAware) {
        const wrapped = makeNullable(ret)
        // 26.x wraps a Tuple whose elements are all Nullable (the tuple itself can be NULL); -If does not.
        const allNullableTuple = ret.base === 'Tuple' && tupleElements(ret).every((e) => hasNullable(e.type))
        return major >= 26 && allNullableTuple && !r.combinators.includes('If') && wrapped === ret ? { base: 'Nullable', args: [ret] } : wrapped
      }
      return ret
    }
    case 'If':
      if (!args.length) throw new CHError(42, `Aggregate function ${r.base}If requires at least one argument`)
      return next(args.slice(0, -1))
    case 'ArgMin':
    case 'ArgMax': {
      // The ArgMin/ArgMax combinators arrived in 24.1.
      if (Number.parseInt(env?.version ?? '', 10) < 24) throw new CHError(46, `Aggregate function ${r.base}${outer} does not exist`)
      // The last argument is the key: the aggregate runs on the rows holding its extreme value.
      if (args.length < 2) throw new CHError(42, `Aggregate function ${r.base}${outer} requires at least two arguments`)
      if (stateOf(args[args.length - 1] as CHType))
        throw new CHError(43, `Illegal type ${typeToString(args[args.length - 1] as CHType)} of argument for aggregate function ${r.base}${outer}`)
      return next(args.slice(0, -1))
    }
    case 'Array':
    case 'ForEach': {
      const bad = args.find((t) => !isArray(t))
      if (bad) throw new CHError(43, `Illegal type ${typeToString(bad)} of argument for aggregate function with ${outer} suffix. Must be array.`)
      const ret = next(args.map((t) => inner(bare(t))))
      return outer === 'ForEach' ? { base: 'Array', args: [ret] } : ret
    }
    case 'OrNull': {
      const ret = next(args)
      return isNothing(ret) ? ret : makeNullable(ret)
    }
    case 'State':
      if (r.combinators[n - 2] === 'Merge') return mergeSource(r, n - 1, args) && (args[0] as CHType)
      next(args)
      return { base: 'AggregateFunction', args: [{ lit: stateName(r, n - 1, params) }, ...args] }
    case 'SimpleState':
      return { base: 'SimpleAggregateFunction', args: [{ lit: stateName(r, n - 1, []) }, next(args)] }
    case 'Merge': {
      const st = mergeSource(r, n, args)
      return aggregateType(st.r, st.args, st.params, st.r.combinators.length, env)
    }
    case 'Resample':
      if (params.length < 3 || args.length < 2)
        throw new CHError(42, `Aggregate function ${r.base}Resample needs start, end and step parameters and a key argument`)
      return { base: 'Array', args: [next(args.slice(0, -1), params.slice(0, -3))] }
    default:
      return next(args)
  }
}

export function runAggregate(r: ResolvedAgg, rows: unknown[][], params: unknown[], args: CHType[], ret: CHType, env: Env, n = r.combinators.length): unknown {
  const outer = r.combinators[n - 1]
  const next = (data: unknown[][], types = args, rt = ret, p = params) => runAggregate(r, data, p, types, rt, env, n - 1)
  switch (outer) {
    case undefined: {
      if (typeToString(ret) === 'Nullable(Nothing)') return null
      const data = r.def.nullAware ? rows : rows.filter((row) => row.every((x) => x !== null))
      if (data.length === 0 && stripLC(ret).base === 'Nullable' && r.base !== 'count') return null
      return r.def.run(
        data,
        params,
        args.map((t) => stripNullable(t)),
        env
      )
    }
    case 'If':
      return next(
        rows.filter((row) => truthy(row[row.length - 1] ?? 0)).map((row) => row.slice(0, -1)),
        args.slice(0, -1)
      )
    case 'ArgMin':
    case 'ArgMax': {
      const dir = outer === 'ArgMax' ? 1 : -1
      let best: unknown
      for (const row of rows) {
        const k = row[row.length - 1]
        if (best === undefined || compareValues(k, best) * dir > 0) best = k
      }
      const kept = best === undefined ? [] : rows.filter((row) => compareValues(row[row.length - 1], best) === 0)
      return next(
        kept.map((row) => row.slice(0, -1)),
        args.slice(0, -1)
      )
    }
    case 'Array':
      return next(
        rows.flatMap((row) => {
          const arrs = row as unknown[][]
          if (arrs.some((a) => a.length !== (arrs[0] as unknown[]).length))
            throw new CHError(190, 'All arrays in an aggregate function with Array suffix must be of the same size')
          return (arrs[0] as unknown[]).map((_, i) => arrs.map((a) => a[i]))
        }),
        args.map((t) => inner(bare(t)))
      )
    case 'ForEach': {
      const width = Math.max(0, ...rows.map((row) => ((row[0] as unknown[]) ?? []).length))
      const types = args.map((t) => inner(bare(t)))
      return Array.from({ length: width }, (_, i) =>
        next(
          rows.map((row) => (row as unknown[][]).map((a) => a[i])).filter((x) => x[0] !== undefined),
          types,
          inner(ret)
        )
      )
    }
    case 'OrNull':
      return rows.length ? next(rows) : null
    case 'OrDefault':
      return rows.length ? next(rows) : defaultOf(ret)
    case 'Resample': {
      // One result per key range [start + i * step, min(start + (i + 1) * step, end)): the last range stops at end.
      const [start, end, step] = params.slice(-3).map(toNumber) as [number, number, number]
      const key = rows.map((row) => toNumber(row[row.length - 1]))
      return Array.from({ length: Math.max(0, Math.ceil((end - start) / step)) }, (_, i) =>
        next(
          rows
            .filter((_, j) => (key[j] as number) >= start + i * step && (key[j] as number) < Math.min(start + (i + 1) * step, end))
            .map((row) => row.slice(0, -1)),
          args.slice(0, -1),
          inner(bare(ret)),
          params.slice(0, -3)
        )
      )
    }
    case 'Distinct': {
      const seen = new Set<string>()
      return next(rows.filter((row) => !seen.has(rowKey(row)) && Boolean(seen.add(rowKey(row)))))
    }
    case 'State': {
      const data = r.combinators[n - 2] === 'Merge' ? rows.flatMap((row) => stateRows(row[0])) : rows
      return new AggState(data, serializeStateText(r, data, params, args, env, n))
    }
    case 'Merge': {
      const st = mergeSource(r, n, args)
      return runAggregate(
        st.r,
        rows.flatMap((row) => stateRows(row[0])),
        st.params,
        st.args,
        ret,
        env
      )
    }
    default:
      return next(rows)
  }
}

export function assertAggregate(name: string): ResolvedAgg {
  const r = resolveAggregate(name)
  if (!r) throw new CHError(63, `Unknown aggregate function ${name}`)
  return r
}

export { isInt }
