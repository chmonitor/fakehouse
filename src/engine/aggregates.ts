/**
 * Aggregate functions with the -If, -Distinct, -OrNull, -OrDefault, -Array
 * and -ForEach combinators. Each runs over the argument tuples of the rows in
 * one group (or one window frame).
 */

import { CHError } from '../errors'
import {
  bare,
  type CHType,
  hasNullable,
  inner,
  isDate,
  isDateTime,
  isDateTime64,
  isFloat,
  isInt,
  isNothing,
  makeNullable,
  stripLC,
  stripNullable,
  T,
} from '../types'
import type { Env } from './functions'
import { sumType } from './functions'
import { compareValues, rowKey, toNumber, valueKey } from './values'

export interface AggDef {
  ret: (args: CHType[], params: unknown[]) => CHType
  run: (rows: unknown[][], params: unknown[], args: CHType[], env: Env) => unknown
  /** Keeps NULL argument rows and does not make the result Nullable. */
  nullAware?: boolean
  /** Result is never Nullable even with Nullable arguments. */
  notNullable?: boolean
}

const U64 = T('UInt64')
const F64 = T('Float64')

function quantileValue(values: number[], level: number): number {
  if (!values.length) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  // ClickHouse's `quantile` (reservoir) interpolates linearly.
  const pos = level * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return (sorted[lo] as number) + ((sorted[hi] as number) - (sorted[lo] as number)) * (pos - lo)
}

function quantileExactValue(values: number[], level: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor(level * sorted.length))
  return sorted[idx] as number
}

const quantileRet = (float32: boolean) => (args: CHType[]) => {
  const t = bare(args[0] as CHType)
  if (isDate(t) || isDateTime(t) || isDateTime64(t)) return t
  return float32 ? T('Float32') : F64
}

function quantile(float32: boolean, exact = false): AggDef {
  return {
    ret: quantileRet(float32),
    run: (rows, params, args) => {
      const level = params.length ? toNumber(params[0]) : 0.5
      const vals = rows.map((r) => toNumber(r[0]))
      const t = bare(args[0] as CHType)
      if (!vals.length) return isFloat(t) || !(isDate(t) || isDateTime(t)) ? Number.NaN : 0
      const v = exact ? quantileExactValue(vals, level) : quantileValue(vals, level)
      if (isDate(t) || isDateTime(t)) return Math.floor(v)
      return float32 ? Math.fround(v) : v
    },
  }
}

function quantiles(float32: boolean): AggDef {
  return {
    ret: (args) => ({ base: 'Array', args: [quantileRet(float32)(args)] }),
    run: (rows, params) => {
      const vals = rows.map((r) => toNumber(r[0]))
      return params.map((p) => (vals.length ? quantileValue(vals, toNumber(p)) : Number.NaN))
    },
  }
}

const minmax = (dir: 1 | -1): AggDef => ({
  ret: (args) => args[0] as CHType,
  run: (rows, _p, args) => {
    let best: unknown
    for (const r of rows) if (best === undefined || compareValues(r[0], best) * dir > 0) best = r[0]
    if (best === undefined) return defaultOf(args[0] as CHType)
    return best
  },
})

function defaultOf(t: CHType): unknown {
  const b = stripLC(t)
  if (b.base === 'Nullable') return null
  if (/String/.test(b.base)) return ''
  if (b.base === 'Array') return []
  return 0
}

