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
  decimalScale,
  defaultValue,
  dt64Precision,
  enumValues,
  fitsLiteralInt,
  fixedSizeType,
  hasInt128,
  hasNullable,
  hasWideInt,
  INT_BITS,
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
  isNumber,
  isStringType,
  isTimeLike,
  isTuple,
  isUnsigned,
  literalIntType,
  makeNullable,
  narrowWide,
  parseType,
  removeLowCardinality,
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
import { type ClickHouseVersion, meetsMinVersion } from '../versions'
import {
  AGGREGATES,
  AggState,
  aggregateType,
  bitmapBuildState,
  checkStateBytes,
  finalizeTopKState,
  mergeStates,
  multiplyState,
  type ResolvedAgg,
  resolveAggregate,
  runAggregate,
  stateOf,
  stateRows,
  topKStateFromBytes,
} from './aggregates'
import { ip6Bytes, ip6Text } from './fns/convert'
import { narrow } from './fns/util'
import { type Arg, CASE_INSENSITIVE, defaultFor, type Env, lookupFunction, rejectsZeroArgs } from './functions'
import { missingParam, unknownFunction, unknownIdentifier as unknownIdentifierError, unknownSetting } from './messages'
import { exprName, noteFoldedIf } from './naming'
import { valueText } from './text'
import {
  checkDecimalOperand,
  compareValues as cmpForSort,
  constantStringToNumber,
  DAY,
  DateTime64Value,
  DecimalValue,
  DynamicValue,
  dt64Convert,
  isDynamicValue,
  parseDate,
  parseDateTime,
  parseDateTime64Text,
  parseDecimalScaled,
  rescaleBig,
  rowKey,
  scaleRound,
  toNumber,
  truthy,
  valueKey,
} from './values'

export interface Col {
  name: string
  type: CHType
  /** Qualifiers that select this column: table name, db.table, alias. */
  quals: string[]
  /** ALIAS columns: selectable by name, left out of `SELECT *`. */
  hidden?: boolean
  /** A constant column keeps its value: reading it gives a constant expression. */
  konst?: { value: unknown }
  /** Was a constant before a join dropped the value: the old planner still names it like one. */
  constExpr?: boolean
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
  /** GROUP BY keys a ROLLUP/CUBE subtotal row leaves out (they read as default values). */
  masked?: Set<number>
}

