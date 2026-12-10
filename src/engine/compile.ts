/**
 * Compile expressions into typed evaluators.
 *
 * Every expression is typed statically (so `meta` is right even for empty
 * results) and evaluated per row context. Identifiers resolve like
 * ClickHouse: lambda parameters, then aliases defined anywhere in the SELECT
 * (except inside their own definition), then source columns.
 */

import { profileFor } from '../data/schema'
import { CHError } from '../errors'
import type { Expr, OrderItem, Query, WindowSpec } from '../sql/ast'
import {
  bare,
  type CHType,
  canBeInsideLowCardinality,
  canBeNullable,
  defaultValue,
  hasNullable,
  inner,
  isArray,
  isDate,
  isDateTime,
  isDateTime64,
  isDecimal,
  isFloat,
  isInt,
  isLowCardinality,
  isNothing,
  isStringType,
  isTuple,
  literalIntType,
  makeNullable,
  parseType,
  removeLowCardinality,
  stripLC,
  stripNullable,
  supertype,
  T,
  tupleElements,
  typeTimezone,
  typeToString,
} from '../types'
import { type ClickHouseVersion, meetsMinVersion } from '../versions'
import { aggregateType, type ResolvedAgg, resolveAggregate, runAggregate } from './aggregates'
import { type Arg, CASE_INSENSITIVE, type Env, lookupFunction } from './functions'
import { missingParam, unknownFunction, unknownIdentifier as unknownIdentifierError, unknownSetting } from './messages'
import { exprName } from './naming'
import { valueText } from './text'
import { compareValues as cmpForSort, DAY, parseDate, parseDateTime, rowKey, toNumber, truthy, valueKey } from './values'

export interface Col {
  name: string
  type: CHType
  /** Qualifiers that select this column: table name, db.table, alias. */
  quals: string[]
  /** ALIAS columns: selectable by name, left out of `SELECT *`. */
  hidden?: boolean
}

export interface Relation {
  cols: Col[]
  rows: unknown[][]
}

/**
 * Rows read through clusterAllReplicas/remote carry the environment of the
 * instance that produced them, so hostName(), uptime() and version() answer
 * per row as they do when ClickHouse pushes the query down to each replica.
 */
export const ROW_ENV: unique symbol = Symbol('fakehouse.rowEnv')
export type TaggedRow = unknown[] & { [ROW_ENV]?: Env }
const PER_INSTANCE = new Set(['version', 'hostName', 'hostname', 'fqdn', 'uptime', 'zookeeperSessionUptime'])
const rowEnv = (c: Ctx): Env | undefined => (c.row as TaggedRow | undefined)?.[ROW_ENV] ?? (c.group?.[0] as TaggedRow | undefined)?.[ROW_ENV]

export interface Ctx {
  row: unknown[]
  group?: unknown[][]
  win?: unknown[]
  lam?: Record<string, unknown>
}

export interface Compiled {
  type: CHType
  ev: (c: Ctx) => unknown
  konst?: boolean
}

/** What a query can read: tables, table functions, cluster fan-out. */
export interface Catalog {
  table(db: string, name: string, s: Session, limitHint?: number): Relation
  tableNames(db: string, s: Session): string[]
  /** Run `fn` on every instance of `cluster` and concatenate. */
  fanOut(cluster: string, s: Session, fn: (s: Session) => Relation): Relation
}

export interface Session {
  env: Env
  catalog: Catalog
  params: Record<string, string>
  version: ClickHouseVersion
  /** ClickHouse 24.3+ runs the new analyzer (different error texts and some names). */
  analyzer: boolean
  /** Original query text, for error messages. */
  sql: string
  scalarCache: Map<Query, { type: CHType; value: unknown }>
  /** Instance this session reads (cluster fan-out rebinds it). */
  instance: number
  /** `WITH expr AS name` aliases of enclosing queries (enable_global_with_statement). */
  withAliases?: Map<string, Expr>
  /** Current database for unqualified table names (default `default`). */
  database?: string
  /** The outermost SELECT records its row count before LIMIT here (JSON rows_before_limit_at_least). */
  limitProbe?: { sel: object; rows: number }
  /** Lowercased column names the statement mentions; null when it needs every column (`*`, COLUMNS()). */
  demand?: ReadonlySet<string> | null
  /** [value, type] of a setting in this session, for getSetting(); undefined when the version has no such setting. */
  setting?: (name: string) => [string, string] | undefined
}

export interface WindowSlot {
  name: string
  agg: ResolvedAgg | null
  args: Compiled[]
  argTypes: CHType[]
  params: unknown[]
  ret: CHType
  partition: Compiled[]
  order: { c: Compiled; desc: boolean; nullsFirst?: boolean }[]
  frame?: WindowSpec['frame']
}