export const AGGREGATES: Record<string, AggDef> = {
  count: { ret: () => U64, run: (rows) => rows.length, notNullable: true },
  sum: {
    ret: (args) => sumType(args[0] as CHType),
    run: (rows, _p, args) => {
      let s = 0
      for (const r of rows) s += toNumber(r[0])
      return isFloat(sumType(args[0] as CHType)) ? s : Math.round(s * 1e9) / 1e9
    },
  },
  sumWithOverflow: { ret: (args) => bare(args[0] as CHType), run: (rows) => rows.reduce((s, r) => s + toNumber(r[0]), 0) },
  avg: {
    ret: () => F64,
    run: (rows) => (rows.length ? rows.reduce((s, r) => s + toNumber(r[0]), 0) / rows.length : Number.NaN),
  },
  min: minmax(-1),
  max: minmax(1),
  any: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[0]?.[0] : defaultOf(args[0] as CHType)) },
  anyLast: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[rows.length - 1]?.[0] : defaultOf(args[0] as CHType)) },
  anyHeavy: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[0]?.[0] : defaultOf(args[0] as CHType)) },
  argMax: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => {
      let best: unknown[] | undefined
      for (const r of rows) if (!best || compareValues(r[1], best[1]) > 0) best = r
      return best ? best[0] : defaultOf(args[0] as CHType)
    },
  },
  argMin: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => {
      let best: unknown[] | undefined
      for (const r of rows) if (!best || compareValues(r[1], best[1]) < 0) best = r
      return best ? best[0] : defaultOf(args[0] as CHType)
    },
  },
  uniq: { ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqExact: { ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqCombined: { ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqHLL12: { ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  groupArray: {
    ret: (args) => ({ base: 'Array', args: [stripNullable(args[0] as CHType)] }),
    run: (rows, params) => {
      const all = rows.map((r) => r[0])
      return params.length ? all.slice(0, toNumber(params[0])) : all
    },
    notNullable: true,
  },
  groupUniqArray: {
    ret: (args) => ({ base: 'Array', args: [stripNullable(args[0] as CHType)] }),
    run: (rows) => {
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
  topK: {
    ret: (args) => ({ base: 'Array', args: [stripNullable(args[0] as CHType)] }),
    run: (rows, params) => {
      const counts = new Map<string, [unknown, number]>()
      for (const r of rows) {
        const k = valueKey(r[0])
        const c = counts.get(k)
        if (c) c[1]++
        else counts.set(k, [r[0], 1])
      }
      return [...counts.values()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, params.length ? toNumber(params[0]) : 10)
        .map((x) => x[0])
    },
    notNullable: true,
  },
  quantile: quantile(false),
  median: quantile(false),
  quantileExact: quantile(false, true),
  quantileTiming: quantile(true),
  quantileTDigest: quantile(true),
  medianTDigest: quantile(true),
  quantiles: quantiles(false),
  quantilesTDigest: quantiles(true),
  stddevPop: { ret: () => F64, run: (rows) => stddev(rows, false) },
  stddevSamp: { ret: () => F64, run: (rows) => stddev(rows, true) },
  varPop: { ret: () => F64, run: (rows) => stddev(rows, false) ** 2 },
  corr: { ret: () => F64, run: () => Number.NaN },
  simpleLinearRegression: {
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
  sumMap: { ret: (args) => ({ base: 'Tuple', args: [args[0] as CHType, args[1] as CHType] }), run: () => [[], []] },
  groupBitOr: { ret: (args) => bare(args[0] as CHType), run: (rows) => rows.reduce((s, r) => s | toNumber(r[0]), 0) },
}
AGGREGATES.COUNT = AGGREGATES.count as AggDef

function stddev(rows: unknown[][], sample: boolean): number {
  const n = rows.length
  if (n < (sample ? 2 : 1)) return Number.NaN
  const vals = rows.map((r) => toNumber(r[0]))
  const mean = vals.reduce((a, b) => a + b, 0) / n
  return Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - (sample ? 1 : 0)))
}

const CI_AGG = new Set(['count', 'sum', 'avg', 'min', 'max', 'any', 'median'])
const ALIASES: Record<string, string> = { countDistinct: 'uniqExact', COUNTDISTINCT: 'uniqExact', first_value: 'any', last_value: 'anyLast' }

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
  for (let guard = 0; guard < 4; guard++) {
    const alias = ALIASES[rest] ?? (rest.toLowerCase() === 'countdistinct' ? 'uniqExact' : undefined)
    const def = baseAgg(alias ?? rest)
    if (def) return { base: alias ?? rest, def, combinators: combos.reverse() }
    const m = /(If|Distinct|OrNull|OrDefault|Array|ForEach|State|Merge|SimpleState|Resample)$/.exec(rest)
    if (!m || m.index === 0) return null
    combos.push(m[1] as string)
    rest = rest.slice(0, m.index)
  }
  return null
}

export const isAggregateName = (name: string) => resolveAggregate(name) !== null

/** Return type of an aggregate call after combinators. */
export function aggregateType(r: ResolvedAgg, args: CHType[], params: unknown[]): CHType {
  let a = [...args]
  if (r.combinators.includes('If')) a = a.slice(0, -1)
  if (r.combinators.includes('Array') || r.combinators.includes('ForEach')) a = a.map((t) => inner(bare(t)))
  const anyNullable = a.some((t) => hasNullable(t))
  let ret = r.def.ret(
    a.map((t) => (r.def.nullAware ? t : stripNullable(t))),
    params
  )
  if (anyNullable && !r.def.notNullable && !r.def.nullAware && !r.combinators.includes('OrDefault')) ret = makeNullable(ret)
  if (r.combinators.includes('OrNull') && !isNothing(ret)) ret = makeNullable(ret)
  if (r.combinators.includes('ForEach')) ret = { base: 'Array', args: [ret] }
  return ret
}

export function runAggregate(r: ResolvedAgg, rows: unknown[][], params: unknown[], args: CHType[], ret: CHType, env: Env): unknown {
  let data = rows
  let types = [...args]
  if (r.combinators.includes('If')) {
    data = data
      .filter((row) => {
        const c = row[row.length - 1]
        return c !== null && c !== 0 && c !== false
      })
      .map((row) => row.slice(0, -1))
    types = types.slice(0, -1)
  }
  if (r.combinators.includes('Array')) {
    data = data.flatMap((row) => {
      const arrs = row as unknown[][]
      return (arrs[0] ?? []).map((_, i) => arrs.map((a) => a[i]))
    })
    types = types.map((t) => inner(bare(t)))
  }
  if (r.combinators.includes('ForEach')) {
    const width = Math.max(0, ...data.map((row) => ((row[0] as unknown[]) ?? []).length))
    const elemTypes = types.map((t) => inner(bare(t)))
    const inner1 = { ...r, combinators: r.combinators.filter((c) => c !== 'ForEach') }
    return Array.from({ length: width }, (_, i) =>
      runAggregate(
        inner1,
        data.map((row) => (row as unknown[][]).map((a) => a[i])).filter((x) => x[0] !== undefined),
        params,
        elemTypes,
        inner(ret),
        env
      )
    )
  }
  if (!r.def.nullAware) data = data.filter((row) => row.every((x) => x !== null))
  if (r.combinators.includes('Distinct')) {
    const seen = new Set<string>()
    data = data.filter((row) => {
      const k = rowKey(row)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  }
  if (data.length === 0 && stripLC(ret).base === 'Nullable' && r.base !== 'count') return null
  const plain = types.map((t) => stripNullable(t))
  const out = r.def.run(data, params, plain, env)
  return out
}

export function assertAggregate(name: string): ResolvedAgg {
  const r = resolveAggregate(name)
  if (!r) throw new CHError(63, `Unknown aggregate function ${name}`)
  return r
}

export { isInt }
