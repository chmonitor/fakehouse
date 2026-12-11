/**
 * Aggregate functions with the -If, -Distinct, -OrNull, -OrDefault, -Array
 * and -ForEach combinators. Each runs over the argument tuples of the rows in
 * one group (or one window frame).
 */

import { CHError } from '../errors'
import {
  bare,
  type CHType,
  defaultValue,
  hasNullable,
  inner,
  isArray,
  isDate,
  isDateTime,
  isDateTime64,
  isFloat,
  isInt,
  isNothing,
  isTuple,
  makeNullable,
  parseType,
  stripLC,
  stripNullable,
  T,
  tupleElements,
  typeToString,
} from '../types'
import type { Env } from './functions'
import { sumType } from './functions'
import { compareValues, rowKey, toNumber, truthy, valueKey } from './values'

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
  sumMap: mapAgg('sum'),
  minMap: mapAgg('min'),
  maxMap: mapAgg('max'),
  avgWeighted: {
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
  first_value_respect_nulls: { ret: (args) => args[0] as CHType, run: (rows) => rows[0]?.[0] ?? null, nullAware: true },
  last_value_respect_nulls: { ret: (args) => args[0] as CHType, run: (rows) => rows[rows.length - 1]?.[0] ?? null, nullAware: true },
  deltaSum: {
    ret: (args) => bare(args[0] as CHType),
    run: (rows) => rows.reduce((s, r, i) => s + Math.max(0, i ? toNumber(r[0]) - toNumber((rows[i - 1] as unknown[])[0]) : 0), 0),
  },
  groupArrayMovingSum: {
    ret: (args, params) => {
      const w = params[0]
      if (params.length && !(Number.isInteger(w) && (w as number) > 0))
        throw new CHError(36, 'Parameter for aggregate function groupArrayMovingSum should be a positive integer')
      return { base: 'Array', args: [sumType(args[0] as CHType)] }
    },
    run: (rows, params) => {
      const w = params.length ? toNumber(params[0]) : rows.length
      const v = rows.map((r) => toNumber(r[0]))
      let s = 0
      return v.map((x, i) => {
        s += x - (i >= w ? (v[i - w] as number) : 0)
        return s
      })
    },
  },
  groupBitOr: { ret: (args) => bare(args[0] as CHType), run: (rows) => rows.reduce((s, r) => s | toNumber(r[0]), 0) },
}
AGGREGATES.COUNT = AGGREGATES.count as AggDef

/** sumMap, minMap, maxMap over (keys, values...) arrays or one tuple of them: per key, sorted by key. */
function mapAgg(op: 'sum' | 'min' | 'max'): AggDef {
  const parts = (args: CHType[]) => (args.length === 1 && isTuple(args[0] as CHType) ? tupleElements(bare(args[0] as CHType)).map((e) => e.type) : args)
  return {
    nullAware: true,
    ret: (args) => {
      const ts = parts(args)
      if (ts.length < 2 || !ts.every(isArray) || ts.some((t) => isNothing(inner(bare(t)))))
        throw new CHError(43, `Aggregate function ${op}Map requires an array of keys and arrays of values`)
      return {
        base: 'Tuple',
        args: ts.map((t, i) => {
          const el = stripNullable(inner(bare(t)))
          return { base: 'Array', args: [i && op === 'sum' ? sumType(el) : el] }
        }),
      }
    },
    run: (rows, _p, args) => {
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
            // sumMap skips NULL values; minMap and maxMap read them as the default.
            if (col[i] === null && op === 'sum') return
            const x = col[i] ?? zero[j]
            const cur = e[1][j]
            if (cur === undefined) e[1][j] = x
            else if (op === 'sum') e[1][j] = toNumber(cur) + toNumber(x)
            else if (compareValues(x, cur) * (op === 'min' ? -1 : 1) > 0) e[1][j] = x
          })
        })
      }
      // sumMap drops keys whose sums are all zero, unless the values are Nullable.
      const keep = parts(args).map((t) => op !== 'sum' || hasNullable(inner(bare(t))))
      const entries = [...acc.values()]
        .filter((e) => e[1].some((x, j) => x !== undefined && (keep[j + 1] || toNumber(x) !== 0)))
        .sort((a, b) => compareValues(a[0], b[0]))
      return [entries.map((e) => e[0]), ...zero.map((z, j) => entries.map((e) => e[1][j] ?? z))]
    },
  }
}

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
  for (let guard = 0; guard < 6; guard++) {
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

/** An aggregate function state (-State): the argument rows it has seen, so -Merge and finalizeAggregation can finish it later. */
export class AggState {
  constructor(readonly rows: unknown[][]) {}
}

/** The rows of a state; anything else (a state cast from bytes) is unreadable to fakehouse. */
export function stateRows(v: unknown): unknown[][] {
  if (!(v instanceof AggState)) throw new CHError(33, 'Cannot read all data of the aggregate function state')
  return v.rows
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
export function aggregateType(r: ResolvedAgg, args: CHType[], params: unknown[], n = r.combinators.length): CHType {
  const outer = r.combinators[n - 1]
  const next = (a: CHType[], p = params) => aggregateType(r, a, p, n - 1)
  switch (outer) {
    case undefined: {
      // An argument that is only NULL makes every aggregate but count and uniq NULL.
      if (!/^(count|uniq)/.test(r.base) && args.some((t) => hasNullable(t) && isNothing(t))) return T('Nullable(Nothing)')
      const ret = r.def.ret(
        args.map((t) => (r.def.nullAware ? t : stripNullable(t))),
        params
      )
      if (args.some((t) => hasNullable(t)) && !r.def.notNullable && !r.def.nullAware && !r.combinators.includes('OrDefault')) return makeNullable(ret)
      return ret
    }
    case 'If':
      if (!args.length) throw new CHError(42, `Aggregate function ${r.base}If requires at least one argument`)
      return next(args.slice(0, -1))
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
      return aggregateType(st.r, st.args, st.params)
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
      // One result per key range [start + i * step, start + (i + 1) * step).
      const [start, end, step] = params.slice(-3).map(toNumber) as [number, number, number]
      const key = rows.map((row) => toNumber(row[row.length - 1]))
      return Array.from({ length: Math.max(0, Math.ceil((end - start) / step)) }, (_, i) =>
        next(
          rows.filter((_, j) => (key[j] as number) >= start + i * step && (key[j] as number) < start + (i + 1) * step).map((row) => row.slice(0, -1)),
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
    case 'State':
      return new AggState(r.combinators[n - 2] === 'Merge' ? rows.flatMap((row) => stateRows(row[0])) : rows)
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