export interface Scope {
  s: Session
  cols: Col[]
  aliases: Map<string, Expr>
  expanding: Set<string>
  grouped: boolean
  lambda?: Map<string, CHType>
  ctes: Map<string, Query>
  windows: Record<string, WindowSpec>
  slots: WindowSlot[]
  arrayJoins: Map<Expr, number>
  /** Executes a subquery (set by the executor). */
  run: (q: Query, ctes: Map<string, Query>) => Relation
}

const U8 = T('UInt8')

export function unknownIdentifier(sc: Scope, name: string): CHError {
  return unknownIdentifierError(sc.s, name)
}

function konst(type: CHType, value: unknown): Compiled {
  return { type, ev: () => value, konst: true }
}

/** Type of a literal value, like ClickHouse's literal typing. */
export function literal(e: Expr & { k: 'lit' }): Compiled {
  const v = e.v
  if (v === null) return konst(T('Nullable(Nothing)'), null)
  if (typeof v === 'string') return konst(T('String'), v)
  if (typeof v === 'boolean') return konst(T('Bool'), v)
  if (typeof v === 'bigint') return konst(literalIntType(v), v)
  if (typeof v === 'number') {
    if ((e as { float?: boolean }).float || !Number.isInteger(v)) return konst(T('Float64'), v)
    return konst(literalIntType(v), v)
  }
  return konst(T('String'), String(v))
}

/** Convert a value between types (CAST, parameters, comparisons). */
export function castValue(v: unknown, from: CHType, to: CHType, env: Env): unknown {
  if (v === null || v === undefined) {
    if (hasNullable(to) || isNothing(to)) return null
    if (!hasNullable(from)) return null
    throw new CHError(349, `Cannot convert NULL value to non-Nullable type`)
  }
  const t = bare(to)
  const f = bare(from)
  if (isStringType(t)) return typeof v === 'string' ? v : valueText(v, from, env.tz)
  if (t.base === 'Array') {
    const el = inner(t)
    const src = typeof v === 'string' ? parseLiteralText(v, to) : (v as unknown[])
    return (src as unknown[]).map((x) => castValue(x, isArray(f) ? inner(f) : T('String'), el, env))
  }
  if (t.base === 'Tuple') return v
  if (t.base === 'Bool') return typeof v === 'string' ? v === 'true' || v === '1' : truthy(v)
  if (isDate(t)) {
    if (typeof v === 'string') return parseDate(v) ?? cannotParse(v, to)
    if (isDateTime(f) || isDateTime64(f)) return Math.floor(toNumber(v) / DAY)
    return toNumber(v)
  }
  if (isDateTime(t) || isDateTime64(t)) {
    if (typeof v === 'string') return parseDateTime(v, typeTimezone(t) ?? env.tz) ?? cannotParse(v, to)
    if (isDate(f)) return toNumber(v) * DAY
    return isDateTime(t) ? Math.floor(toNumber(v)) : toNumber(v)
  }
  if (isInt(t) || isFloat(t) || isDecimal(t)) {
    if (typeof v === 'string') {
      const n = Number(v.trim())
      if (v.trim() === '' || Number.isNaN(n)) return cannotParse(v, to)
      return isInt(t) ? Math.trunc(n) : n
    }
    const n = toNumber(v)
    return isInt(t) ? Math.trunc(n) : n
  }
  if (t.base.startsWith('Enum') || t.base === 'UUID' || t.base.startsWith('IPv')) return String(v)
  return v
}

function cannotParse(v: string, t: CHType): never {
  throw new CHError(6, `Cannot parse string '${v}' as ${typeToString(bare(t))}`)
}