export interface Compiled {
  type: CHType
  ev: (c: Ctx) => unknown
  /** Evaluates a whole block at once (blockSerializedSize sees every row); falls back to ev elsewhere. */
  evBlock?: (cs: Ctx[]) => unknown[]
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
  // A literal wider than 64 bits is read as a double, like the server's strtod fallback.
  if (typeof v === 'bigint') return fitsLiteralInt(v) ? konst(literalIntType(v), v) : konst(T('Float64'), Number(v))
  if (typeof v === 'number') {
    if ((e as { float?: boolean }).float || !Number.isInteger(v)) return konst(T('Float64'), v)
    return fitsLiteralInt(v) ? konst(literalIntType(v), v) : konst(T('Float64'), v)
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
  let f = bare(from)
  // A Dynamic source hands its runtime type to the conversion.
  if (isDynamicValue(v)) {
    from = v.type
    f = bare(from)
    v = v.value
  }
  // A Nullable target turns a failed parse into NULL instead of an error.
  const cannot = (x: unknown): unknown => (hasNullable(to) ? null : cannotParse(String(x), to))
  if (isStringType(t)) {
    // Bool has no FixedString conversion before 25 (String takes 'true'/'false').
    if (typeof v === 'boolean' && t.base === 'FixedString' && Number.parseInt(env.version, 10) < 25)
      throw new CHError(49, `Conversion from Bool to ${typeToString(t)} is not supported`)
    if (typeof v === 'string') {
      // Merging branches (if/case) reinterprets a FixedString as String, keeping its zero padding; an explicit CAST trims.
      if (t.base === 'String' && f.base === 'FixedString') {
        const width = Number((f.args[0] as { lit: string } | undefined)?.lit ?? 0)
        return v.padEnd(width, '\0')
      }
      return v
    }
    const s = valueText(v, from, env.tz)
    // A FixedString target is zero-padded to its width.
    return t.base === 'FixedString' ? s.padEnd(Number((t.args[0] as { lit: string }).lit), '\0') : s
  }
  if (t.base === 'Array') {
    const el = inner(t)
    const src = typeof v === 'string' ? parseLiteralText(v, to) : v instanceof Map ? [...v] : (v as unknown[])
    return (src as unknown[]).map((x) => castValue(x, isArray(f) ? inner(f) : T('String'), el, env))
  }
  // Nested is an array of named tuples in expression context.
  if (t.base === 'Nested') return castValue(v, from, { base: 'Array', args: [{ base: 'Tuple', args: t.args }] }, env)
  if (t.base === 'Tuple') {
    // A tuple target casts element-wise; text is parsed as the tuple literal it prints as.
    const tv = typeof v === 'string' ? parseLiteralText(v, to) : v
    // A non-array source keeps the server's pass-through.
    if (!Array.isArray(tv)) return v
    const src = isTuple(f) ? tupleElements(f) : null
    const el = isArray(f) ? inner(f) : T('String')
    return tupleElements(t).map((x, i) => castValue(tv[i], src ? (src[i]?.type ?? el) : el, x.type, env))
  }
  if (t.base === 'Map' && !(v instanceof Map)) {
    if (isArray(f)) return new Map(v as [unknown, unknown][])
    if (isTuple(f)) {
      const [ks, vs] = v as unknown[][]
      if (!tupleElements(f).every((e) => isArray(e.type)) || !ks || !vs || tupleElements(f).length !== 2)
        throw new CHError(53, 'CAST AS Map can only be performed from tuple of arrays or array of tuples')
      return new Map(ks.map((k, i) => [k, vs[i]]))
    }
  }
  if (t.base === 'Bool') return typeof v === 'string' ? v === 'true' || v === '1' : truthy(v)
  if (isDate(t)) {
    // A bare number is not a date text: CAST rejects it rather than reading it as a day count.
    if (typeof v === 'string') return /^\d+$/.test(v.trim()) ? cannot(v) : (parseDate(v) ?? cannot(v))
    if (isDateTime(f) || isDateTime64(f)) return Math.floor(toNumber(v) / DAY)
    // A plain number is already a day count in a CAST.
    return toNumber(v)
  }
  if (isDateTime(t) || isDateTime64(t)) {
    if (typeof v === 'string') {
      const text = v.trim()
      const major = Number.parseInt(env.version, 10)
      // Date-like text and (from 24) a bare timestamp keep their sub-second digits exactly.
      if (bare(to).base === 'DateTime64' && (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(text) || (/^\d+$/.test(text) && major >= 24))) {
        const p = dt64Precision(to)
        const r = parseDateTime64Text(v, typeTimezone(to) ?? env.tz, major, env.now, p)
        if ('ticks' in r) return new DateTime64Value(r.ticks, p)
        if (hasNullable(to)) return null
        if (r.code === 41) throw new CHError(41, `Cannot parse string '${v}' as DateTime64`)
        return cannot(v)
      }
      // A bare integer is not a DateTime text: 26 reads a four-digit one as a year, earlier versions reject it.
      if (bare(to).base !== 'DateTime64' && /^\d+$/.test(text)) {
        if (major >= 26 && text.length === 4) return parseDateTime(`${text}-01-01 00:00:00`, typeTimezone(t) ?? env.tz) ?? cannot(v)
        return cannot(v)
      }
      return parseDateTime(v, typeTimezone(t) ?? env.tz) ?? cannot(v)
    }
    if (isDate(f)) return toNumber(v) * DAY
    if (isDateTime(t)) return Math.floor(toNumber(v))
    // A DateTime64 target keeps the exact ticks of a DateTime64 source and scales the rest.
    const p = dt64Precision(to)
    if (isDateTime64(f)) return new DateTime64Value(dt64Convert(v, p, Number.parseInt(env.version, 10)), p)
    return new DateTime64Value(scaleRound(toNumber(v), p), p)
  }
  if (isDecimal(t)) {
    // An interval has no decimal conversion at all.
    if (bare(from).base.startsWith('Interval')) throw new CHError(70, `Value ${String(v)} cannot be converted to ${typeToString(t)}`)
    // A decimal target truncates the extra digits (text and Decimal alike), but keeps every digit it holds.
    const scale = decimalScale(t)
    const limit = 10n ** BigInt(Number((bare(to).args[0] as { lit: string }).lit))
    const fits = (n: bigint) => {
      if (n >= limit || n <= -limit) throw new CHError(69, 'Decimal value is out of range')
      return new DecimalValue(n, scale)
    }
    if (typeof v === 'string') {
      const n = parseDecimalScaled(v, scale)
      return n === null ? cannot(v) : fits(n)
    }
    if (v instanceof DecimalValue) return fits(rescaleBig(v.unscaled, v.scale, scale))
    const n = toNumber(v)
    if (!Number.isFinite(n)) throw new CHError(407, 'Decimal value is out of range')
    // The integer part must fit the digits the precision leaves: a larger value is an error, not a wrap.
    if (Math.abs(n) >= 10 ** (Number((bare(to).args[0] as { lit: string }).lit) - scale)) throw new CHError(69, 'Decimal value is out of range')
    // scaleRound expands the double exactly, so 0.1 keeps the digits of the double rather than of its product with 10^scale.
    return fits(scaleRound(n, scale))
  }
  if (isInt(t) && f.base === 'UUID') {
    // Only UInt128 converts from UUID, from 24.8 on.
    if (Number.parseInt(env.version, 10) < 24 || t.base !== 'UInt128') throw new CHError(48, 'Conversion from UUID is not supported')
    return narrow(BigInt.asUintN(128, BigInt(`0x${String(v).replace(/-/g, '')}`)))
  }
  if (isInt(t) || isFloat(t)) {
    if (typeof v === 'string') {
      const s = v.trim()
      const n = Number(s)
      // A float target also accepts the special spellings NaN and inf.
      if (isFloat(t) && /^[+-]?(nan|inf(inity)?)$/i.test(s))
        return /nan/i.test(s) ? Number.NaN : s.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY
      if (s === '' || Number.isNaN(n)) {
        // The number readers report a broken leading sign as CANNOT_PARSE_NUMBER, other junk as text.
        if (/^[+-]/.test(s) && !/^[+-]?[0-9]/.test(s)) throw new CHError(72, `Cannot parse number '${v}'`)
        return cannot(v)
      }
      if (isInt(t)) {
        const bits = INT_BITS[t.base] ?? 64
        // A 128/256-bit target reads an integer text exactly instead of through a double; an
        // out-of-range value wraps to the target width like the server's cast.
        if (bits > 64 && /^[+-]?\d+$/.test(s)) {
          const b = BigInt(s)
          return narrow(isUnsigned(t) ? BigInt.asUintN(bits, b) : BigInt.asIntN(bits, b))
        }
        const b = BigInt(Math.trunc(n))
        if (b < (isUnsigned(t) ? 0n : -(2n ** BigInt(bits - 1))) || b > (isUnsigned(t) ? 2n ** BigInt(bits) - 1n : 2n ** BigInt(bits - 1) - 1n))
          return cannot(v)
        return Math.trunc(n)
      }
      return n
    }
    if (isInt(t)) {
      const bits = INT_BITS[t.base] ?? 64
      // A wide integer stays exact; every integer target wraps to its width like the server's cast.
      const n = toNumber(v)
      const b = typeof v === 'bigint' ? v : Number.isFinite(n) ? BigInt(Math.trunc(n)) : null
      if (b !== null) return narrow(isUnsigned(t) ? BigInt.asUintN(bits, b) : BigInt.asIntN(bits, b))
      return Math.trunc(n)
    }
    return toNumber(v)
  }
  if (t.base === 'IPv4' || t.base === 'IPv6') {
    const major = Number.parseInt(env.version, 10)
    // A Nullable target takes the default before 24, NULL until 26, and fails from 26 on.
    const badIp = (code: number) => {
      if (!hasNullable(to) || major >= 26) throw new CHError(code, `Value ${String(v)} cannot be accurately converted into type ${typeToString(t)}`)
      return major < 24 ? defaultValue(t) : null
    }
    if (t.base === 'IPv4') {
      if (typeof v === 'number') return [24, 16, 8, 0].map((s) => Math.floor(v / 2 ** s) % 256).join('.')
      if (!/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/.test(String(v))) return badIp(675)
      return v
    }
    const b = ip6Bytes(String(v))
    return b ? ip6Text(b) : badIp(676)
  }
  if (t.base.startsWith('Enum')) {
    // An enum holds its underlying number; a member name converts to it, and text output prints the name.
    if (typeof v === 'string') return enumValues(t).get(v) ?? v
    return v
  }
  if (t.base === 'UUID') {
    const fb = bare(f)
    // A number does not convert to UUID on the server.
    if (isInt(fb) || isFloat(fb) || isDecimal(fb)) throw new CHError(48, `Conversion from ${typeToString(f)} to UUID is not supported`)
    return String(v)
  }
  if (t.base === 'AggregateFunction' && typeof v === 'string') {
    // The any family's state is a flag byte then the value: 0 empty, 1 has a value, 2 a NULL.
    const st = stateOf(to)
    if (st) checkStateBytes(v, st.name)
    // The SpaceSaving state of topK/approx_top_k is read back into its counters.
    if (st && /^(topK|approx_top)/i.test(st.name) && serverHasFunction(env.version, st.name)) return topKStateFromBytes(v, st, env)
    const def = st?.r.def
    if (
      st &&
      (def === AGGREGATES.any || def === AGGREGATES.anyLast || def === AGGREGATES.first_value_respect_nulls || def === AGGREGATES.last_value_respect_nulls)
    ) {
      const arg = st.args[0] as CHType
      const flag = v.length ? v.charCodeAt(0) : 0
      if (flag === 0) return new AggState([], v)
      if (flag === 1) return new AggState([[readStateValue(v.slice(1), arg)]], v)
      if (flag === 2) {
        if (!hasNullable(arg)) throw new CHError(117, 'Incorrect data type of argument of aggregate function: NULL in a non-Nullable state')
        return new AggState([[null]], v)
      }
    }
  }
  if (t.base === 'JSON' && typeof v === 'string') {
    const major = Number.parseInt(env.version, 10)
    // Typed paths and SKIP hints are only understood from 25 on.
    if (t.args.length) {
      if (major < 24) throw new CHError(378, `JSON type hints are not supported in this version`)
      if (major < 25) throw new CHError(44, `Illegal column ${typeToString(t)} of argument of function CAST`)
      for (const a of t.args)
        if ('lit' in a) {
          if (/LowCardinality\(\s*Int128\s*\)/i.test(a.lit)) throw new CHError(455, 'JSON type hint cannot be LowCardinality(Int128)')
          if (/FixedString\(\s*100000\s*\)/i.test(a.lit)) throw new CHError(44, 'Illegal JSON type hint')
        }
    }
    const dup = duplicateJsonKeys(v)
    if (dup.length) {
      if (major < 25) throw new CHError(44, 'Duplicate path found during parsing JSON object')
      // A scalar and an object at the same path are separate subcolumns from 26 on.
      if (major < 26 || dup.some(([a, b]) => a === b)) throw new CHError(117, 'Duplicate path found during parsing JSON object')
    }
  }
  if (t.base === 'Dynamic') {
    checkDynamicTarget(from, to, env)
    return new DynamicValue(v, from)
  }
  return v
}

/** Does the type contain a component of this base, at any nesting depth? */
function containsType(t: CHType, base: string): boolean {
  const b = bare(t)
  if (b.base === base) return true
  return b.args.some((a) => 'base' in a && containsType(a, base))
}

/**
 * Dynamic was experimental: 23.x did not know it, 24.x rejected it unless
 * enabled. The rejection happens when the column type is created, before any
 * value is read, so it is checked on the type alone.
 */
function checkDynamicTarget(from: CHType, to: CHType, env: Env): void {
  if (bare(to).base !== 'Dynamic') return
  const major = Number.parseInt(env.version, 10)
  if (major < 24) {
    if (containsType(from, 'JSON')) throw new CHError(44, `Cannot create column with type 'Object('json')' because experimental Object type is not allowed`)
    throw new CHError(50, 'Unknown data type family: Dynamic')
  }
  if (major < 25) throw new CHError(44, `Cannot create column with type 'Dynamic' because experimental Dynamic type is not allowed`)
}

/** The kinds (object or not) of each repeated key in a JSON text, per object level. */
function duplicateJsonKeys(text: string): [boolean, boolean][] {
  const stack: (Map<string, boolean> | null)[] = []
  const dups: [boolean, boolean][] = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      const start = i
      i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      i++
      let j = i
      while (j < text.length && /\s/.test(text[j] as string)) j++
      if (text[j] === ':') {
        let key: string
        try {
          key = JSON.parse(text.slice(start, i)) as string
        } catch {
          key = text.slice(start + 1, i - 1)
        }
        j++
        while (j < text.length && /\s/.test(text[j] as string)) j++
        const isObj = text[j] === '{'
        const top = stack[stack.length - 1]
        if (top) {
          const prev = top.get(key)
          if (prev === undefined) top.set(key, isObj)
          else dups.push([prev, isObj])
        }
      }
      continue
    }
    if (c === '{') stack.push(new Map())
    else if (c === '[') stack.push(null)
    else if (c === '}' || c === ']') stack.pop()
    i++
  }
  return dups
}
function readStateValue(bytes: string, t: CHType): unknown {
  const b = bare(t)
  const raw = Array.from(bytes, (c) => c.charCodeAt(0) & 0xff)
  if (isStringType(b)) return bytes
  if (b.base === 'Bool' || isInt(b) || isDate(b) || isDateTime(b) || isDateTime64(b)) {
    let n = 0n
    for (let i = 0; i < Math.min(raw.length, 8); i++) n |= BigInt(raw[i] as number) << BigInt(8 * i)
    return narrow(isUnsigned(b) ? BigInt.asUintN(64, n) : BigInt.asIntN(64, n))
  }
  if (isFloat(b)) {
    const buf = new Uint8Array(8)
    for (let i = 0; i < Math.min(raw.length, 8); i++) buf[i] = raw[i] as number
    const view = new DataView(buf.buffer)
    return b.base === 'Float32' ? view.getFloat32(0, true) : view.getFloat64(0, true)
  }
  return defaultValue(t)
}

function cannotParse(v: string, t: CHType): never {
  throw new CHError(6, `Cannot parse string '${v}' as ${typeToString(bare(t))}`)
}