/** Parse a text literal such as `['a','b']` or `[1,2]` (query parameter values). */
export function parseLiteralText(text: string, type: CHType): unknown {
  const t = bare(type)
  const s = text.trim()
  if (t.base === 'Array') {
    if (!s.startsWith('[')) throw new CHError(130, `Array does not start with '[' character: value ${text} cannot be parsed as ${typeToString(type)}`)
    const items: string[] = []
    let depth = 0
    let q: string | null = null
    let cur = ''
    for (let i = 1; i < s.length - 1; i++) {
      const c = s[i] as string
      if (q) {
        cur += c
        if (c === '\\') cur += s[++i] ?? ''
        else if (c === q) q = null
        continue
      }
      if (c === "'" || c === '"') q = c
      if (c === '[' || c === '(') depth++
      if (c === ']' || c === ')') depth--
      if (c === ',' && depth === 0) {
        items.push(cur)
        cur = ''
        continue
      }
      cur += c
    }
    if (cur.trim()) items.push(cur)
    return items.map((x) => parseLiteralText(x, inner(t)))
  }
  const unq = /^'(.*)'$/s.exec(s)
  const raw = unq ? (unq[1] as string).replace(/\\(.)/g, '$1') : s
  if (isStringType(t) || t.base === 'UUID' || t.base.startsWith('Enum')) return raw
  if (hasNullable(type) && (raw === '\\N' || raw === 'NULL')) return null
  if (isDate(t)) return parseDate(raw) ?? cannotParse(raw, type)
  if (isDateTime(t) || isDateTime64(t)) return parseDateTime(raw, typeTimezone(t) ?? 'UTC') ?? cannotParse(raw, type)
  if (t.base === 'Bool') return raw === 'true' || raw === '1'
  if (isInt(t) || isFloat(t) || isDecimal(t)) {
    const n = Number(raw)
    if (raw === '' || Number.isNaN(n)) cannotParse(raw, type)
    return n
  }
  return raw
}

// ---------------------------------------------------------------------------

function lookupColumn(sc: Scope, parts: string[]): number {
  const cols = sc.cols
  const full = parts.join('.')
  // A column whose own name contains dots (`ProfileEvents.Names`).
  let i = cols.findIndex((c) => c.name === full)
  if (i >= 0) return i
  for (let n = Math.min(parts.length - 1, 3); n >= 1; n--) {
    const qual = parts.slice(0, n).join('.')
    const rest = parts.slice(n).join('.')
    i = cols.findIndex((c) => c.name === rest && c.quals.includes(qual))
    if (i >= 0) return i
  }
  return -1
}

function compileId(e: Expr & { k: 'id' }, sc: Scope): Compiled {
  const parts = e.parts
  if (parts.length === 1) {
    const name = parts[0] as string
    if (sc.lambda?.has(name)) {
      const type = sc.lambda.get(name) as CHType
      return { type, ev: (c) => c.lam?.[name] }
    }
    const alias = sc.aliases.get(name)
    if (alias && !sc.expanding.has(name)) {
      sc.expanding.add(name)
      try {
        return compile(alias, sc)
      } finally {
        sc.expanding.delete(name)
      }
    }
  }
  const idx = lookupColumn(sc, parts)
  if (idx >= 0) {
    const type = (sc.cols[idx] as Col).type
    return { type, ev: (c) => c.row[idx] }
  }
  // tuple.field access on a named tuple column
  if (parts.length > 1) {
    const base = compileId({ k: 'id', parts: parts.slice(0, -1) }, sc)
    const field = parts[parts.length - 1] as string
    const t = bare(base.type)
    if (isTuple(t)) {
      const els = tupleElements(t)
      const j = els.findIndex((x) => x.name === field)
      if (j >= 0) return { type: (els[j] as { type: CHType }).type, ev: (c) => (base.ev(c) as unknown[] | null)?.[j] ?? null }
    }
  }
  // WITH aliases of enclosing queries come after this query's own columns.
  const outer = parts.length === 1 ? sc.s.withAliases?.get(parts[0] as string) : undefined
  if (outer && !sc.expanding.has(parts[0] as string)) {
    sc.expanding.add(parts[0] as string)
    try {
      return compile(outer, sc)
    } finally {
      sc.expanding.delete(parts[0] as string)
    }
  }
  throw unknownIdentifier(sc, parts.join('.'))
}

function evalConst(c: Compiled): unknown {
  return c.ev({ row: [] })
}

const serverFunctions = new Map<string, Set<string>>()

/**
 * Whether the recorded server of this version lists the function. Names are
 * case-sensitive, except SQL-style aliases, which the server lists in upper
 * case (DATE_TRUNC) and resolves in any case.
 */
function serverHasFunction(version: string, name: string): boolean {
  let set = serverFunctions.get(version)
  if (!set) {
    const names = profileFor(version).functions
    set = new Set([...names, ...names.filter((f) => f === f.toUpperCase() || CASE_INSENSITIVE.has(f.toLowerCase())).map((f) => `~${f.toLowerCase()}`)])
    serverFunctions.set(version, set)
  }
  return set.has(name) || set.has(`~${name.toLowerCase()}`)
}

/**
 * A function given arguments it cannot use fails in JavaScript (reading a
 * missing argument, calling an array method on a number). ClickHouse rejects
 * those calls while analysing them: no arguments is error 42, the wrong kind
 * of argument is error 43.
 */
/** Per function, how often a JavaScript crash was reported as an argument error; scripts/sql-report.ts lists them as engine bugs. */
export const argCrashes = new Map<string, number>()

function guarded<R>(name: string, nargs: number, f: () => R): R {
  try {
    return f()
  } catch (e) {
    if (e instanceof CHError || !(e instanceof TypeError || e instanceof RangeError || /has no argument/.test(String(e)))) throw e
    argCrashes.set(name, (argCrashes.get(name) ?? 0) + 1)
    if (nargs === 0) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
    throw new CHError(43, `Illegal type of argument of function ${name}`)
  }
}

/** Default NULL / LowCardinality handling around a scalar function. */
function compileScalar(name: string, args: Compiled[], sc: Scope, call?: string): Compiled {
  const def = lookupFunction(name)
  // A function the version's server does not list is unknown there, whatever fakehouse implements.
  if (!def || !serverHasFunction(sc.s.env.version, name)) {
    if (!serverHasFunction(sc.s.env.version, name)) throw unknownFunction(sc.s, name, call ?? `${name}()`)
    // The real server has it: a call without arguments fails its argument check, anything else is a gap in fakehouse.
    if (args.length === 0) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
    throw new CHError(48, `fakehouse does not implement function ${name}`)
  }
  const skip = def.nulls === 'skip'
  const onlyNull = args.some((a) => bare(a.type).base === 'Nothing')
  const nullableArg = args.some((a) => hasNullable(a.type))
  const lcAll = args.some((a) => isLowCardinality(a.type)) && args.every((a) => isLowCardinality(a.type) || a.konst)
  const plain: Arg[] = args.map((a) => ({
    type: skip ? a.type : stripNullable(stripLC(a.type)),
    konst: Boolean(a.konst),
    value: a.konst ? evalConst(a) : undefined,
  }))
  if (!skip && onlyNull) return konst(T('Nullable(Nothing)'), null)
  let ret = guarded(name, args.length, () => def.ret(plain))
  if (!skip && nullableArg) ret = makeNullable(ret)
  // ClickHouse's default LowCardinality implementation: LowCardinality (or constant) arguments give a LowCardinality result.
  if (def.lc !== false && lcAll && !isLowCardinality(ret) && canBeInsideLowCardinality(ret)) ret = { base: 'LowCardinality', args: [ret] }
  const env = sc.s.env
  const perInstance = PER_INSTANCE.has(name)
  const ev = (c: Ctx) => {
    const vals = args.map((a) => a.ev(c))
    if (!skip && vals.some((v) => v === null)) return null
    return def.run(vals, plain, ret, (perInstance && rowEnv(c)) || env)
  }
  if (perInstance) return { type: ret, ev }
  if (args.every((a) => a.konst) && !/^(now|now64|rand|rowNumberInAllBlocks)$/.test(name)) {
    let value: unknown
    try {
      // Constant calls are checked here, like ClickHouse's analysis; per-row failures stay loud.
      value = guarded(name, args.length, () => ev({ row: [] }))
    } catch (err) {
      return {
        type: ret,
        ev: () => {
          throw err
        },
      }
    }
    return konst(ret, value)
  }
  return { type: ret, ev }
}

function lambdaTypes(fnName: string, lam: Expr & { k: 'lambda' }, arrays: Compiled[]): CHType[] {
  return lam.params.map((_, i) => {
    const t = arrays[i]?.type
    if (!t || !isArray(t)) throw new CHError(43, `Illegal type of argument of function ${fnName}`)
    return inner(bare(t))
  })
}

const HIGHER_ORDER = new Set([
  'arrayMap',
  'arrayFilter',
  'arrayExists',
  'arrayAll',
  'arrayCount',
  'arrayFirst',
  'arrayFirstIndex',
  'arraySort',
  'arrayReverseSort',
  'arraySum',
  'arrayMax',
  'arrayMin',
  'arrayLast',
])