/** Split the inside of a literal collection on top-level commas, keeping quotes and nesting. */
function splitLiteralItems(body: string): string[] {
  const items: string[] = []
  let depth = 0
  let q: string | null = null
  let cur = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (q) {
      cur += c
      if (c === '\\') cur += body[++i] ?? ''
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
  return items
}

/** Parse a text literal such as `['a','b']`, `[1,2]` or `(1,'x')` (query parameter and CAST values). */
export function parseLiteralText(text: string, type: CHType): unknown {
  const t = bare(type)
  const s = text.trim()
  if (t.base === 'Array') {
    if (!s.startsWith('[')) throw new CHError(130, `Array does not start with '[' character: value ${text} cannot be parsed as ${typeToString(type)}`)
    return splitLiteralItems(s.slice(1, -1)).map((x) => parseLiteralText(x, inner(t)))
  }
  if (t.base === 'Tuple') {
    if (!s.startsWith('(') || !s.endsWith(')'))
      throw new CHError(130, `Tuple does not start with '(' character: value ${text} cannot be parsed as ${typeToString(type)}`)
    const els = tupleElements(t)
    return splitLiteralItems(s.slice(1, -1)).map((x, i) => parseLiteralText(x, els[i]?.type ?? T('String')))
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
  // @@name reads a MySQL global variable; the demo server knows none, so it answers 0.
  if (parts.length === 1 && (parts[0] as string).startsWith('@@')) return konst(T('Int32'), 0)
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
    const col = sc.cols[idx] as Col
    if (col.konst) return konst(col.type, col.konst.value)
    return { type: col.type, ev: (c) => c.row[idx] }
  }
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

/** Aliases the server resolves but system.functions does not list: name → [target, first major version]. */
const SERVER_FUNCTION_ALIASES: Record<string, [string, number]> = { MAKEDATE: ['makeDate', 24] }

/** Data types whose name never takes parameters (containers and parametric types are not listed). */
const NO_ARG_TYPES = new Set([...Object.keys(INT_BITS), 'Bool', 'Float32', 'Float64', 'String', 'Date', 'Date32', 'UUID', 'IPv4', 'IPv6', 'Nothing', 'Ring'])

/** Aggregates a 25.8 server lists in system.functions but cannot create (error 63). */
const AGG_UNCREATABLE_BEFORE_26 = new Set([
  'timeSeriesDeltaToGrid',
  'timeSeriesDerivToGrid',
  'timeSeriesInstantDeltaToGrid',
  'timeSeriesInstantRateToGrid',
  'timeSeriesLastToGrid',
  'timeSeriesPredictLinearToGrid',
  'timeSeriesRateToGrid',
])

/** Functions that accept a non-nullable Nothing argument; every other scalar rejects it with error 43. */ const NOTHING_ARG_OK = new Set([
  'totypename',
  'materialize',
  'identity',
  'ignore',
  // A NULL argument of the encryption family answers Nullable(Nothing).
  'encrypt',
  'decrypt',
  'aes_encrypt_mysql',
  'aes_decrypt_mysql',
  'trydecrypt',
])
/** concat propagates Nothing when every argument is Nothing-ish, and rejects a mix with a real type. */
const nothingArgOk = (name: string, args: Compiled[]): boolean =>
  NOTHING_ARG_OK.has(name.toLowerCase()) || (/^concat/.test(name) && args.every((a) => bare(a.type).base === 'Nothing'))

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
  const alias = SERVER_FUNCTION_ALIASES[name]
  return set.has(name) || set.has(`~${name.toLowerCase()}`) || (alias !== undefined && Number(version.split('.')[0]) >= alias[1] && set.has(alias[0]))
}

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

/** Functions whose zero-argument call answers UNSUPPORTED_METHOD (35), not an argument-count error. */
const ZERO_ARG_UNSUPPORTED = new Set([
  'JSON_EXISTS',
  'JSON_QUERY',
  'JSON_VALUE',
  // Distance/ML functions answer UNSUPPORTED_METHOD for an empty argument list.
  'L2DISTANCETRANSPOSED',
  'L2DISTANCETRANSPOSEDQUANTIZED',
  'COSINEDISTANCETRANSPOSED',
  'COSINEDISTANCETRANSPOSEDQUANTIZED',
  'DOTPRODUCTTRANSPOSED',
  'DOTPRODUCTTRANSPOSEDQUANTIZED',
  'ARRAYFOLD',
])

/** Zero-argument calls that answered UNSUPPORTED_METHOD (35) only before this major version. */
const ZERO_ARG_UNSUPPORTED_BEFORE: Record<string, number> = {
  SVG: 24,
  JSONMERGEPATCH: 26,
}

/** Functions whose optional support the recorded server lacks: they answer SUPPORT_IS_DISABLED (344). */
const SUPPORT_DISABLED = new Set([
  'DETECTCHARSET',
  'DETECTLANGUAGE',
  'DETECTLANGUAGEMIXED',
  'DETECTLANGUAGEUNKNOWN',
  'FUZZQUERY',
  'IPCRYPTDECRYPT',
  'IPCRYPTENCRYPT',
  'IPCRYPTPREFIXDECRYPT',
  'IPCRYPTPREFIXENCRYPT',
  'LEMMATIZE',
  'PREDICTXGBOOST',
  'SYNONYMS',
])

/** Functions whose zero-argument call reports NOT_IMPLEMENTED (48) rather than an argument-count error. */
const ZERO_ARG_NOT_IMPLEMENTED = new Set(['TRANSACTIONLATESTSNAPSHOT', 'TRANSACTIONOLDESTSNAPSHOT'])

/** Functions whose zero-argument call reports ILLEGAL_TYPE_OF_ARGUMENT (43). */
const ZERO_ARG_ILLEGAL_TYPE = new Set(['MVTENCODEGEOM'])

const zones = new Map<string, boolean>()
function validZone(tz: string): boolean {
  let ok = zones.get(tz)
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz })
      ok = true
    } catch {
      ok = false
    }
    zones.set(tz, ok)
  }
  return ok
}