function compileHigherOrder(e: Expr & { k: 'fn' }, sc: Scope): Compiled | null {
  const lam = e.args[0]
  if (!HIGHER_ORDER.has(e.name) || lam?.k !== 'lambda') return null
  const arrays = e.args.slice(1).map((a) => compile(a, sc))
  const types = lambdaTypes(e.name, lam, arrays)
  const inner2: Scope = { ...sc, lambda: new Map([...(sc.lambda ?? []), ...lam.params.map((p, i) => [p, types[i] as CHType] as const)]) }
  const body = compile(lam.body, inner2)
  const apply = (c: Ctx, arrs: unknown[][], i: number) =>
    body.ev({ ...c, lam: { ...c.lam, ...Object.fromEntries(lam.params.map((p, j) => [p, arrs[j]?.[i]])) } })
  const run = (c: Ctx): { arrs: unknown[][]; n: number } => {
    const arrs = arrays.map((a) => (a.ev(c) as unknown[]) ?? [])
    return { arrs, n: arrs[0]?.length ?? 0 }
  }
  const idx = (n: number) => Array.from({ length: n }, (_, i) => i)
  const arrT = arrays[0]?.type as CHType
  switch (e.name) {
    case 'arrayMap':
      return {
        type: { base: 'Array', args: [body.type] },
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n).map((i) => apply(c, arrs, i))
        },
      }
    case 'arrayFilter':
      return {
        type: bare(arrT),
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n)
            .filter((i) => truthy(apply(c, arrs, i)))
            .map((i) => arrs[0]?.[i])
        },
      }
    case 'arrayExists':
      return {
        type: U8,
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n).some((i) => truthy(apply(c, arrs, i))) ? 1 : 0
        },
      }
    case 'arrayAll':
      return {
        type: U8,
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n).every((i) => truthy(apply(c, arrs, i))) ? 1 : 0
        },
      }
    case 'arrayCount':
      return {
        type: T('UInt32'),
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n).filter((i) => truthy(apply(c, arrs, i))).length
        },
      }
    case 'arrayFirst':
      return {
        type: types[0] as CHType,
        ev: (c) => {
          const { arrs, n } = run(c)
          const i = idx(n).find((j) => truthy(apply(c, arrs, j)))
          return i === undefined ? '' : arrs[0]?.[i]
        },
      }
    case 'arrayFirstIndex':
      return {
        type: T('UInt32'),
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n).findIndex((j) => truthy(apply(c, arrs, j))) + 1
        },
      }
    case 'arraySort':
    case 'arrayReverseSort':
      return {
        type: bare(arrT),
        ev: (c) => {
          const { arrs, n } = run(c)
          const keys = idx(n).map((i) => apply(c, arrs, i))
          const order = idx(n).sort((a, b) => cmpForSort(keys[a], keys[b]) * (e.name === 'arrayReverseSort' ? -1 : 1))
          return order.map((i) => arrs[0]?.[i])
        },
      }
    case 'arraySum':
      return {
        type: isFloat(body.type) ? T('Float64') : T('UInt64'),
        ev: (c) => {
          const { arrs, n } = run(c)
          return idx(n).reduce((s, i) => s + toNumber(apply(c, arrs, i)), 0)
        },
      }
    case 'arrayMax':
    case 'arrayMin':
      return {
        type: body.type,
        ev: (c) => {
          const { arrs, n } = run(c)
          const vals = idx(n).map((i) => apply(c, arrs, i))
          return vals.reduce((m: unknown, x) => (m === undefined || cmpForSort(x, m) * (e.name === 'arrayMax' ? 1 : -1) > 0 ? x : m), undefined) ?? 0
        },
      }
    default:
      return null
  }
}

function compileIn(e: Expr & { k: 'fn' }, sc: Scope, negate: boolean): Compiled {
  const left = compile(e.args[0] as Expr, sc)
  const rhs = e.args[1] as Expr
  let keys: Set<string> | null = null
  let dynamic: Compiled | null = null
  const toKey = (v: unknown) => (Array.isArray(v) ? rowKey(v.map(normalizeForKey)) : valueKey(normalizeForKey(v)))
  const fromRelation = (rel: Relation) => new Set(rel.rows.map((r) => (r.length === 1 ? toKey(r[0]) : toKey(r))))
  if (rhs.k === 'subq') keys = fromRelation(sc.run(rhs.q, sc.ctes))
  else if (rhs.k === 'id' && rhs.parts.length === 1 && sc.ctes.has(rhs.parts[0] as string))
    keys = fromRelation(sc.run(sc.ctes.get(rhs.parts[0] as string) as Query, sc.ctes))
  else if (rhs.k === 'tuple') {
    const items = rhs.items.map((x) => compile(x, sc))
    if (items.every((x) => x.konst)) keys = new Set(items.map((x) => toKey(evalConst(x))))
    else dynamic = { type: T('Tuple(String)'), ev: (c) => items.map((x) => x.ev(c)) }
  } else {
    const r = compile(rhs, sc)
    if (r.konst) {
      const v = evalConst(r)
      const t = bare(r.type)
      keys = new Set((isArray(t) || isTuple(t) ? (v as unknown[]) : [v]).map(toKey))
    } else dynamic = r
  }
  const leftTime = isDate(left.type) || isDateTime(left.type)
  const norm = (v: unknown) => (leftTime && typeof v === 'string' ? toNumber(v) : v)
  return {
    type: U8,
    ev: (c) => {
      const v = left.ev(c)
      if (v === null) return negate ? 1 : 0
      const set = keys ?? new Set(((dynamic as Compiled).ev(c) as unknown[]).map(toKey))
      const hit = set.has(toKey(norm(v)))
      return hit !== negate ? 1 : 0
    },
  }
}