/** Default NULL / LowCardinality handling around a scalar function. */
function compileScalar(name: string, args: Compiled[], sc: Scope, call?: string): Compiled {
  const def = lookupFunction(name)
  // A function the version's server does not list is unknown there, whatever fakehouse implements.
  if (!def || !serverHasFunction(sc.s.env.version, name)) {
    if (!serverHasFunction(sc.s.env.version, name)) throw unknownFunction(sc.s, name, call ?? `${name}()`)
    // A known function with a NULL argument answers Nullable(Nothing) even without an implementation.
    if (args.some((a) => bare(a.type).base === 'Nothing')) return konst(T('Nullable(Nothing)'), null)
    // The real server has it: a call without arguments fails its argument check, anything else is a gap in fakehouse.
    // The JSON path functions report UNSUPPORTED_METHOD rather than an argument count.
    if (args.length === 0 && SUPPORT_DISABLED.has(name.toUpperCase())) throw new CHError(344, `Support for function ${name} is disabled`)
    if (args.length === 0 && (ZERO_ARG_UNSUPPORTED.has(name.toUpperCase()) || sc.s.version.major < (ZERO_ARG_UNSUPPORTED_BEFORE[name.toUpperCase()] ?? 0)))
      throw new CHError(35, `Unsupported method for function ${name}`)
    if (args.length === 0 && ZERO_ARG_NOT_IMPLEMENTED.has(name.toUpperCase())) throw new CHError(48, `Function ${name} is not implemented`)
    if (args.length === 0 && ZERO_ARG_ILLEGAL_TYPE.has(name.toUpperCase())) throw new CHError(43, `Illegal type of argument of function ${name}`)
    // nested answers UNSUPPORTED_METHOD only in 24.x and 25.x; stem is disabled before 26.
    if (args.length === 0 && /^nested$/i.test(name) && sc.s.version.major >= 24 && sc.s.version.major < 26)
      throw new CHError(35, `Unsupported method for function ${name}`)
    if (args.length === 0 && /^stem$/i.test(name) && sc.s.version.major < 26) throw new CHError(344, `Support for function ${name} is disabled`)
    if (args.length === 0) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
    throw new CHError(48, `fakehouse does not implement function ${name}`)
  }
  // state + state merges two states; state * k repeats one.
  if ((name === 'plus' || name === 'multiply') && args.some((a) => stateOf(a.type))) {
    const [x, y] = args as [Compiled, Compiled]
    const type = stateOf(x.type) ? x.type : y.type
    if (name === 'plus' ? typeToString(bare(x.type)) !== typeToString(bare(y.type)) : stateOf(x.type) && stateOf(y.type))
      throw new CHError(43, `Illegal types ${typeToString(x.type)} and ${typeToString(y.type)} of arguments of function ${name}`)
    return {
      type,
      ev: (c) => {
        const [a, b] = [x.ev(c), y.ev(c)]
        if (name === 'plus') return mergeStates(a, b)
        const [st, k] = stateOf(x.type) ? [a, b] : [b, a]
        return multiplyState(st, toNumber(k), sc.s.env)
      },
    }
  }
  // arrayReduce and its kin name an aggregate; one this version's server lacks is unknown there.
  if (/^(arrayReduce|arrayReduceInRanges|initializeAggregation)$/.test(name) && args[0]?.konst) {
    // From 24.1 the aggregate name must be a plain String: Nullable or LowCardinality is illegal.
    if (name === 'arrayReduce' && Number.parseInt(sc.s.env.version, 10) >= 24 && (hasNullable(args[0].type) || isLowCardinality(args[0].type)))
      throw new CHError(43, `Illegal type ${typeToString(args[0].type)} of first argument for function arrayReduce`)
    const fn = /^\w+/.exec(String(evalConst(args[0])))?.[0]
    if (fn && resolveAggregate(fn) && !serverAggregate(sc, fn)) throw new CHError(63, `Unknown aggregate function ${fn}`)
  }
  const skip = def.nulls === 'skip'
  const onlyNull = args.some((a) => bare(a.type).base === 'Nothing')
  const nullableArg = args.some((a) => hasNullable(a.type))
  const lcAll = args.some((a) => isLowCardinality(a.type)) && args.every((a) => isLowCardinality(a.type) || a.konst)
  const plain: Arg[] = args.map((a) => ({
    type: skip || def.seesNullable ? a.type : stripNullable(stripLC(a.type)),
    konst: Boolean(a.konst),
    value: a.konst ? evalConst(a) : undefined,
  }))
  // A NULL argument answers Nullable(Nothing); a genuinely non-nullable Nothing answers Nothing,
  // unless the function rejects it (most do: "Invalid projection column with type Nothing").
  if (!skip && onlyNull) {
    // Inside a lambda over an empty array Nothing is tolerated: the body never runs.
    if (!sc.lambda && args.some((a) => a.type.base === 'Nothing') && !nothingArgOk(name, args))
      throw new CHError(43, `Invalid projection column with type Nothing`)
    if (def.nothing) return konst(args.some((a) => a.type.base === 'Nothing') ? def.nothing : makeNullable(def.nothing), null)
    return konst(args.some((a) => a.type.base === 'Nothing') ? T('Nothing') : T('Nullable(Nothing)'), null)
  }
  if (args.length === 0 && rejectsZeroArgs(name, sc.s.env.version)) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
  if (args.length && def.args && (args.length < def.args[0] || args.length > def.args[1]))
    throw new CHError(
      42,
      `Number of arguments for function ${name} doesn't match: passed ${args.length}, should be ${def.args[0] === def.args[1] ? def.args[0] : `${def.args[0]} to ${def.args[1]}`}`
    )
  let ret = guarded(name, args.length, () => def.ret(plain, sc.s.env))
  const tz = typeTimezone(ret)
  if (tz && !validZone(tz)) throw new CHError(36, `Invalid time zone: ${tz}`)
  if (!skip && nullableArg && !def.nonNullable) {
    // Some functions reject a result that cannot live inside Nullable instead of silently keeping it.
    if (def.strictNullable && (isLowCardinality(ret) || (!hasNullable(ret) && !canBeNullable(ret) && !(ret.base === 'Tuple' && sc.s.version.major >= 26))))
      throw new CHError(43, `Nested type ${typeToString(ret)} cannot be inside Nullable type`)
    ret = makeNullable(ret)
  }
  // ClickHouse's default LowCardinality implementation: LowCardinality (or constant) arguments give a LowCardinality result.
  if (def.lc !== false && lcAll && !isLowCardinality(ret) && canBeInsideLowCardinality(ret)) ret = { base: 'LowCardinality', args: [ret] }
  const env = sc.s.env
  const perInstance = PER_INSTANCE.has(name)
  // A stateful function gets one state per call site, never a folded constant.
  const run = (def.stateful ? def.stateful() : def.run) as NonNullable<typeof def.run>
  const ev = (c: Ctx) => {
    const vals = args.map((a) => a.ev(c))
    if (!skip && vals.some((v) => v === null)) return null
    return run(vals, plain, ret, (perInstance && rowEnv(c)) || env)
  }
  if (perInstance) return { type: ret, ev }
  // A block-wide function sees every row of the block; expressions around it keep that shape.
  if (def.block || args.some((a) => a.evBlock)) {
    const evBlock = (cs: Ctx[]): unknown[] => {
      const cols = args.map((a) => (a.evBlock ? a.evBlock(cs) : cs.map((c) => a.ev(c))))
      if (def.block) {
        const v = guarded(name, args.length, () => (def.block as NonNullable<typeof def.block>)(cols, plain, ret, env))
        return cs.map(() => v)
      }
      return cs.map((c, i) => {
        const vals = cols.map((col) => col[i])
        if (!skip && vals.some((v) => v === null)) return null
        return run(vals, plain, ret, (perInstance && rowEnv(c)) || env)
      })
    }
    return { type: ret, ev, evBlock }
  }
  // A function whose result depends only on types (byteSize over fixed-size values)
  // returns a constant column even when its arguments are not constant.
  if (!def.stateful && def.constTypes && plain.every((a) => fixedSizeType(a.type)))
    return konst(
      ret,
      run(
        plain.map((a) => defaultValue(a.type)),
        plain,
        ret,
        env
      )
    )
  if (!def.stateful && args.every((a) => a.konst) && !/^(now|now64|rand|rowNumberInAllBlocks|rowNumberInBlock|materialize)$/.test(name)) {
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

function lambdaTypes(fnName: string, lam: Expr & { k: 'lambda' }, arrays: Compiled[], unpackTuple = false): CHType[] {
  // More parameters than arrays: a Tuple element fills several parameters, in order (24.1+).
  if (unpackTuple && lam.params.length > arrays.length) {
    const out: CHType[] = []
    for (const a of arrays) {
      if (!isArray(a.type)) throw new CHError(43, `Illegal type of argument of function ${fnName}`)
      const el = inner(bare(a.type))
      if (isTuple(el)) out.push(...tupleElements(el).map((e) => e.type))
      else out.push(el)
    }
    return out.slice(0, lam.params.length)
  }
  return lam.params.map((_, i) => {
    const t = arrays[i]?.type
    if (!t || !isArray(t)) throw new CHError(43, `Illegal type of argument of function ${fnName}`)
    return inner(bare(t))
  })
}

type Keyed = (arrT: CHType, el: CHType, body: CHType) => [CHType, (a: unknown[], k: unknown[]) => unknown]

const lastTruthy = (k: unknown[]) => {
  let i = k.length - 1
  while (i >= 0 && !truthy(k[i])) i--
  return i
}
/** arrayFirst/arrayLast and their OrNull/Index forms. */
const find =
  (last: boolean, mode: 'el' | 'null' | 'index'): Keyed =>
  (_t, el) => {
    const pos = (k: unknown[]) => (last ? lastTruthy(k) : k.findIndex(truthy))
    if (mode === 'index') return [T('UInt32'), (_a, k) => pos(k) + 1]
    const miss = mode === 'null' ? null : defaultFor(el)
    return [mode === 'null' ? makeNullable(el) : el, (a, k) => (pos(k) < 0 ? miss : a[pos(k)])]
  }
const sortBy =
  (sign: number): Keyed =>
  (t) => [
    t,
    (a, k) =>
      a
        .map((_, i) => i)
        .sort((x, y) => cmpForSort(k[x], k[y]) * sign)
        .map((i) => a[i]),
  ]
/** arraySplit cuts before each element whose key is true, arrayReverseSplit after it. */
const split =
  (after: boolean): Keyed =>
  (t) => [
    { base: 'Array', args: [t] },
    (a, k) => {
      const out: unknown[][] = []
      a.forEach((x, i) => {
        if (!out.length || (!after && i > 0 && truthy(k[i]))) out.push([])
        ;(out[out.length - 1] as unknown[]).push(x)
        if (after && truthy(k[i]) && i < a.length - 1) out.push([])
      })
      return out
    },
  ]
/** arrayFill keeps elements whose key is true and repeats the last kept one; arrayReverseFill fills from the right. */
const fill =
  (rev: boolean): Keyed =>
  (t) => [
    t,
    (a, k) => {
      const out = [...a]
      const n = a.length
      for (let j = 1; j < n; j++) {
        const i = rev ? n - 1 - j : j
        if (!truthy(k[i])) out[i] = out[rev ? i + 1 : i - 1]
      }
      return out
    },
  ]

/** Higher-order functions: the lambda gives one key per element, the function combines elements and keys. */
const KEYED: Record<string, Keyed> = {
  arrayMap: (_t, _e, b) => [{ base: 'Array', args: [b] }, (_a, k) => k],
  arrayFilter: (t) => [t, (a, k) => a.filter((_, i) => truthy(k[i]))],
  arrayExists: () => [U8, (_a, k) => (k.some(truthy) ? 1 : 0)],
  arrayAll: () => [U8, (_a, k) => (k.every(truthy) ? 1 : 0)],
  arrayCount: () => [T('UInt64'), (_a, k) => k.filter(truthy).length],
  arrayFirst: find(false, 'el'),
  arrayLast: find(true, 'el'),
  arrayFirstOrNull: find(false, 'null'),
  arrayLastOrNull: find(true, 'null'),
  arrayFirstIndex: find(false, 'index'),
  arrayLastIndex: find(true, 'index'),
  arraySort: sortBy(1),
  arrayReverseSort: sortBy(-1),
  arrayPartialSort: sortBy(1),
  arrayPartialReverseSort: sortBy(-1),
  arraySplit: split(false),
  arrayReverseSplit: split(true),
  arrayFill: fill(false),
  arrayReverseFill: fill(true),
  arrayCompact: (t) => [t, (a, k) => a.filter((_, i) => i === 0 || cmpForSort(k[i], k[i - 1]) !== 0)],
}
/** f(lambda, arrays) is f(arrayMap(lambda, arrays)). */
const MAPPED = new Set(['arraySum', 'arrayAvg', 'arrayProduct', 'arrayMax', 'arrayMin', 'arrayCumSum', 'arrayCumSumNonNegative', 'arrayDifference'])

/** Predicates whose lambda may be left out: the element itself is the key. */
const IDENTITY_KEYED = new Set(['arrayAll', 'arrayExists', 'arrayCount', 'arrayFilter'])

function compileHigherOrder(e: Expr & { k: 'fn' }, sc: Scope): Compiled | null {
  const name = e.name
  // arrayAll(arr) is arrayAll(x -> x, arr).
  const first = e.args[0]
  // A NULL in the lambda position gives NULL, as any scalar function with a Nothing argument does.
  if (first?.k === 'lit' && first.v === null && (KEYED[name] || MAPPED.has(name) || name === 'arrayFold'))
    return { type: T('Nullable(Nothing)'), ev: () => null }
  if (!first || first.k !== 'lambda') {
    if (!IDENTITY_KEYED.has(name) || e.args.length !== 1 || !first) return null
    const x = '__x'
    return compileHigherOrder({ ...e, args: [{ k: 'lambda', params: [x], body: { k: 'id', parts: [x] } }, first] }, sc)
  }
  const lam = first
  const fold = name === 'arrayFold'
  if (!(fold || KEYED[name] || MAPPED.has(name))) return null
  if (!serverHasFunction(sc.s.env.version, name)) throw unknownFunction(sc.s, name, exprName(e))
  // arrayPartialSort(f, limit, arr): the limit only bounds which elements must be sorted.
  const rest = e.args.slice(/^arrayPartial/.test(name) ? 2 : 1).map((a) => compile(a, sc))
  const init = fold ? rest.pop() : undefined
  const arrays = rest
  const unpack = meetsMinVersion(sc.s.version, 24)
  const types = init ? [init.type, ...lambdaTypes(name, { ...lam, params: lam.params.slice(1) }, arrays, unpack)] : lambdaTypes(name, lam, arrays, unpack)
  if (lam.params.length !== types.length || arrays.length === 0) throw new CHError(43, `Illegal type of argument of function ${name}`)
  const inner2: Scope = { ...sc, lambda: new Map([...(sc.lambda ?? []), ...lam.params.map((p, i) => [p, types[i] as CHType] as const)]) }
  const body = compile(lam.body, inner2)
  const params = lam.params
  const call = (c: Ctx, vals: unknown[]) => {
    const l: Record<string, unknown> = { ...c.lam }
    params.forEach((p, j) => {
      l[p] = vals[j]
    })
    return body.ev({ ...c, lam: l })
  }
  const read = (c: Ctx): unknown[][] => {
    const arrs = arrays.map((a) => (a.ev(c) as unknown[] | null) ?? [])
    if (arrs.some((x) => x.length !== (arrs[0] as unknown[]).length)) throw new CHError(190, `Arrays passed to ${name} must have equal size`)
    return arrs
  }
  const paramValues = (arrs: unknown[][], i: number): unknown[] => {
    if (unpack && lam.params.length > arrays.length) {
      const out: unknown[] = []
      for (const arr of arrs) {
        const v = arr[i]
        if (Array.isArray(v)) out.push(...v)
        else out.push(v)
      }
      return out.slice(0, lam.params.length)
    }
    return arrs.map((x) => x[i])
  }
  if (init) {
    if (typeToString(body.type) !== typeToString(init.type)) throw new CHError(43, `Illegal type of argument of function ${name}`)
    return {
      type: init.type,
      ev: (c) => {
        const arrs = read(c)
        let acc = init.ev(c)
        for (let i = 0; i < (arrs[0] as unknown[]).length; i++) acc = call(c, [acc, ...paramValues(arrs, i)])
        return acc
      },
    }
  }
  const keys = (c: Ctx, arrs: unknown[][]) => (arrs[0] as unknown[]).map((_, i) => call(c, paramValues(arrs, i)))
  const mapped: Compiled = { type: { base: 'Array', args: [body.type] }, ev: (c) => keys(c, read(c)) }
  if (MAPPED.has(name)) return compileScalar(name, [mapped], sc, exprName(e))
  const kt = bare(body.type)
  if (/^array(Filter|Exists|All|Count|First|Last)/.test(name)) {
    // A predicate must be an integer; before 25.x arrayFirst/arrayLast also reject NULL, with error 44.
    const old = /First|Last/.test(name) && !meetsMinVersion(sc.s.version, 25)
    if (!(isInt(kt) || kt.base === 'Bool' || (isNothing(kt) && !old))) throw new CHError(old ? 44 : 43, `Unexpected type of filter column of function ${name}`)
  }
  const arrT = bare((arrays[0] as Compiled).type)
  const [keyedType, run] = (KEYED[name] as Keyed)(arrT, inner(arrT), body.type)
  // arrayCount widened from UInt32 to UInt64 in 26.
  const type = name === 'arrayCount' && !meetsMinVersion(sc.s.version, 26) ? T('UInt32') : keyedType
  return {
    type,
    ev: (c) => {
      const arrs = read(c)
      return run(arrs[0] as unknown[], keys(c, arrs))
    },
  }
}

/** The in() family: name → [negate, nullSafe]. The *IgnoreSet variants of notIn do not negate, as on the server. */
const IN_FAMILY: Record<string, [boolean, boolean]> = {
  in: [false, false],
  globalin: [false, false],
  notin: [true, false],
  globalnotin: [true, false],
  nullin: [false, true],
  globalnullin: [false, true],
  notnullin: [true, true],
  globalnotnullin: [true, true],
  inignoreset: [false, false],
  globalinignoreset: [false, false],
  notinignoreset: [false, false],
  globalnotinignoreset: [false, false],
  nullinignoreset: [false, true],
  globalnullinignoreset: [false, true],
  notnullinignoreset: [false, true],
  globalnotnullinignoreset: [false, true],
}

function compileIn(e: Expr & { k: 'fn' }, sc: Scope, negate: boolean, nullSafe = false): Compiled {
  if (e.args.length !== 2) throw new CHError(42, `Number of arguments for function ${e.name} doesn't match: passed ${e.args.length}, should be 2`)
  const left = compile(e.args[0] as Expr, sc)
  // A Dynamic or JSON left operand (also nested) has no set to test against: the server rejects it.
  const hasBase = (t: CHType, names: string[]): boolean => {
    const b = bare(t)
    if (names.includes(b.base)) return true
    return b.args.some((x) => 'base' in x && hasBase(x, names))
  }
  if (hasBase(left.type, ['Dynamic', 'JSON'])) {
    // The error code for an unsupported left operand changed across releases.
    const major = Number.parseInt(sc.s.env.version, 10)
    if (major >= 25) throw new CHError(43, `Illegal type ${typeToString(left.type)} of argument of function ${e.name}`)
    if (major >= 24) throw new CHError(44, `Illegal column ${typeToString(left.type)} of argument of function ${e.name}`)
    if (hasBase(left.type, ['JSON'])) throw new CHError(44, `Illegal column ${typeToString(left.type)} of argument of function ${e.name}`)
    throw new CHError(50, `Unknown type of column: ${typeToString(left.type)}`)
  }
  const rhs = e.args[1] as Expr
  const leftTime = isDate(left.type) || isDateTime(left.type)
  const norm = (v: unknown) => {
    if (!leftTime || typeof v !== 'string') return v
    if (isDate(left.type)) return parseDate(v) ?? 0
    return parseDateTime(v, typeTimezone(bare(left.type)) ?? sc.s.env.tz) ?? 0
  }
  let keys: Set<string> | null = null
  let dynamic: Compiled | null = null
  // A Date tested against a set of DateTime values compares as DateTime (days become seconds).
  let dateToSecs = false
  const toKey = (v: unknown) => (Array.isArray(v) ? rowKey(v.map(normalizeForKey)) : valueKey(normalizeForKey(norm(v))))
  const fromRelation = (rel: Relation) => new Set(rel.rows.map((r) => (r.length === 1 ? toKey(r[0]) : toKey(r))))
  if (rhs.k === 'subq') keys = fromRelation(sc.run(rhs.q, sc.ctes))
  else if (rhs.k === 'id' && rhs.parts.length === 1 && sc.ctes.has(rhs.parts[0] as string))
    keys = fromRelation(sc.run(sc.ctes.get(rhs.parts[0] as string) as Query, sc.ctes))
  else if (rhs.k === 'tuple') {
    const items = rhs.items.map((x) => compile(x, sc))
    if (items.every((x) => x.konst)) {
      const vals = items.map((x, i) => {
        const v = evalConst(x)
        // A constant string in a numeric set reads as the left operand's type.
        const t = (items[i] as Compiled).type
        return isStringType(t) && (isInt(left.type) || isFloat(left.type)) && typeof v === 'string' ? constantStringToNumber(v, left.type) : v
      })
      if (isDecimal(left.type)) for (const x of vals) checkDecimalOperand(left.type, x)
      keys = new Set(vals.map((x) => toKey(x)))
      // A parenthesized list is also one tuple row: (1, 2) IN (1, 2).
      keys.add(toKey(vals))
    } else dynamic = { type: T('Tuple(String)'), ev: (c) => items.map((x) => x.ev(c)) }
  } else {
    const r = compile(rhs, sc)
    if (r.konst) {
      const v = evalConst(r)
      const t = bare(r.type)
      // A numeric set cannot take a String value: TYPE_MISMATCH.
      const rhsEl = isArray(t) ? inner(t) : t
      const leftEl = isArray(bare(left.type)) ? inner(bare(left.type)) : bare(left.type)
      if (isStringType(rhsEl) && isNumber(leftEl)) throw new CHError(53, `Cannot convert field to key type: ${typeToString(rhsEl)} to ${typeToString(leftEl)}`)
      // A Date tested against a set of DateTime values compares as DateTime from 24.8.
      dateToSecs = meetsMinVersion(sc.s.version, 24, 8) && isDate(left.type) && (isDateTime(rhsEl) || isDateTime64(rhsEl))
      const rows = isArray(t) || isTuple(t) ? (v as unknown[]) : [v]
      if (isDecimal(left.type)) for (const x of rows) checkDecimalOperand(left.type, x)
      // An Array tested against an Array whose elements are not arrays compares with the whole
      // right side: [1, 2] IN [1, 2] is 1 and [1] IN [1, 2] is 0.
      if (isArray(bare(left.type)) && isArray(t) && !isArray(inner(t))) keys = new Set([toKey(v)])
      else {
        keys = new Set(rows.map(toKey))
        // A tuple is also one row: (1, 2) IN tuple(1, 2), tuple(tuple(1)) IN tuple(tuple(1)).
        if (isTuple(t)) keys.add(toKey(v))
      }
    } else dynamic = r
  }
  return {
    type: nullSafe ? U8 : isNothing(bare(left.type)) ? T('Nullable(Nothing)') : hasNullable(left.type) ? makeNullable(U8) : U8,
    // The old planner does not fold IN, so `1 IN 1` stays a non-constant expression there.
    konst: sc.s.analyzer && left.konst && (keys !== null || Boolean(dynamic?.konst)),
    ev: (c) => {
      const raw = left.ev(c)
      const v = dateToSecs && typeof raw === 'number' ? raw * DAY : raw
      if (v === null) return nullSafe ? (negate ? 1 : 0) : null
      const set = keys ?? new Set(((dynamic as Compiled).ev(c) as unknown[]).map(toKey))
      const hit = !nullSafe && hasNullValue(v) ? false : set.has(toKey(v))
      return hit !== negate ? 1 : 0
    },
  }
}

function hasNullValue(v: unknown): boolean {
  return v === null || (Array.isArray(v) && v.some(hasNullValue))
}

function normalizeForKey(v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'bigint') return Number(v)
  return v
}

function compileLogical(e: Expr & { k: 'fn' }, sc: Scope, op: 'and' | 'or'): Compiled {
  // The server has no zero-argument overload: it reports an unsupported method.
  if (!e.args.length) throw new CHError(35, `Unsupported method for function ${op}`)
  const args = e.args.map((a) => compile(a, sc))
  const nullable = args.some((a) => hasNullable(a.type))
  const bool = args.some((a) => bare(a.type).base === 'Bool')
  const base = bool ? T('Bool') : U8
  const type = nullable ? makeNullable(base) : base
  const out = (x: boolean): unknown => (bool ? x : x ? 1 : 0)
  // A column of Nullable(Nothing) can only hold NULL, so with the other arguments
  // constant the result is constant too (isConstant(and(arrayJoin([NULL]), 1)) is 1).
  const nullOnly = (a: Compiled) => (a.type.base === 'Nullable' ? inner(a.type).base === 'Nothing' : bare(a.type).base === 'Nothing')
  if (args.every((a) => a.konst || nullOnly(a))) {
    const known = args.map((a) => (a.konst ? { konst: true, v: evalConst(a) } : { konst: false, v: null as unknown }))
    if (op === 'and') {
      if (known.some((k) => k.konst && k.v !== null && !truthy(k.v))) return konst(type, out(false))
      if (known.some((k) => !k.konst || k.v === null)) return konst(type, null)
      return konst(type, out(true))
    }
    if (known.some((k) => k.konst && k.v !== null && truthy(k.v))) return konst(type, out(true))
    if (known.some((k) => !k.konst || k.v === null)) return konst(type, null)
    return konst(type, out(false))
  }
  return {
    type,
    ev: (c) => {
      let sawNull = false
      for (const a of args) {
        const v = a.ev(c)
        if (v === null) {
          sawNull = true
          continue
        }
        const t = truthy(v)
        if (op === 'and' && !t) return out(false)
        if (op === 'or' && t) return out(true)
      }
      if (sawNull) return null
      return out(op === 'and')
    },
  }
}

/**
 * The common type of if() branches. Unlike other supertypes, Int64 and UInt64
 * stay Int64 (the server's ResultOfIf), also inside arrays.
 */
function ifSupertype(ts: CHType[], version: string): CHType | null {
  const [x, y] = ts.map(bare)
  if (ts.length === 2 && x && y) {
    if (x.base === 'Array' && y.base === 'Array') {
      const e = ifSupertype([inner(x), inner(y)], version)
      return e ? { base: 'Array', args: [e] } : null
    }
    // 23.x has no common type for Int64 and UInt64; from 24.8 it is Int64.
    if ((x.base === 'Int64' && y.base === 'UInt64') || (x.base === 'UInt64' && y.base === 'Int64')) return Number.parseInt(version, 10) < 24 ? null : T('Int64')
  }
  return supertype(ts)
}

function compileIf(conds: Compiled[], branches: Compiled[], sc: Scope): Compiled {
  // 26.x falls back to a Variant when the branches have no common type.
  const st =
    ifSupertype(
      branches.map((b) => b.type),
      sc.s.env.version
    ) ?? (sc.s.version.major >= 26 ? variantOf(branches.map((b) => b.type)) : null)
  if (!st) {
    throw new CHError(
      386,
      `There is no supertype for types ${branches.map((b) => typeToString(b.type)).join(', ')} because some of them are String/FixedString/Enum and some of them are not`
    )
  }
  // if() never returns LowCardinality: the branches are materialized into one column.
  let type = stripLC(st)
  if (isNothing(bare(type)) && branches.length) type = makeNullable(T('Nothing'))
  const env = sc.s.env
  const conv = branches.map((b) => (v: unknown) => {
    if (v === null) return null
    if (bare(type).base === 'Variant' && !(v instanceof VariantValue)) return new VariantValue(v, b.type)
    return sameKind(b.type, type) ? v : castValue(v, b.type, type, env)
  })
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
  if (isStringType(y)) return isStringType(x) && !(x.base !== y.base && (x.base === 'FixedString' || y.base === 'FixedString'))
  if (isInt(y) || isFloat(y)) return isInt(x) || isFloat(x)
  if (isDate(y)) return isDate(x)
  // A different DateTime64 precision (or a DateTime next to a DateTime64) needs the exact conversion.
  if (isDateTime64(y)) return isDateTime64(x) && dt64Precision(x) === dt64Precision(y)
  if (isDateTime(y)) return isDateTime(x)
  return true
}

/** The aggregate a name resolves to, when this version's server has its base function. */
function serverAggregate(sc: Scope, name: string): ResolvedAgg | null {
  const agg = resolveAggregate(name)
  const v = sc.s.env.version
  // sumMap, minMap and maxMap come from the -Map combinator, which system.functions does not list.
  // nothingNull is the aggregate behind nothing(), which 23.3 does list: there the call is 63, not 46.
  const has = (n: string): boolean =>
    serverHasFunction(v, n) ||
    serverHasFunction(v, n.toLowerCase()) ||
    (/.Map$/.test(n) && has(n.slice(0, -3))) ||
    (n === 'nothingNull' && serverHasFunction(v, 'nothing'))
  return agg && has(agg.base) ? agg : null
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
  const paramExprs = (e.params ?? []).map((p) => compile(p, sc))
  const params = paramExprs.map((p) => evalConst(p))
  const paramTypes = paramExprs.map((p) => p.type)
  const name = e.name
  const agg = serverAggregate(sc, name)
  const argTypes = args.map((a) => removeLowCardinality(a.type))
  const lower = name.toLowerCase()
  if (lower === 'ntile') validateNtile(sc, args, spec)
  let ret: CHType
  if (['row_number', 'rank', 'dense_rank', 'ntile'].includes(lower)) ret = T('UInt64')
  else if (['percent_rank', 'cume_dist'].includes(lower)) ret = T('Float64')
  else if (['laginframe', 'leadinframe', 'first_value', 'last_value', 'nth_value', 'any', 'anylast'].includes(lower) && !agg?.combinators.length)
    ret = removeLowCardinality((args[0] as Compiled).type)
  else if (agg) ret = guarded(name, args.length, () => aggregateType(agg, argTypes, params, agg.combinators.length, sc.s.env, paramTypes))
  else throw new CHError(63, `Unknown aggregate function ${name}`)
  const slot: WindowSlot = {
    name,
    agg,
    args,
    argTypes,
    params,
    ret,
    partition: spec.partitionBy.map((p) => compile(p, sc)),
    order: spec.orderBy.map((o: OrderItem) => ({ c: compile(o.e, sc), desc: o.desc, nullsFirst: o.nullsFirst })),
    frame: spec.frame,
  }
  const f = slot.frame
  // A RANGE offset must be a positive number (24.x and later).
  if (f?.unit === 'RANGE' && sc.s.version.major >= 24)
    for (const b of [f.start, f.end]) if ('n' in b && !(Number.isFinite(b.n) && b.n > 0)) throw new CHError(36, 'RANGE OFFSET should be a positive number')
  // 23.x has no RANGE offsets over a Nullable ORDER BY key.
  if (f?.unit === 'RANGE' && [f.start, f.end].some((b) => 'n' in b) && slot.order.some((o) => hasNullable(o.c.type)) && !meetsMinVersion(sc.s.version, 24))
    throw new CHError(48, 'The RANGE OFFSET frame for a Nullable ORDER BY column is not implemented')
  // A RANGE offset compares one numeric ORDER BY key; strings and several keys are rejected.
  if (f?.unit === 'RANGE' && [f.start, f.end].some((b) => 'n' in b)) {
    if (slot.order.length !== 1) throw new CHError(36, `The RANGE OFFSET window frame requires exactly one ORDER BY column, ${slot.order.length} given`)
    const ot = bare((slot.order[0] as WindowSlot['order'][number]).c.type)
    if (!(isInt(ot) || isFloat(ot) || isDecimal(ot) || isTimeLike(ot)))
      throw new CHError(48, `The RANGE OFFSET frame for ${typeToString(ot)} ORDER BY column is not implemented`)
  }
  const id = sc.slots.length
  sc.slots.push(slot)
  return { type: ret, ev: (c) => c.win?.[id] }
}

/**
 * ntile's own checks: one constant positive bucket count, an ORDER BY, and no
 * frame other than the whole partition. 23.3 reported every failure as 36 and
 * accepted only an explicit whole-partition frame; 24.8 fixed both.
 */
function validateNtile(sc: Scope, args: Compiled[], spec: WindowSpec): void {
  const v24 = meetsMinVersion(sc.s.version, 24)
  if (args.length !== 1) throw new CHError(v24 ? 42 : 36, `Number of arguments for window function ntile doesn't match: passed ${args.length}`)
  const a = args[0] as Compiled
  if (!a.konst || !isInt(a.type) || !(toNumber(evalConst(a)) > 0))
    throw new CHError(36, 'Argument of window function ntile must be a constant positive integer')
  if (!spec.orderBy.length) throw new CHError(36, 'Window function ntile requires an ORDER BY clause')
  const f = spec.frame
  const whole = Boolean(f && f.start.kind === 'unbounded' && f.end.kind === 'unbounded')
  if (!(v24 ? !f || whole : whole)) throw new CHError(36, 'Window function ntile does not support this frame')
}

function compileAggregate(e: Expr & { k: 'fn' }, sc: Scope, agg: ResolvedAgg): Compiled {
  if (!sc.grouped) {
    throw new CHError(184, `Aggregate function ${exprName(e)} is found in WHERE or in another place where aggregates are not allowed`)
  }
  // 25.8 lists these names but has no aggregate behind them; they appear in 26.1.
  if (Number.parseInt(sc.s.env.version, 10) < 26 && AGG_UNCREATABLE_BEFORE_26.has(agg.base)) throw new CHError(63, `Unknown aggregate function ${e.name}`)
  const rowScope: Scope = { ...sc, grouped: false }
  const args = e.args.map((a) => compile(a, rowScope))
  const paramExprs = (e.params ?? []).map((p) => compile(p, sc))
  const params = paramExprs.map((p) => evalConst(p))
  const paramTypes = paramExprs.map((p) => p.type)
  let r = agg
  // count(DISTINCT a, b) is uniqExact(a, b) on the server.
  if (e.distinct)
    r = r.base === 'count' && !r.combinators.length ? (resolveAggregate('uniqExact') as ResolvedAgg) : { ...r, combinators: [...r.combinators, 'Distinct'] }
  const types = args.map((a) => removeLowCardinality(a.type))
  const ret = guarded(e.name, args.length, () => aggregateType(r, types, params, r.combinators.length, sc.s.env, paramTypes))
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
      let el = items.length
        ? supertype(
            items.map((x) => x.type),
            sc.s.version.major
          )
        : T('Nothing')
      // From 26 a mix with no common type becomes a Variant instead of an error.
      if (!el && sc.s.version.major >= 26) el = variantOf(items.map((x) => x.type))
      if (!el) throw new CHError(386, 'There is no supertype for array elements')
      // 23.x has no 128-bit supertype for a signed/unsigned 64-bit mix of literal types.
      if (sc.s.version.major < 24 && hasInt128(el) && !items.some((x) => hasWideInt(x.type))) throw new CHError(386, 'There is no supertype for array elements')
      // A literal array narrows a 128/256-bit element type when every value fits 64 bits.
      if (items.every((x) => x.konst) && !items.some((x) => hasWideInt(x.type)))
        el = narrowWide(
          el,
          items.map((x) => x.ev({ row: [] }))
        )
      const type: CHType = { base: 'Array', args: [el] }
      const env = sc.s.env
      const ev = (c: Ctx) =>
        items.map((x) => {
          const v = x.ev(c)
          // A Variant element keeps the alternative it came from: a Date and a UInt8 are both numbers.
          if (v !== null && el.base === 'Variant') {
            const src = bare(x.type)
            const alt = variantAlternatives(el).find((a) => typeToString(bare(a)) === typeToString(src)) ?? variantMatch(v, el)
            return alt ? new VariantValue(v, alt) : v
          }
          return v === null || sameKind(x.type, el) ? v : castValue(v, x.type, el, env)
        })
      return items.every((x) => x.konst) ? konst(type, ev({ row: [] })) : { type, ev }
    }
    case 'tuple': {
      if (!e.items.length && !sc.s.analyzer) throw new CHError(42, "Number of arguments for function tuple doesn't match: passed 0")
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
        // A LowCardinality scalar keeps its type: the recorded server does not wrap it in Nullable.
        const type = isLowCardinality(t) ? t : canBeNullable(stripLC(t)) ? makeNullable(t) : t
        const row = rel.rows[0]
        let value = row === undefined ? null : cols.length === 1 ? row[0] : row
        if (row === undefined && type === t) {
          // An empty result of a type that cannot be Nullable (Tuple, Array): an error before 26.x, the default after.
          // A NULL-only type is already Nullable, so it answers NULL in every version.
          if (!meetsMinVersion(sc.s.version, 26) && bare(t).base !== 'Nothing')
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
      let typeText = e.type
      // cast(x, expr): a constant string expression names the type, like a bare type name.
      if (e.typeExpr) {
        const te = compile(e.typeExpr, sc)
        const tv = te.konst ? te.ev({ row: [] }) : undefined
        if (typeof tv === 'string') typeText = tv
      }
      // Before 24.8 a trailing comma in the type text was a syntax error.
      if (!meetsMinVersion(sc.s.version, 24, 8) && /,\s*\)/.test(typeText)) throw new CHError(62, 'Syntax error: trailing comma in type')
      let to: CHType
      try {
        to = parseType(typeText)
      } catch (err) {
        if (err instanceof CHError) throw err
        throw new CHError(62, `Syntax error: ${String(err)}`)
      }
      // Types that take no parameters reject them, as the server's type factory does.
      const target = bare(to)
      if (target.args.length && NO_ARG_TYPES.has(target.base)) throw new CHError(378, `Data type ${target.base} cannot have arguments`)
      const env = sc.s.env
      // The type-level rejection does not wait for a value (materialize keeps the cast unfolded).
      checkDynamicTarget(x.type, to, env)
      const ev = (c: Ctx) => castValue(x.ev(c), x.type, to, env)
      return x.konst ? konst(to, ev({ row: [] })) : { type: to, ev }
    }
    case 'case': {
      // The old planner folds a literal condition of a searched CASE before typing it.
      if (!e.base && sc.s.version.major < 24) {
        let whens = e.whens
        while (whens.length) {
          const [w] = whens[0] as [Expr, Expr]
          if (w.k !== 'lit' || w.v === null) break
          if (w.v) return compile((whens[0] as [Expr, Expr])[1], sc)
          whens = whens.slice(1)
        }
        if (whens.length !== e.whens.length) return whens.length ? compile({ ...e, whens }, sc) : compile(e.else ?? { k: 'lit', v: null }, sc)
      }
      const base = e.base ? compile(e.base, sc) : null
      const whenArgs = e.whens.map(([w]) => compile(w, sc))
      const whens = base ? whenArgs.map((w) => compileScalar('equals', [base, w], sc)) : whenArgs
      const thens = e.whens.map(([, t]) => compile(t, sc))
      const els = e.else ? compile(e.else, sc) : konst(T('Nullable(Nothing)'), null)
      // 23.x and 24.x rewrite a CASE with a base to caseWithExpression, which needs constant
      // arguments (the ELSE may vary). 23.x folds a NULL argument.
      if (base && sc.s.version.major <= 24) {
        const old = sc.s.version.major < 24
        if ([...whenArgs, ...thens].some((c) => !c.konst && !(old && isNothing(c.type))))
          throw new CHError(44, 'Argument of function caseWithExpression must be constant')
      }
      // 23.x folds the implicit NULL default: the whole call is NULL, even when a branch matches.
      if (base && !e.else && sc.s.version.major < 24) return els
      // 23.x also folds an explicit NULL in any branch to NULL.
      if (base && sc.s.version.major < 24 && [...whenArgs, ...thens, els].some((c) => isNothing(c.type))) return konst(T('Nullable(Nothing)'), null)
      const result = compileIf(whens, [...thens, els], sc)
      // 23.x keeps a nullable base in the result type, and a NULL base gives NULL.
      if (base && sc.s.version.major < 24 && hasNullable(base.type)) {
        const b = base
        return {
          type: makeNullable(result.type),
          ev: (c) => {
            const v = b.ev(c)
            return v === null ? null : result.ev(c)
          },
        }
      }
      return result
    }
    case 'lambda':
      throw new CHError(1, 'Lambda function is allowed only as an argument of higher-order functions')
    case 'fn':
      return compileFn(e, sc)
  }
}