function normalizeForKey(v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'bigint') return Number(v)
  return v
}

function compileLogical(e: Expr & { k: 'fn' }, sc: Scope, op: 'and' | 'or'): Compiled {
  const args = e.args.map((a) => compile(a, sc))
  const nullable = args.some((a) => hasNullable(a.type))
  return {
    type: nullable ? makeNullable(U8) : U8,
    ev: (c) => {
      let sawNull = false
      for (const a of args) {
        const v = a.ev(c)
        if (v === null) {
          sawNull = true
          continue
        }
        const t = truthy(v)
        if (op === 'and' && !t) return 0
        if (op === 'or' && t) return 1
      }
      if (sawNull) return null
      return op === 'and' ? 1 : 0
    },
  }
}

function compileIf(conds: Compiled[], branches: Compiled[], sc: Scope): Compiled {
  const st = supertype(branches.map((b) => b.type))
  if (!st) {
    throw new CHError(
      386,
      `There is no supertype for types ${branches.map((b) => typeToString(b.type)).join(', ')} because some of them are String/FixedString/Enum and some of them are not`
    )
  }
  let type = st
  if (isNothing(bare(type)) && branches.length) type = makeNullable(T('Nothing'))
  const env = sc.s.env
  const conv = branches.map((b) => (v: unknown) => (v === null ? null : sameKind(b.type, type) ? v : castValue(v, b.type, type, env)))
  return {
    type,
    ev: (c) => {
      for (let i = 0; i < conds.length; i++)
        if (truthy((conds[i] as Compiled).ev(c))) return (conv[i] as (v: unknown) => unknown)((branches[i] as Compiled).ev(c))
      return (conv[conds.length] as (v: unknown) => unknown)((branches[conds.length] as Compiled).ev(c))
    },
  }
}

function sameKind(a: CHType, b: CHType): boolean {
  const x = bare(a)
  const y = bare(b)
  if (isStringType(y)) return isStringType(x)
  if (isInt(y) || isFloat(y)) return isInt(x) || isFloat(x)
  if (isDate(y)) return isDate(x)
  if (isDateTime(y) || isDateTime64(y)) return isDateTime(x) || isDateTime64(x)
  return true
}

function compileWindow(e: Expr & { k: 'fn' }, sc: Scope): Compiled {
  let spec = e.over as WindowSpec
  if (spec.ref) {
    const base = sc.windows[spec.ref]
    if (!base) throw new CHError(36, `Window '${spec.ref}' is not defined`)
    spec = {
      ...base,
      partitionBy: spec.partitionBy.length ? spec.partitionBy : base.partitionBy,
      orderBy: spec.orderBy.length ? spec.orderBy : base.orderBy,
      frame: spec.frame ?? base.frame,
    }
  }
  const args = e.args.map((a) => compile(a, sc))
  const params = (e.params ?? []).map((p) => evalConst(compile(p, sc)))
  const name = e.name
  const agg = resolveAggregate(name)
  let ret: CHType
  const lower = name.toLowerCase()
  if (['row_number', 'rank', 'dense_rank', 'ntile'].includes(lower)) ret = T('UInt64')
  else if (['percent_rank', 'cume_dist'].includes(lower)) ret = T('Float64')
  else if (['laginframe', 'leadinframe', 'first_value', 'last_value', 'nth_value', 'any', 'anylast'].includes(lower) && !agg?.combinators.length)
    ret = removeLowCardinality((args[0] as Compiled).type)
  else if (agg)
    ret = aggregateType(
      agg,
      args.map((a) => removeLowCardinality(a.type)),
      params
    )
  else throw new CHError(63, `Unknown aggregate function ${name}`)
  const slot: WindowSlot = {
    name,
    agg,
    args,
    argTypes: args.map((a) => removeLowCardinality(a.type)),
    params,
    ret,
    partition: spec.partitionBy.map((p) => compile(p, sc)),
    order: spec.orderBy.map((o: OrderItem) => ({ c: compile(o.e, sc), desc: o.desc, nullsFirst: o.nullsFirst })),
    frame: spec.frame,
  }
  const id = sc.slots.length
  sc.slots.push(slot)
  return { type: ret, ev: (c) => c.win?.[id] }
}

function compileAggregate(e: Expr & { k: 'fn' }, sc: Scope, agg: ResolvedAgg): Compiled {
  if (!sc.grouped) {
    throw new CHError(184, `Aggregate function ${exprName(e)} is found in WHERE or in another place where aggregates are not allowed`)
  }
  const rowScope: Scope = { ...sc, grouped: false }
  const args = e.args.map((a) => compile(a, rowScope))
  const params = (e.params ?? []).map((p) => evalConst(compile(p, sc)))
  let r = agg
  if (e.distinct) r = { ...r, combinators: [...r.combinators, 'Distinct'] }
  const types = args.map((a) => removeLowCardinality(a.type))
  const ret = aggregateType(r, types, params)
  const env = sc.s.env
  return {
    type: ret,
    ev: (c) => {
      const rows = (c.group ?? [c.row]).map((row) => args.map((a) => a.ev({ row, lam: c.lam })))
      return runAggregate(r, rows, params, types, ret, env)
    },
  }
}

export function compile(e: Expr, sc: Scope): Compiled {
  // Inside `expr AS name`, `name` means the column, not the alias itself.
  if (e.alias && sc.aliases.has(e.alias) && !sc.expanding.has(e.alias)) {
    sc.expanding.add(e.alias)
    try {
      return compileNode(e, sc)
    } finally {
      sc.expanding.delete(e.alias)
    }
  }
  return compileNode(e, sc)
}

function compileNode(e: Expr, sc: Scope): Compiled {
  switch (e.k) {
    case 'lit':
      return literal(e)
    case 'param': {
      const type = parseType(e.type)
      const raw = sc.s.params[e.name]
      if (raw === undefined) {
        throw missingParam(sc.s, e.name)
      }
      return konst(type, parseLiteralText(raw, type))
    }
    case 'id':
      return compileId(e, sc)
    case 'star':
    case 'columns':
      throw new CHError(47, 'Asterisk is not allowed here')
    case 'array': {
      const items = e.items.map((x) => compile(x, sc))
      const el = items.length ? supertype(items.map((x) => x.type)) : T('Nothing')
      if (!el) throw new CHError(386, 'There is no supertype for array elements')
      const type: CHType = { base: 'Array', args: [el] }
      const env = sc.s.env
      const ev = (c: Ctx) =>
        items.map((x) => {
          const v = x.ev(c)
          return v === null || sameKind(x.type, el) ? v : castValue(v, x.type, el, env)
        })
      return items.every((x) => x.konst) ? konst(type, ev({ row: [] })) : { type, ev }
    }
    case 'tuple': {
      const items = e.items.map((x) => compile(x, sc))
      const type: CHType = { base: 'Tuple', args: items.map((x) => x.type) }
      const ev = (c: Ctx) => items.map((x) => x.ev(c))
      return items.every((x) => x.konst) ? konst(type, ev({ row: [] })) : { type, ev }
    }
    case 'subq': {
      let hit = sc.s.scalarCache.get(e.q)
      if (!hit) {
        const rel = sc.run(e.q, sc.ctes)
        const cols = rel.cols
        if (cols.length === 0) throw new CHError(125, 'Scalar subquery returned empty result of type ...')
        const t: CHType = cols.length === 1 ? (cols[0] as Col).type : { base: 'Tuple', args: cols.map((c) => c.type) }
        const type = canBeNullable(stripLC(t)) || isLowCardinality(t) ? makeNullable(t) : t
        const row = rel.rows[0]
        let value = row === undefined ? null : cols.length === 1 ? row[0] : row
        if (row === undefined && type === t) {
          // An empty result of a type that cannot be Nullable (Tuple, Array): an error before 26.x, the default after.
          if (!meetsMinVersion(sc.s.version, 26))
            throw new CHError(125, `Scalar subquery returned empty result of type ${typeToString(t)} which cannot be Nullable`)
          value = defaultValue(t)
        }
        hit = { type, value }
        sc.s.scalarCache.set(e.q, hit)
      }
      return konst(hit.type, hit.value)
    }
    case 'cast': {
      const x = compile(e.e, sc)
      const to = parseType(e.type)
      const env = sc.s.env
      const ev = (c: Ctx) => castValue(x.ev(c), x.type, to, env)
      return x.konst ? konst(to, ev({ row: [] })) : { type: to, ev }
    }
    case 'case': {
      const whens = e.base ? e.whens.map(([w]) => compile({ k: 'fn', name: 'equals', args: [e.base as Expr, w] }, sc)) : e.whens.map(([w]) => compile(w, sc))
      const thens = e.whens.map(([, t]) => compile(t, sc))
      const els = e.else ? compile(e.else, sc) : konst(T('Nullable(Nothing)'), null)
      return compileIf(whens, [...thens, els], sc)
    }
    case 'lambda':
      throw new CHError(1, 'Lambda function is allowed only as an argument of higher-order functions')
    case 'fn':
      return compileFn(e, sc)
  }
}