/** getMergeTreeSetting('name'): a server MergeTree setting, or UNKNOWN_SETTING. */
function compileGetMergeTreeSetting(e: Expr & { k: 'fn' }, sc: Scope): Compiled {
  if (e.params?.length) throw new CHError(309, 'Function getMergeTreeSetting is not parametric.')
  if (e.args.length !== 1) throw new CHError(42, `Number of arguments for function getMergeTreeSetting doesn't match: passed ${e.args.length}, should be 1`)
  const arg = e.args[0]
  if (arg?.k === 'lit' && arg.v === null) return konst(T('Nullable(Nothing)'), null)
  if (arg?.k !== 'lit' || typeof arg.v !== 'string')
    throw new CHError(43, 'The argument of function getMergeTreeSetting should be a constant string with the name of a setting')
  const row = profileFor(sc.s.env.version).mergeTreeSettings.find(([name]) => name === arg.v)
  if (!row) throw new CHError(115, `Unknown setting '${arg.v}'`)
  const [, value, type] = row
  if (/^Bool/.test(type)) return konst(T('Bool'), value === '1' || value === 'true')
  if (/^(Float|Seconds)/.test(type)) return konst(T('Float64'), Number(value))
  const t = /^'/.test(type) ? T('String') : (parseType(type.replace(/^auto\((.*)\)$/, '$1')) ?? T('String'))
  const text = value.replace(/^'(.*)'$/, '$1')
  return konst(t, isInt(t) ? Number(text) : isFloat(t) ? Number(text) : text)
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

/** Does an expression read any of these lambda parameters? Subqueries have their own scope. */
export function usesLambdaParam(e: Expr | undefined, names: Set<string>): boolean {
  if (!e) return false
  switch (e.k) {
    case 'id':
      return e.parts.length === 1 && names.has(e.parts[0] as string)
    case 'fn':
      return e.args.some((a) => usesLambdaParam(a, names))
    case 'lambda':
      return usesLambdaParam(e.body, names)
    case 'array':
    case 'tuple':
      return e.items.some((a) => usesLambdaParam(a, names))
    case 'cast':
      return usesLambdaParam(e.e, names) || usesLambdaParam(e.typeExpr, names)
    case 'case':
      return (
        usesLambdaParam(e.base, names) || e.whens.some(([a, b]) => usesLambdaParam(a, names) || usesLambdaParam(b, names)) || usesLambdaParam(e.else, names)
      )
    default:
      return false
  }
}

function compileFn(e: Expr & { k: 'fn' }, sc: Scope): Compiled {
  if (e.respectNulls) {
    // RESPECT NULLS (24.1+) picks the *_respect_nulls variant of any, anyLast, first_value and last_value;
    // every other function rejects it as not implemented.
    const r = resolveAggregate(e.name)
    if (!meetsMinVersion(sc.s.version, 24) || !r) throw new CHError(62, `Syntax error: RESPECT NULLS after ${e.name}`)
    const base = r.base
    if (!/^(any|anyLast|first_value|last_value)$/.test(base)) throw new CHError(48, `Function ${e.name} does not support RESPECT NULLS`)
    if (!e.over) {
      const mapped = base === 'first_value' ? 'any' : base === 'last_value' ? 'anyLast' : base
      e = { ...e, name: `${mapped}_respect_nulls${(r as ResolvedAgg).combinators.join('')}`, respectNulls: false }
    }
  }
  if (e.over) return compileWindow(e, sc)
  const name = e.name
  const lower = name.toLowerCase()
  // 24.8 marks runningDifference deprecated: every call fails, whatever its arguments.
  if ((lower === 'runningdifference' || lower === 'runningdifferencestartingwithfirstvalue') && meetsMinVersion(sc.s.version, 24, 8))
    throw new CHError(721, `Function ${name} is deprecated`)
  if (lower === 'arrayjoin') {
    const idx = sc.arrayJoins.get(e)
    if (idx !== undefined) {
      const type = (sc.cols[idx] as Col).type
      return { type, ev: (c) => c.row[idx] }
    }
    // Inside a lambda the server folds a constant arrayJoin before analysis (one element in
    // practice); an argument that depends on a lambda parameter is rejected with BAD_ARGUMENTS.
    if (sc.lambda) {
      const arg = e.args[0]
      if (!arg || e.args.length !== 1) throw new CHError(42, `Number of arguments for function arrayJoin doesn't match: passed ${e.args.length}`)
      if (usesLambdaParam(arg, new Set(sc.lambda.keys())))
        throw new CHError(36, 'Cannot use arrayJoin inside a higher-order function over an argument of the lambda')
      const a = compile(arg, sc)
      const el = isArray(a.type) ? inner(bare(a.type)) : a.type
      return {
        type: el,
        ev: (c) => {
          const v = a.ev(c)
          if (Array.isArray(v) && v.length === 1) return v[0]
          if (Array.isArray(v) && v.length === 0) return null
          throw new CHError(36, 'Cannot use arrayJoin inside a higher-order function: the array has more than one element')
        },
      }
    }
    throw new CHError(48, 'arrayJoin is only supported in SELECT, WHERE and GROUP BY of a query')
  }
  if (lower === 'if' && e.args.length === 3) {
    const [cond, then, els] = e.args as [Expr, Expr, Expr]
    const cc = compile(cond, sc)
    const cv = cc.konst ? evalConst(cc) : null
    // A constant condition analyzes only the chosen branch: the other one may not even exist.
    // A NULL condition is not constant here: the result is the branches' common type.
    if (cc.konst && cv !== null) {
      const chosen = truthy(cv) ? 1 : 2
      const picked = compile(chosen === 1 ? then : els, sc)
      // Before 24 the old planner folds the whole call, name included. Only a subquery condition
      // is folded by name: a constant function call keeps its if() name.
      if (Number.parseInt(sc.s.env.version, 10) < 24) {
        if (cond.k === 'subq') noteFoldedIf(e, chosen === 1 ? then : els)
        return picked
      }
      let other: Compiled | null = null
      try {
        other = compile(chosen === 1 ? els : then, sc)
      } catch {}
      if (!other) {
        noteFoldedIf(e, chosen === 1 ? then : els)
        return picked
      }
      const branches = chosen === 1 ? [picked, other] : [other, picked]
      return compileIf([cc], branches, sc)
    }
    return compileIf([cc], [compile(then, sc), compile(els, sc)], sc)
  }
  if (lower === 'multiif') {
    if (e.args.length < 3 || e.args.length % 2 === 0) throw new CHError(42, `Invalid number of arguments for function ${name}`)
    // The old planner folds a literal condition and analyzes only the chosen branch.
    if (Number.parseInt(sc.s.env.version, 10) < 24) {
      let rest = e.args
      while (rest.length >= 3) {
        const c = rest[0]
        if (c?.k !== 'lit') break
        // A NULL condition is false: the old planner drops that branch and keeps folding.
        if (c.v === null) {
          rest = rest.slice(2)
          continue
        }
        if (c.v) return compile(rest[1] as Expr, sc)
        rest = rest.slice(2)
      }
      if (rest.length === 1) return compile(rest[0] as Expr, sc)
      if (rest !== e.args) return compile({ ...e, args: rest }, sc)
    }
    const a = e.args.map((x) => compile(x, sc))
    const conds = a.filter((_, i) => i % 2 === 0 && i < a.length - 1)
    const branches = a.filter((_, i) => i % 2 === 1 || i === a.length - 1)
    return compileIf(conds, branches, sc)
  }
  if (name === 'getSetting') return compileGetSetting(e, sc)
  if (name === 'getMergeTreeSetting' && serverHasFunction(sc.s.env.version, name)) return compileGetMergeTreeSetting(e, sc)
  if (name === 'finalizeAggregation' && serverHasFunction(sc.s.env.version, name)) {
    const [a, extra] = e.args.map((x) => compile(x, sc))
    const st = a && !extra ? stateOf(a.type) : null
    if (!a || extra) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${e.args.length}, should be 1`)
    // finalizeAggregation(NULL) is NULL, not a type error.
    if (isNothing(a.type)) return konst(T('Nullable(Nothing)'), null)
    if (!st) throw new CHError(43, `Argument for function ${name} must have type AggregateFunction - state of aggregate function.`)
    const env = sc.s.env
    // An AggregateFunction type naming a function the server does not have fails at CAST.
    if (!serverAggregate(sc, st.name)) throw new CHError(63, `Aggregate function ${st.name} is not found`)
    const type = aggregateType(st.r, st.args, st.params, st.r.combinators.length, env)
    return {
      type,
      ev: (c) => {
        const state = (a as Compiled).ev(c)
        // A topK state read from bytes already holds its counters: use them, don't recount.
        if (state instanceof AggState && state.counters && /^(topK|approx_top)/i.test(st.name)) return finalizeTopKState(state.counters, st, env)
        return runAggregate(st.r, stateRows(state), st.params, st.args, type, env)
      },
    }
  }
  if (name === 'bitmapBuild' && serverHasFunction(sc.s.env.version, name)) {
    const args = e.args.map((x) => compile(x, sc))
    if (args.length !== 1) throw new CHError(42, `Number of arguments for function bitmapBuild doesn't match: passed ${args.length}, should be 1`)
    // A NULL argument answers NULL, as any scalar function does.
    if (isNothing((args[0] as Compiled).type)) return konst(T('Nullable(Nothing)'), null)
    const t = bare((args[0] as Compiled).type)
    const el = isArray(t) ? inner(t) : null
    if (!el || hasNullable(el) || !/^(U?Int(8|16|32|64))$/.test(bare(el).base))
      throw new CHError(43, `Unexpected type ${typeToString((args[0] as Compiled).type)} of argument of function bitmapBuild`)
    const type: CHType = { base: 'AggregateFunction', args: [{ lit: 'groupBitmap' }, el] }
    return { type, ev: (c) => bitmapBuildState((args[0] as Compiled).ev(c) as unknown[], el) }
  }
  if (name === 'and' || name === 'or') return compileLogical(e, sc, name)
  const inKind = IN_FAMILY[name.toLowerCase()]
  if (inKind) return compileIn(e, sc, inKind[0], inKind[1])
  if (name === 'exists' && e.args[0]?.k === 'subq') {
    const rel = sc.run(e.args[0].q, sc.ctes)
    return konst(U8, rel.rows.length ? 1 : 0)
  }
  const ho = compileHigherOrder(e, sc)
  if (ho) return ho
  if (!lookupFunction(name) && resolveAggregate(name)) {
    const agg = serverAggregate(sc, name)
    if (!agg) throw unknownFunction(sc.s, name, exprName(e))
    return compileAggregate(e, sc, agg)
  }
  const scalarArgs = e.args.map((a) => compile(a, sc))
  // From 24.x locate follows MySQL's (needle, haystack) order; position stays (haystack, needle).
  // The column name keeps the written call, so swap the compiled arguments, not the AST.
  if (lower === 'locate' && scalarArgs.length >= 2 && meetsMinVersion(sc.s.version, 24))
    scalarArgs.splice(0, 2, scalarArgs[1] as Compiled, scalarArgs[0] as Compiled)
  return compileScalar(name, scalarArgs, sc, exprName(e))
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