/** getSetting('name'): the value with the type ClickHouse gives its Field (smallest integer, Float64 for seconds). */
function compileGetSetting(e: Expr & { k: 'fn' }, sc: Scope): Compiled {
  const arg = e.args[0]
  if (e.args.length !== 1 || arg?.k !== 'lit' || typeof arg.v !== 'string')
    throw new CHError(43, 'The argument of function getSetting should be a constant string with the name of a setting')
  const s = sc.s.setting?.(arg.v)
  if (!s) throw unknownSetting(sc.s, arg.v)
  const [raw, type] = s
  const value = raw.replace(/^'(.*)'$/, '$1')
  if (type === 'Bool') return konst(T('Bool'), value === '1' || value === 'true')
  if (type === 'Seconds' || type.startsWith('Float')) return konst(T('Float64'), Number(value))
  const n = /^(?:auto\()?(\d+)\)?$/.exec(value)
  if (n && /Int|Milliseconds|MaxThreads/.test(type)) return konst(literalIntType(Number(n[1])), Number(n[1]))
  return konst(T('String'), value)
}

function compileFn(e: Expr & { k: 'fn' }, sc: Scope): Compiled {
  if (e.over) return compileWindow(e, sc)
  const name = e.name
  const lower = name.toLowerCase()
  if (lower === 'arrayjoin') {
    const idx = sc.arrayJoins.get(e)
    if (idx === undefined) throw new CHError(48, 'arrayJoin is only supported in SELECT, WHERE and GROUP BY of a query')
    const type = (sc.cols[idx] as Col).type
    return { type, ev: (c) => c.row[idx] }
  }
  if (lower === 'if' && e.args.length === 3) {
    return compileIf([compile(e.args[0] as Expr, sc)], [compile(e.args[1] as Expr, sc), compile(e.args[2] as Expr, sc)], sc)
  }
  if (lower === 'multiif') {
    const a = e.args.map((x) => compile(x, sc))
    const conds = a.filter((_, i) => i % 2 === 0 && i < a.length - 1)
    const branches = a.filter((_, i) => i % 2 === 1 || i === a.length - 1)
    return compileIf(conds, branches, sc)
  }
  if (name === 'getSetting') return compileGetSetting(e, sc)
  if (name === 'and' || name === 'or') return compileLogical(e, sc, name)
  if (name === 'in' || name === 'globalIn') return compileIn(e, sc, false)
  if (name === 'notIn' || name === 'globalNotIn') return compileIn(e, sc, true)
  if (name === 'exists' && e.args[0]?.k === 'subq') {
    const rel = sc.run(e.args[0].q, sc.ctes)
    return konst(U8, rel.rows.length ? 1 : 0)
  }
  const ho = compileHigherOrder(e, sc)
  if (ho) return ho
  if (!lookupFunction(name)) {
    const agg = resolveAggregate(name)
    if (agg) return compileAggregate(e, sc, agg)
  }
  return compileScalar(
    name,
    e.args.map((a) => compile(a, sc)),
    sc,
    exprName(e)
  )
}

/** Does this expression (through aliases) contain a non-window aggregate? */
export function hasAggregate(e: Expr, sc: Pick<Scope, 'aliases'>, seen = new Set<string>()): boolean {
  switch (e.k) {
    case 'id': {
      const name = e.parts.length === 1 ? (e.parts[0] as string) : null
      if (name && sc.aliases.has(name) && !seen.has(name)) {
        seen.add(name)
        const r = hasAggregate(sc.aliases.get(name) as Expr, sc, seen)
        seen.delete(name)
        return r
      }
      return false
    }
    case 'fn': {
      if (
        !e.over &&
        !lookupFunction(e.name) &&
        !/^(if|multiIf|and|or|in|notIn|globalIn|globalNotIn|arrayJoin|exists)$/i.test(e.name) &&
        resolveAggregate(e.name)
      )
        return true
      return e.args.some((a) => hasAggregate(a, sc, seen))
    }
    case 'array':
    case 'tuple':
      return e.items.some((a) => hasAggregate(a, sc, seen))
    case 'cast':
      return hasAggregate(e.e, sc, seen)
    case 'case':
      return Boolean(
        (e.base && hasAggregate(e.base, sc, seen)) ||
          e.whens.some(([a, b]) => hasAggregate(a, sc, seen) || hasAggregate(b, sc, seen)) ||
          (e.else && hasAggregate(e.else, sc, seen))
      )
    case 'lambda':
      return hasAggregate(e.body, sc, seen)
    default:
      return false
  }
}

export { evalConst, konst }
