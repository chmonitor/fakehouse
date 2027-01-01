import { CHError } from '../errors'
import type { Expr, Join, OrderItem, Query, Select, TableRef } from '../sql/ast'
import { parse } from '../sql/parser'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  inner,
  isArray,
  isDate,
  isDecimal,
  isFloat,
  isInt,
  isMap,
  isTimeLike,
  isTuple,
  isUnsigned,
  parseType,
  supertype,
  T,
  tupleElements,
  typeToString,
} from '../types'
import { meetsMinVersion } from '../versions'
import { resolveAggregate, runAggregate } from './aggregates'
import {
  type Col,
  type Compiled,
  type Ctx,
  castValue,
  compile,
  evalConst,
  hasAggregate,
  type Relation,
  ROW_ENV,
  type Scope,
  type Session,
  type TaggedRow,
  usesLambdaParam,
  type WindowSlot,
} from './compile'
import { lookupFunction } from './functions'
import { exprName, exprNameInlined } from './naming'
import { compareValues, DAY, rowKey, toNumber, truthy } from './values'

const ONE: Relation = { cols: [{ name: 'dummy', type: T('UInt8'), quals: ['one', 'system.one'] }], rows: [[0]] }

export function executeQuery(q: Query, s: Session, ctes = new Map<string, Query>()): Relation {
  // The first SELECT's WITH clause applies to every part of a UNION.
  const head = q.selects[0] as Select
  let shared = ctes
  let session = s
  if (q.selects.length > 1) {
    shared = new Map(ctes)
    for (const c of head.ctes) shared.set(c.name, c.q)
    session = withAliasesOf(head, s)
  }
  const parts = q.selects.map((sel, i) => executeSelect(sel, i === 0 ? s : session, shared))
  if (parts.length === 1) return parts[0] as Relation
  const first = parts[0] as Relation
  for (const p of parts) {
    if (p.cols.length !== first.cols.length) {
      // UNION ALL reports its own structure mismatch code.
      const code = q.modes.every((m) => m === 'ALL') ? 258 : 49
      throw new CHError(code, `Different number of columns in UNION elements: ${first.cols.length} and ${p.cols.length}`)
    }
  }
  const cols = first.cols.map((c, i) => ({
    name: c.name,
    type: supertype(parts.map((p) => (p.cols[i] as Col).type)) ?? c.type,
    quals: [],
  }))
  let rows: unknown[][] = []
  parts.forEach((p, i) => {
    const mode = q.modes[i - 1] ?? 'ALL'
    if (mode === 'ALL' || mode === 'DISTINCT') rows = rows.concat(p.rows)
    else {
      // INTERSECT / EXCEPT: count the right side's rows; the ALL forms spend one count per kept or dropped row.
      const left = mode.startsWith('INTERSECT')
      const all = mode.endsWith('ALL')
      const count = new Map<string, number>()
      for (const r of p.rows) count.set(rowKey(r), (count.get(rowKey(r)) ?? 0) + 1)
      rows = rows.filter((r) => {
        const k = rowKey(r)
        const n = count.get(k) ?? 0
        if (all && n) count.set(k, n - 1)
        return left ? n > 0 : all ? n === 0 : n === 0
      })
    }
    if (i > 0 && mode !== 'ALL' && !mode.endsWith('ALL')) {
      const seen = new Set<string>()
      rows = rows.filter((r) => {
        const k = rowKey(r)
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
    }
  })
  return { cols, rows }
}

/** The session seen by queries nested in `sel`: its WITH aliases join the enclosing ones. */
function withAliasesOf(sel: Select, s: Session): Session {
  const own = sel.with.filter((e) => e.alias)
  if (!own.length) return s
  const merged = new Map(s.withAliases ?? [])
  for (const e of own) merged.set(e.alias as string, { ...e, alias: undefined } as Expr)
  return { ...s, withAliases: merged }
}

function collectAliases(exprs: (Expr | undefined)[], out: Map<string, Expr>): void {
  const walk = (e: Expr | undefined, top: boolean) => {
    if (!e) return
    if (e.alias && !out.has(e.alias)) out.set(e.alias, { ...e, alias: undefined } as Expr)
    void top
    switch (e.k) {
      case 'fn':
        for (const a of e.args) walk(a, false)
        break
      case 'array':
      case 'tuple':
        for (const a of e.items) walk(a, false)
        break
      case 'cast':
        walk(e.e, false)
        walk(e.typeExpr, false)
        break
      case 'case':
        walk(e.base, false)
        e.whens.forEach(([a, b]) => {
          walk(a, false)
          walk(b, false)
        })
        walk(e.else, false)
        break
      default:
        break
    }
  }
  for (const e of exprs) walk(e, true)
}

/**
 * Find arrayJoin() calls outside subqueries and aggregates. A lambda body is walked too:
 * the server lifts an arrayJoin that does not depend on the lambda's parameters out of it,
 * which is why one over an empty array drops the whole row.
 */
function findArrayJoins(
  e: Expr | undefined,
  out: Expr[],
  aliases: Map<string, Expr>,
  seen = new Set<string>(),
  canonical?: Map<string, Expr>,
  bound = new Set<string>()
): void {
  if (!e) return
  if (e.k === 'fn') {
    if (e.name.toLowerCase() === 'arrayjoin' && !out.includes(e) && !usesLambdaParam(e.args[0], bound)) out.push(e)
    for (const a of e.args) findArrayJoins(a, out, aliases, seen, canonical, bound)
  } else if (e.k === 'lambda') {
    findArrayJoins(e.body, out, aliases, seen, canonical, new Set([...bound, ...e.params]))
  } else if (e.k === 'id' && e.parts.length === 1 && aliases.has(e.parts[0] as string) && !seen.has(e.parts[0] as string)) {
    seen.add(e.parts[0] as string)
    // Follow the SELECT-list expression itself, so an alias and its expansion share one node.
    findArrayJoins(canonical?.get(e.parts[0] as string) ?? aliases.get(e.parts[0] as string), out, aliases, seen, canonical, bound)
  } else if (e.k === 'array' || e.k === 'tuple') {
    for (const a of e.items) findArrayJoins(a, out, aliases, seen, canonical, bound)
  } else if (e.k === 'cast') findArrayJoins(e.e, out, aliases, seen, canonical, bound)
  else if (e.k === 'case') {
    findArrayJoins(e.base, out, aliases, seen, canonical, bound)
    e.whens.forEach(([a, b]) => {
      findArrayJoins(a, out, aliases, seen, canonical, bound)
      findArrayJoins(b, out, aliases, seen, canonical, bound)
    })
    findArrayJoins(e.else, out, aliases, seen, canonical, bound)
  }
}

/**
 * Split the arrayJoin() calls of a SELECT list: ones inside an aggregate run per input row,
 * the others run once per result row, after GROUP BY.
 */
function splitSelectArrayJoins(
  e: Expr | undefined,
  pre: Expr[],
  post: Expr[],
  aliases: Map<string, Expr>,
  seen = new Set<string>(),
  canonical?: Map<string, Expr>
): void {
  if (!e) return
  if (e.k === 'fn') {
    const agg =
      !e.over && !lookupFunction(e.name) && !/^(if|multiIf|and|or|in|notIn|globalIn|globalNotIn|arrayJoin|exists)$/i.test(e.name) && resolveAggregate(e.name)
    if (agg) {
      findArrayJoins(e, pre, aliases, new Set(), canonical)
      return
    }
    // A nested arrayJoin inside another one's argument is part of its expansion.
    if (e.name.toLowerCase() === 'arrayjoin') {
      if (!post.includes(e)) post.push(e)
      return
    }
    for (const a of e.args) splitSelectArrayJoins(a, pre, post, aliases, seen, canonical)
  } else if (e.k === 'id' && e.parts.length === 1 && aliases.has(e.parts[0] as string) && !seen.has(e.parts[0] as string)) {
    seen.add(e.parts[0] as string)
    splitSelectArrayJoins(canonical?.get(e.parts[0] as string) ?? aliases.get(e.parts[0] as string), pre, post, aliases, seen, canonical)
  } else if (e.k === 'array' || e.k === 'tuple') {
    for (const a of e.items) splitSelectArrayJoins(a, pre, post, aliases, seen, canonical)
  } else if (e.k === 'cast') splitSelectArrayJoins(e.e, pre, post, aliases, seen, canonical)
  else if (e.k === 'case') {
    splitSelectArrayJoins(e.base, pre, post, aliases, seen, canonical)
    e.whens.forEach(([a, b]) => {
      splitSelectArrayJoins(a, pre, post, aliases, seen, canonical)
      splitSelectArrayJoins(b, pre, post, aliases, seen, canonical)
    })
    splitSelectArrayJoins(e.else, pre, post, aliases, seen, canonical)
  }
}

function scopeFor(s: Session, cols: Col[], aliases: Map<string, Expr>, ctes: Map<string, Query>, sel: Select | null): Scope {
  return {
    s,
    cols,
    aliases,
    expanding: new Set(),
    grouped: false,
    ctes,
    windows: sel?.windows ?? {},
    slots: [],
    arrayJoins: new Map(),
    run: (q, c) => executeQuery(q, s, c),
  }
}

function limitHint(sel: Select): number | undefined {
  if (sel.where || sel.groupBy || sel.orderBy || sel.prewhere || !sel.limit || sel.limit.k !== 'lit') return undefined
  const off = sel.offset?.k === 'lit' ? toNumber(sel.offset.v) : 0
  return toNumber(sel.limit.v) + off
}

export function resolveTable(ref: TableRef, s: Session, ctes: Map<string, Query>, hint?: number): Relation {
  const requal = (rel: Relation, quals: string[]): Relation => ({ rows: rel.rows, cols: rel.cols.map((c) => ({ ...c, quals })) })
  switch (ref.k) {
    case 'subq': {
      const rel = executeQuery(ref.q, s, ctes)
      return requal(rel, ref.alias ? [ref.alias] : [])
    }
    case 'table': {
      if (!ref.db && ctes.has(ref.name)) {
        const rel = executeQuery(ctes.get(ref.name) as Query, s, ctes)
        return requal(rel, [ref.name, ...(ref.alias ? [ref.alias] : [])])
      }
      const db = ref.db ?? s.database ?? 'default'
      const rel = s.catalog.table(db, ref.name, s, hint)
      return requal(rel, [ref.name, `${db}.${ref.name}`, ...(ref.alias ? [ref.alias] : [])])
    }
    case 'func':
      return requal(tableFunction(ref, s, ctes, hint), [ref.name, ...(ref.alias ? [ref.alias] : [])])
  }
}

function constArg(e: Expr | undefined, s: Session): string {
  if (!e) throw new CHError(42, 'Table function requires more arguments')
  if (e.k === 'star') {
    // 24.8 reads the asterisk as the constant zero; the other versions reject it.
    if (s.version.major === 24) return '0'
    throw new CHError(36, 'Illegal type of argument of table function')
  }
  if (e.k === 'id') return e.parts.join('.')
  const sc = scopeFor(s, [], new Map(), new Map(), null)
  return String(evalConst(compile(e, sc)))
}

function tableFunction(ref: TableRef & { k: 'func' }, s: Session, ctes: Map<string, Query>, hint?: number): Relation {
  const name = ref.name
  const args = ref.args
  switch (name.toLowerCase()) {
    case 'numbers':
    case 'numbers_mt': {
      // 23.3 needs at least one argument and takes at most two; the empty and stepped forms came in 24.
      const old = s.version.major < 24
      if (old && (args.length === 0 || args.length > 2)) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${args.length}`)
      // 24.8 drops an asterisk argument instead of rejecting it.
      const a = (s.version.major === 24 ? args.filter((x) => x.k !== 'star') : args).map((x) => toNumber(constArg(x, s)))
      const start = a.length > 1 ? (a[0] as number) : 0
      const count = a.length > 1 ? a[1] : a[0]
      const step = a.length > 2 ? (a[2] as number) : 1
      // A zero step is an arity error in 23.3 and bad arguments from 24 on.
      if (!step) throw new CHError(old ? 42 : 36, 'Third argument of function numbers must not be zero')
      // numbers() with no arguments is unbounded; LIMIT is what bounds it. With a step the count
      // spans the range [start, start+count), so it yields count/step rows.
      const rows = a.length > 2 ? Math.ceil((count ?? 0) / step) : (count ?? hint ?? 1_000_000)
      const n = Math.min(rows, 1_000_000)
      return { cols: [{ name: 'number', type: T('UInt64'), quals: [] }], rows: Array.from({ length: n }, (_, i) => [start + i * step]) }
    }
    case 'zeros':
    case 'zeros_mt': {
      if (s.version.major < 24 && args.length === 0) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
      const count = args.length ? toNumber(constArg(args[0], s)) : undefined
      const n = Math.min(count ?? hint ?? 1_000_000, 1_000_000)
      return { cols: [{ name: 'zero', type: T('UInt8'), quals: [] }], rows: Array.from({ length: n }, () => [0]) }
    }
    case 'merge': {
      const db = constArg(args[0], s)
      const re = new RegExp(constArg(args[1], s))
      const names = s.catalog
        .tableNames(db, s)
        .filter((t) => re.test(t))
        .sort()
      if (!names.length) {
        if (!s.analyzer)
          throw new CHError(
            36,
            `Error while executing table function merge. Either there is no database, which matches regular expression \`${db}\`, or there are no tables in database matches \`${db}\`, which fit tables expression: ${constArg(args[1], s)}`
          )
        throw new CHError(60, `Unknown table expression identifier 'merge(${db}, ${constArg(args[1], s)})'`)
      }
      const first = s.catalog.table(db, names[0] as string, s, hint)
      const rows = names.flatMap((t) => {
        const rel = t === names[0] ? first : s.catalog.table(db, t, s, hint)
        const at = new Map(rel.cols.map((x, j) => [x.name, j]))
        const pick = first.cols.map((c) => at.get(c.name) ?? -1)
        return rel.rows.map((r) => {
          const out = first.cols.map((c, i) => {
            const j = pick[i] as number
            return j >= 0 ? r[j] : defaultValue(c.type)
          })
          out.push(t)
          return out
        })
      })
      return { cols: [...first.cols, { name: '_table', type: T('LowCardinality(String)'), quals: [] }], rows }
    }
    case 'clusterallreplicas':
    case 'cluster':
    case 'remote':
    case 'remotesecure': {
      const cluster = name.toLowerCase().startsWith('remote') ? '__remote__' : constArg(args[0], s)
      const target = args[1]
      const inner2 = (sx: Session): Relation => {
        if (target?.k === 'fn' && target.name.toLowerCase() === 'view' && target.args[0]?.k === 'subq') return executeQuery(target.args[0].q, sx, ctes)
        if (target?.k === 'fn') return tableFunction({ k: 'func', name: target.name, args: target.args }, sx, ctes, hint)
        if (args.length >= 3) return sx.catalog.table(constArg(args[1], sx), constArg(args[2], sx), sx, hint)
        const full = constArg(target, sx)
        const [db, table] = full.includes('.') ? full.split('.') : ['default', full]
        return sx.catalog.table(db as string, table as string, sx, hint)
      }
      return s.catalog.fanOut(cluster, s, inner2)
    }
    case 'view':
      if (args[0]?.k === 'subq') return executeQuery(args[0].q, s, ctes)
      throw new CHError(36, 'view requires a subquery')
    case 'values':
      return valuesTable(args, s)
    case 'url':
    case 'file':
    case 's3':
    case 'mysql':
    case 'postgresql':
    case 'generaterandom':
      throw new CHError(48, `Table function ${name} is not supported by fakehouse (demo mock, no outbound calls)`)
    default:
      throw new CHError(46, `Unknown table function ${name}`)
  }
}

/** `name Type` and `name ALIAS expr` items of a values() structure; null when the text is not one. */
function parseStructure(text: string): { name: string; type?: CHType; alias?: Expr }[] | null {
  const parts: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i <= text.length; i++) {
    const c = text[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if ((c === ',' && depth === 0) || i === text.length) {
      parts.push(text.slice(from, i))
      from = i + 1
    }
  }
  const out = []
  for (const p of parts) {
    const m = /^\s*(`[^`]+`|"[^"]+"|\w+)\s+(.+?)\s*$/s.exec(p)
    if (!m) return null
    const name = (m[1] as string).replace(/^[`"]|[`"]$/g, '')
    const alias = /^ALIAS\s+(.+)$/is.exec(m[2] as string)
    if (alias) out.push({ name, alias: (parse(`SELECT ${alias[1]}`).query.selects[0] as Select).columns[0] as Expr })
    else {
      try {
        out.push({ name, type: parseType(m[2] as string) })
      } catch {
        return null
      }
    }
  }
  return out
}

/** values('a UInt8, b String', (1, 'x'), ...), or values((1, 'x'), ...) with columns c1, c2... typed from the literals. */
function valuesTable(args: Expr[], s: Session): Relation {
  const sc = scopeFor(s, [], new Map(), new Map(), null)
  const head = args[0]
  const struct = head?.k === 'lit' && typeof head.v === 'string' && args.length > 1 ? parseStructure(head.v) : null
  const items = (struct ? args.slice(1) : args).map((a) => compile(a, sc))
  if (!items.length) throw new CHError(42, 'Table function values requires at least 1 argument')
  const stored = struct?.filter((c) => c.type) ?? []
  // Each argument is one row: a tuple when there are several columns.
  const tupled = struct ? stored.length > 1 : items.every((x) => isTuple(x.type))
  const width = struct ? stored.length : tupled ? tupleElements(bare(items[0]?.type as CHType)).length : 1
  const fields = items.map((x) => {
    if (!tupled) return { types: [x.type], vals: [evalConst(x)] }
    if (!isTuple(x.type) || tupleElements(bare(x.type)).length !== width)
      throw new CHError(36, `Expected ${width} columns in a row of table function values, got ${typeToString(x.type)}`)
    return { types: tupleElements(bare(x.type)).map((e) => e.type), vals: evalConst(x) as unknown[] }
  })
  const types = struct
    ? stored.map((c) => c.type as CHType)
    : Array.from({ length: width }, (_, j) => {
        const t = supertype(fields.map((f) => f.types[j] as CHType))
        if (!t) throw new CHError(386, 'There is no supertype for the values of table function values')
        return t
      })
  const rows = fields.map((f) =>
    f.vals.map((v, j) => {
      const to = types[j] as CHType
      const b = bare(to)
      // Like the server's field conversion, a decimal that does not fit is an error rather than a wrapped value.
      if (v !== null && b.base === 'Decimal' && Math.abs(toNumber(v)) >= 10 ** (Number((b.args[0] as { lit: string }).lit) - decimalScale(b)))
        throw new CHError(69, `Decimal value ${String(v)} is out of range for ${typeToString(to)}`)
      return castValue(v, f.types[j] as CHType, to, s.env)
    })
  )
  const cols: Col[] = types.map((type, j) => ({ name: struct ? (stored[j]?.name as string) : `c${j + 1}`, type, quals: [] }))
  for (const c of struct ?? []) {
    if (!c.alias) continue
    const e = compile(c.alias, scopeFor(s, cols.slice(0, types.length), new Map(), new Map(), null))
    cols.push({ name: c.name, type: e.type, quals: [], hidden: true })
    for (const r of rows) r.push(e.ev({ row: r }))
  }
  return { cols, rows }
}

function doJoin(left: Relation, j: Join, s: Session, ctes: Map<string, Query>): Relation {
  const right = resolveTable(j.table, s, ctes)
  // An outer join fills unmatched rows with defaults, so a joined column is not
  // constant even when the subquery that made it was.
  const cols = [...left.cols, ...right.cols].map(({ konst, ...c }) => ({ ...c, constExpr: Boolean(konst) || c.constExpr }))
  if (j.kind === 'COMMA' || j.kind === 'CROSS') {
    return { cols, rows: left.rows.flatMap((l) => right.rows.map((r) => [...l, ...r])) }
  }
  let match: (l: unknown[], r: unknown[]) => boolean
  let pairs: (readonly [number, number])[] = []
  let asofCol = -1
  const allRight = right.rows.map((_, i) => i)
  let candidates: (l: unknown[]) => readonly number[] = () => allRight
  if (j.using) {
    pairs = j.using.map((u) => [left.cols.findIndex((c) => c.name === u), right.cols.findIndex((c) => c.name === u)] as const)
    for (const [a, b] of pairs) if (a < 0 || b < 0) throw new CHError(47, 'Unknown identifier in USING clause')
    if (j.strictness === 'ASOF') {
      // The last USING column is the inequality (left >= right); the rest must be equal.
      asofCol = (pairs[pairs.length - 1] as readonly [number, number])[1]
      const first = pairs[pairs.length - 1] as readonly [number, number]
      const lt = (left.cols[first[0]] as { type: CHType }).type
      const rt = (right.cols[first[1]] as { type: CHType }).type
      const ok = (t: CHType) => isInt(t) || isFloat(t) || isDecimal(t) || isTimeLike(t)
      if (!ok(lt) || !ok(rt)) throw new CHError(169, `ASOF join over ${typeToString(lt)} and ${typeToString(rt)} is not supported`)
      const eq = pairs.slice(0, -1)
      match = (l, r) => eq.every(([a, b]) => compareValues(l[a], r[b]) === 0) && compareValues(l[first[0]], r[first[1]]) >= 0
    } else match = (l, r) => pairs.every(([a, b]) => l[a] !== null && r[b] !== null && compareValues(l[a], r[b]) === 0)
  } else if (j.on) {
    // A non-equi INNER join is accepted from 25.8; other join kinds only from 26.x.
    const ok = j.kind === 'INNER' ? meetsMinVersion(s.version, 25, 8) : meetsMinVersion(s.version, 26)
    if (!ok) checkEquiJoin(j.on, left, right, s, ctes)
    const sc = scopeFor(s, cols, new Map(), ctes, null)
    const cond = compile(j.on, sc)
    match = (l, r) => truthy(cond.ev({ row: [...l, ...r] }))
    const keys = equiKeys(j.on, left, right, s, ctes)
    if (keys) {
      // Hash the equalities so each left row meets only right rows with equal keys; match() still checks the whole ON.
      const keyOf = (ks: Compiled[], row: unknown[]) => rowKey(ks.map((k) => joinKey(k.ev({ row }))))
      const index = new Map<string, number[]>()
      right.rows.forEach((r, i) => {
        const k = keyOf(keys.right, r)
        const list = index.get(k)
        if (list) list.push(i)
        else index.set(k, [i])
      })
      candidates = (l) => index.get(keyOf(keys.left, l)) ?? []
    }
  } else match = () => true
  const leftDefaults = left.cols.map((c) => defaultValue(c.type))
  const rightDefaults = right.cols.map((c) => defaultValue(c.type))
  const rows: unknown[][] = []
  const rightUsed = new Set<number>()
  const strict = j.strictness
  const rightAny = j.kind === 'RIGHT' && strict === 'ANY'
  if (rightAny) {
    // ANY over a RIGHT join keeps at most one left row per right row.
    for (const r of right.rows) {
      const l = left.rows.find((l) => match(l, r))
      if (l) rows.push([...l, ...r])
      else {
        const row = [...leftDefaults, ...r]
        for (const [a, b] of pairs) row[a] = r[b]
        rows.push(row)
      }
    }
  } else
    for (const l of left.rows) {
      let hit = false
      if (strict === 'ASOF') {
        // Keep only the closest right row at or before the left one.
        let best = -1
        for (const ri of candidates(l)) {
          const r = right.rows[ri] as unknown[]
          if (!match(l, r)) continue
          if (best < 0 || compareValues(r[asofCol], (right.rows[best] as unknown[])[asofCol]) > 0) best = ri
        }
        if (best >= 0) {
          hit = true
          rightUsed.add(best)
          rows.push([...l, ...(right.rows[best] as unknown[])])
        }
        if (!hit && (j.kind === 'LEFT' || j.kind === 'FULL')) rows.push([...l, ...rightDefaults])
        continue
      }
      for (const ri of candidates(l)) {
        const r = right.rows[ri] as unknown[]
        if (!match(l, r)) continue
        hit = true
        rightUsed.add(ri)
        if (strict === 'ANTI') break
        if (strict === 'SEMI') {
          rows.push([...l, ...r])
          break
        }
        rows.push([...l, ...r])
        if (strict === 'ANY') break
      }
      if (!hit && (j.kind === 'LEFT' || j.kind === 'FULL') && strict !== 'SEMI') rows.push([...l, ...rightDefaults])
      if (!hit && strict === 'ANTI' && j.kind !== 'RIGHT') rows.push([...l, ...rightDefaults])
    }
  if (!rightAny && (j.kind === 'RIGHT' || j.kind === 'FULL')) {
    right.rows.forEach((r, i) => {
      if (!rightUsed.has(i)) {
        const row = [...leftDefaults, ...r]
        // A right-only row still has its USING key.
        for (const [a, b] of pairs) row[a] = r[b]
        rows.push(row)
      }
    })
  }
  if (j.using) {
    // USING columns appear once, from the left side; the analyzer gives them the common type.
    for (const [a, b] of pairs) {
      const lc = cols[a] as Col
      // The merged key stays addressable from both sides (b.* lists it as b.k).
      const quals = [...new Set([...lc.quals, ...(right.cols[b] as Col).quals])]
      cols[a] = s.analyzer
        ? { ...lc, type: supertype([lc.type, (right.cols[b] as Col).type]) ?? lc.type, quals, constExpr: lc.constExpr }
        : { ...lc, quals, constExpr: lc.constExpr }
    }
    const drop = new Set(j.using.map((u) => left.cols.length + right.cols.findIndex((c) => c.name === u)))
    const keep = cols.map((_, i) => i).filter((i) => !drop.has(i))
    return { cols: keep.map((i) => cols[i] as Col), rows: rows.map((r) => keep.map((i) => r[i])) }
  }
  return { cols, rows }
}

/** Numbers of any width compare equal by value; keys only narrow the candidates, so collisions are harmless. */
function joinKey(v: unknown): unknown {
  return typeof v === 'bigint' || typeof v === 'boolean' ? Number(v) : v
}

function keyFamily(t: CHType): string {
  const b = typeToString(bare(t))
  return /^(U?Int\d+|Float\d+|Bool)$/.test(b) ? 'number' : b
}

/**
 * The `left = right` equalities of a JOIN ON, each side compiled against its own
 * table. Only keys that resolve to exactly one side and share a type family
 * are used, so a hash lookup never misses a pair the full condition accepts.
 */
function equiKeys(on: Expr, left: Relation, right: Relation, s: Session, ctes: Map<string, Query>): { left: Compiled[]; right: Compiled[] } | null {
  const on1 = (e: Expr, rel: Relation): Compiled | null => {
    try {
      return compile(e, scopeFor(s, rel.cols, new Map(), ctes, null))
    } catch {
      return null
    }
  }
  const conjuncts: Expr[] = []
  const split = (e: Expr) => (e.k === 'fn' && e.name.toLowerCase() === 'and' ? e.args.forEach(split) : conjuncts.push(e))
  split(on)
  const out = { left: [] as Compiled[], right: [] as Compiled[] }
  for (const c of conjuncts) {
    if (c.k !== 'fn' || c.name !== 'equals' || c.args.length !== 2) continue
    for (const [a, b] of [c.args, [...c.args].reverse()] as Expr[][]) {
      const la = on1(a as Expr, left)
      const rb = on1(b as Expr, right)
      if (!la || !rb || on1(a as Expr, right) || on1(b as Expr, left) || keyFamily(la.type) !== keyFamily(rb.type)) continue
      out.left.push(la)
      out.right.push(rb)
      break
    }
  }
  return out.left.length ? out : null
}

/**
 * Before 25.8, JOIN ON had to be equalities between the two sides, plus
 * conditions on one side only; anything else is error 403.
 */
function checkEquiJoin(on: Expr, left: Relation, right: Relation, s: Session, ctes: Map<string, Query>): void {
  const side = (e: Expr): 'left' | 'right' | 'both' => {
    for (const [name, rel] of [
      ['left', left],
      ['right', right],
    ] as const) {
      try {
        compile(e, scopeFor(s, rel.cols, new Map(), ctes, null))
        return name
      } catch {}
    }
    return 'both'
  }
  let keys = 0
  const walk = (c: Expr) => {
    if (c.k === 'fn' && /^(and|or)$/i.test(c.name)) {
      c.args.forEach((x) => {
        walk(x as Expr)
      })
      return
    }
    if (side(c) !== 'both') return
    if (c.k === 'fn' && c.name === 'equals' && c.args.length === 2) {
      const [a, b] = c.args.map((x) => side(x as Expr))
      if ((a === 'left' && b === 'right') || (a === 'right' && b === 'left')) keys++
    }
  }
  walk(on)
  if (!keys) throw new CHError(403, 'Cannot determine join keys in JOIN ON section')
}

function arrayJoin(rel: Relation, items: Expr[], left: boolean, s: Session, aliases: Map<string, Expr>, ctes: Map<string, Query>): Relation {
  const sc = scopeFor(s, rel.cols, aliases, ctes, null)
  const comp = items.map((e) => compile(e, sc))
  const cols = [...rel.cols]
  const targets: number[] = []
  comp.forEach((c, i) => {
    const e = items[i] as Expr
    const t = bare(c.type)
    const elType = isArray(t) ? inner(t) : isMap(t) ? ({ base: 'Tuple', args: [inner(t, 0), inner(t, 1)] } as CHType) : c.type
    const name = e.alias ?? (e.k === 'id' ? e.parts.join('.') : s.analyzer ? exprName(e, aliases) : exprNameInlined(e, aliases))
    const existing = e.alias ? -1 : cols.findIndex((x) => x.name === name)
    if (existing >= 0) {
      cols[existing] = { ...(cols[existing] as Col), type: elType }
      targets.push(existing)
    } else {
      cols.push({ name, type: elType, quals: [] })
      targets.push(cols.length - 1)
    }
  })
  const rows: unknown[][] = []
  for (const r of rel.rows) {
    const arrays = comp.map((c) => {
      const v = c.ev({ row: r })
      return v instanceof Map ? [...v] : ((v as unknown[]) ?? [])
    })
    const n = Math.max(0, ...arrays.map((a) => a.length))
    if (n === 0) {
      if (left) {
        const out = [...r, ...Array(cols.length - r.length).fill(null)]
        targets.forEach((t) => {
          out[t] = defaultValue((cols[t] as Col).type)
        })
        rows.push(out)
      }
      continue
    }
    for (let i = 0; i < n; i++) {
      const out = [...r, ...Array(cols.length - r.length).fill(null)]
      targets.forEach((t, k) => {
        out[t] = (arrays[k] as unknown[])[i] ?? defaultValue((cols[t] as Col).type)
      })
      rows.push(out)
    }
  }
  return { cols, rows }
}

/** Substitute lambda parameters in an APPLY body. */
function substituteParams(e: Expr, map: Map<string, Expr>): Expr {
  if (e.k === 'id' && e.parts.length === 1) return map.get(e.parts[0] as string) ?? e
  if (e.k === 'fn') return { ...e, args: e.args.map((a) => substituteParams(a, map)) }
  if (e.k === 'tuple' || e.k === 'array') return { ...e, items: e.items.map((a) => substituteParams(a, map)) }
  if (e.k === 'cast') return { ...e, e: substituteParams(e.e, map) }
  if (e.k === 'case')
    return {
      ...e,
      base: e.base && substituteParams(e.base, map),
      whens: e.whens.map(([w, t]) => [substituteParams(w, map), substituteParams(t, map)] as [Expr, Expr]),
      else: e.else && substituteParams(e.else, map),
    }
  return e
}

/** `* APPLY f` / `* APPLY lambda(x, body)`: one transformed expression per column. */
function applyTransformer(f: Expr, item: Expr, col: Col): Expr {
  if (f.k === 'fn' && f.name.toLowerCase() === 'lambda' && f.args.length === 2) {
    const params = f.args[0] as Expr
    const body = f.args[1] as Expr
    const names =
      params.k === 'tuple'
        ? params.items.map((x) => (x.k === 'id' ? x.parts.join('.') : ''))
        : params.k === 'fn' && params.name.toLowerCase() === 'tuple'
          ? params.args.map((x) => (x.k === 'id' ? x.parts.join('.') : ''))
          : params.k === 'id'
            ? [params.parts.join('.')]
            : []
    const map = new Map<string, Expr>()
    if (names.length === 1) map.set(names[0] as string, { k: 'id', parts: [col.name] })
    return substituteParams(body, map)
  }
  if (f.k === 'id') return { k: 'fn', name: f.parts.join('.'), args: [item] }
  return { k: 'fn', name: 'identity', args: [item] }
}

function refQual(ref: TableRef | undefined): string | undefined {
  if (!ref) return undefined
  if (ref.k === 'subq') return ref.alias
  return ref.alias ?? ref.name
}

/** Direct child expressions of a node, for the naming pre-passes. */
function exprChildren(e: Expr): (Expr | undefined)[] {
  switch (e.k) {
    case 'fn':
      return [...e.args, ...(e.params ?? [])]
    case 'array':
    case 'tuple':
      return e.items
    case 'cast':
      return [e.e, e.typeExpr]
    case 'case':
      return [e.base, ...e.whens.flat(), e.else]
    case 'lambda':
      return [e.body]
    case 'star':
    case 'columns':
      return e.apply ?? []
    default:
      return []
  }
}

/** Whether an expression reads exactly this qualified column. */
function mentions(e: Expr, target: string[]): boolean {
  if (e.k === 'id' && e.parts.join('.') === target.join('.')) return true
  return exprChildren(e).some((x) => x !== undefined && mentions(x, target))
}

/**
 * The old planner replaces a qualified reference whose short name is a SELECT alias
 * with the alias, then cannot find it: the alias only exists as its expression.
 * A plain column alias still resolves, a qualifier that is itself an alias names the
 * table, and an alias built from the same column is just a rename of it.
 */
function shadowedAlias(e: Expr, aliases: Map<string, Expr>, depth = 0, inAgg = false): string | null {
  if (e.k === 'id' && depth > 0 && !inAgg && e.parts.length > 1) {
    const field = e.parts[e.parts.length - 1] as string
    const qual = e.parts.slice(0, -1).join('.')
    const a = aliases.get(field)
    if (a && a.k !== 'id' && !aliases.has(qual) && !mentions(a, e.parts)) return field
  }
  // Inside an aggregate argument the column wins over the alias.
  const agg = e.k === 'fn' && !e.over && resolveAggregate(e.name) !== null
  for (const x of exprChildren(e)) {
    const r = x === undefined ? null : shadowedAlias(x, aliases, depth + 1, inAgg || agg)
    if (r) return r
  }
  return null
}

function expandStar(e: Expr, cols: Col[], firstQual?: string, old?: boolean): Expr[] {
  const visible = cols.map((c, i) => ({ c, i })).filter(({ c }) => !c.hidden && !c.name.startsWith('__') && c.name !== '_table')
  // A name that occurs more than once is listed qualified, by its source.
  const counts = new Map<string, number>()
  const firstIndex = new Map<string, number>()
  for (const { c, i } of visible) {
    counts.set(c.name, (counts.get(c.name) ?? 0) + 1)
    if (!firstIndex.has(c.name)) firstIndex.set(c.name, i)
  }
  const aliasOf = (c: Col, i: number, qual?: string): string => {
    // A USING key merged from both sides is listed under the right table's qualifier in right.*.
    if (qual && c.quals.length > 1 && c.quals[0] !== qual) return `${qual}.${c.name}`
    // The old planner prefixes a constant column of a later source; ordinary columns keep
    // the short name unless their name repeats.
    if (qual && old && (c.konst || c.constExpr) && qual !== firstQual) return `${qual}.${c.name}`
    const n = counts.get(c.name) ?? 0
    if (n < 2) return c.name
    // With exactly two columns of a name only the later one keeps its qualifier; more than two qualify all.
    if (n === 2 && i === firstIndex.get(c.name)) return c.name
    const q = qual ?? c.quals[c.quals.length - 1]
    return q ? `${q}.${c.name}` : c.name
  }
  if (e.k === 'star') {
    const qual = e.qual?.join('.')
    let list = visible.filter(({ c }) => !qual || c.quals.includes(qual))
    if (qual && !list.length) throw new CHError(47, `Unknown qualified identifier: ${qual}.*`)
    // An unqualified * over a JOIN lists each name once (left side first).
    if (!qual) {
      const seen = new Set<string>()
      list = list.filter(({ c }) => {
        if (seen.has(c.name)) return true
        seen.add(c.name)
        return true
      })
    }
    if (e.except) list = list.filter(({ c }) => !e.except?.includes(c.name))
    const apply = e.apply ?? []
    return list.map(({ c, i }) => {
      let x: Expr = { k: 'id', parts: [`__col${i}`], alias: aliasOf(c, i, qual) }
      for (const f of apply) x = applyTransformer(f, x, c)
      return x
    })
  }
  if (e.k === 'columns') {
    const re = new RegExp(e.re)
    return visible
      .filter(({ c }) => re.test(c.name) && !e.except?.includes(c.name))
      .map(({ c, i }) => ({ k: 'id', parts: [`__col${i}`], alias: aliasOf(c, i) }) as Expr)
  }
  if (e.k === 'tuple' || e.k === 'array') {
    let changed = false
    const items = e.items.flatMap((a) => {
      const r = expandStar(a, cols, firstQual, old)
      if (r.length !== 1 || r[0] !== a) changed = true
      return r
    })
    return changed ? [{ ...e, items }] : [e]
  }
  if (e.k === 'fn') {
    let changed = false
    const args = e.args.flatMap((a) => {
      if (a.k === 'star') {
        changed = true
        return visible.map(({ c }) => ({ k: 'id', parts: [c.name] }) as Expr)
      }
      const r = expandStar(a, cols, firstQual, old)
      if (r.length !== 1 || r[0] !== a) changed = true
      return r
    })
    return changed ? [{ ...e, args }] : [e]
  }
  return [e]
}

/**
 * untuple(x) expands into one tupleElement(x, i) per element of x, wherever it sits:
 * at the top of a SELECT item it becomes several columns, and nested inside another
 * expression it becomes several arguments. Children expand first, so an outer untuple
 * sees the tuple an inner one produced.
 */
function expandUntuple(e: Expr, base: Scope, s: Session): Expr[] {
  if (e.k === 'tuple' || e.k === 'array') {
    let changed = false
    const items = e.items.flatMap((a) => {
      const r = expandUntuple(a, base, s)
      if (r.length !== 1 || r[0] !== a) changed = true
      return r
    })
    return changed ? [{ ...e, items }] : [e]
  }
  if (e.k !== 'fn') return [e]
  // A lambda body is not expanded: the server resolves the lambda argument as a list node.
  const args = e.args.flatMap((a) => (a.k === 'lambda' ? [a] : expandUntuple(a, base, s)))
  const node: Expr = args.some((a, i) => a !== e.args[i]) ? { ...e, args } : e
  if (node.k !== 'fn' || node.over || node.name.toLowerCase() !== 'untuple' || node.args.length !== 1) return [node]
  const arg = node.args[0] as Expr
  // Type-only probe: an aggregate inside untuple (SELECT untuple(sumMap(...))) is legal,
  // and the probe's slots are discarded.
  const probe: Scope = base.grouped ? base : { ...base, grouped: true, slots: [] }
  const t = bare(compile(arg, probe).type)
  if (t.base !== 'Tuple') return [node]
  // The old planner used the element position even for named tuple elements.
  const named = s.version.major >= 24
  return tupleElements(t).map((el, i) => {
    const idx = (named && el.name) || String(i + 1)
    return {
      k: 'fn',
      name: 'tupleElement',
      args: [arg, { k: 'lit', v: idx, raw: `'${idx}'` }],
      ...(node.alias ? { alias: `${node.alias}.${idx}` } : {}),
    } as Expr
  })
}

function computeWindows(slots: WindowSlot[], ctxs: Ctx[], s: Session): void {
  for (const c of ctxs) c.win = new Array(slots.length)
  slots.forEach((slot, id) => {
    const parts = new Map<string, number[]>()
    ctxs.forEach((c, i) => {
      const k = rowKey(slot.partition.map((p) => p.ev(c)))
      const list = parts.get(k)
      if (list) list.push(i)
      else parts.set(k, [i])
    })
    for (const idxs of parts.values()) {
      const keys = idxs.map((i) => slot.order.map((o) => o.c.ev(ctxs[i] as Ctx)))
      const order = idxs.map((_, j) => j)
      order.sort((a, b) => {
        for (let k = 0; k < slot.order.length; k++) {
          const o = slot.order[k] as WindowSlot['order'][number]
          const c = cmpOrder((keys[a] as unknown[])[k], (keys[b] as unknown[])[k], o.desc, o.nullsFirst)
          if (c) return c
        }
        return a - b
      })
      const sorted = order.map((j) => idxs[j] as number)
      const sortedKeys = order.map((j) => rowKey(keys[j] as unknown[]))
      const sortedValues = order.map((j) => keys[j] as unknown[])
      const argRows = sorted.map((i) => slot.args.map((a) => a.ev(ctxs[i] as Ctx)))
      const n = sorted.length
      const lname = slot.name.toLowerCase()
      let rank = 0
      let dense = 0
      // Frames that repeat (`OVER ()` covers the whole partition) reuse the last aggregate.
      let lastFrame = ''
      let lastValue: unknown
      // A sliding-window aggregate keeps its state as the frame moves forward.
      const win = slot.agg && !slot.agg.combinators.length ? slot.agg.def.window?.(slot.params, slot.argTypes, slot.ret) : undefined
      let [winLo, winHi] = [0, -1]
      for (let p = 0; p < n; p++) {
        const target = ctxs[sorted[p] as number] as Ctx
        const peerStart = p > 0 && sortedKeys[p] === sortedKeys[p - 1]
        if (!peerStart) {
          rank = p + 1
          dense++
        }
        let value: unknown
        if (lname === 'row_number') value = p + 1
        else if (lname === 'rank') value = rank
        else if (lname === 'dense_rank') value = dense
        else if (lname === 'percent_rank') value = n > 1 ? (rank - 1) / (n - 1) : 0
        else if (lname === 'ntile') {
          // Buckets of the whole ordered partition: the first n % k buckets hold one row more.
          const k = toNumber((argRows[p] as unknown[])[0])
          const q = Math.floor(n / k)
          const r = n % k
          value = p < r * (q + 1) ? Math.floor(p / (q + 1)) + 1 : r + Math.floor((p - r * (q + 1)) / q) + 1
        } else {
          const [lo, hi] = frameBounds(slot, p, n, sortedKeys, sortedValues)
          if (lname === 'laginframe' || lname === 'leadinframe') {
            const off = slot.args[1] ? toNumber((argRows[p] as unknown[])[1]) : 1
            const q = lname === 'laginframe' ? p - off : p + off
            value = q >= lo && q <= hi ? (argRows[q] as unknown[])[0] : slot.args[2] ? (argRows[p] as unknown[])[2] : defaultValue(slot.ret)
          } else if (lname === 'first_value') value = lo <= hi ? (argRows[lo] as unknown[])?.[0] : defaultValue(slot.ret)
          else if (lname === 'last_value') value = lo <= hi ? (argRows[hi] as unknown[])?.[0] : defaultValue(slot.ret)
          else if (lname === 'nth_value')
            value = lo <= hi ? ((argRows[lo + toNumber((argRows[p] as unknown[])[1]) - 1] as unknown[])?.[0] ?? defaultValue(slot.ret)) : defaultValue(slot.ret)
          else if (slot.agg) {
            if (win) {
              // Frames only move forward, so drop rows before the start and add rows up to the end.
              if (hi < lo) {
                while (winLo <= winHi) win.remove(argRows[winLo++] as unknown[])
                ;[winLo, winHi] = [lo, hi]
              } else {
                while (winLo <= winHi && winLo < lo) win.remove(argRows[winLo++] as unknown[])
                if (winHi < winLo) [winLo, winHi] = [lo, lo - 1]
                while (winHi < hi) win.add(argRows[++winHi] as unknown[])
              }
              value = lo > hi ? defaultValue(slot.ret) : win.value()
            } else {
              const frame = `${lo}:${hi}`
              if (frame !== lastFrame) {
                lastValue = runAggregate(slot.agg, lo > hi ? [] : argRows.slice(lo, hi + 1), slot.params, slot.argTypes, slot.ret, s.env)
                lastFrame = frame
              }
              value = lastValue
            }
          }
        }
        ;(target.win as unknown[])[id] = value
      }
    }
  })
}

function frameBounds(slot: WindowSlot, p: number, n: number, keys: string[], values: unknown[][]): [number, number] {
  const f = slot.frame
  const peerStart = (): number => {
    let q = p
    while (q > 0 && keys[q - 1] === keys[p]) q--
    return q
  }
  const peerEnd = (): number => {
    let q = p
    while (q + 1 < n && keys[q + 1] === keys[p]) q++
    return q
  }
  if (!f) {
    if (!slot.order.length) return [0, n - 1]
    return [0, peerEnd()]
  }
  const desc = slot.order[0]?.desc ?? false
  const cur = values[p]?.[0]
  const curNull = cur === null || cur === undefined
  // A numeric RANGE offset compares the single ORDER BY key with the current one.
  const range = (off: number, kind: 'preceding' | 'following', isStart: boolean): number => {
    // A NULL current key only matches its peers: arithmetic on NULL has no range.
    if (curNull) return isStart ? peerStart() : peerEnd()
    const x = toNumber(cur)
    const thr = x + (kind === 'preceding' ? (desc ? off : -off) : desc ? -off : off)
    // NaN compares false with everything; the server's search falls back to the start or before it.
    if (Number.isNaN(thr)) return isStart ? 0 : -1
    const at = (q: number): number | null => {
      const v = values[q]?.[0]
      return v === null || v === undefined ? null : toNumber(v)
    }
    // NULL keys sort at one end and never fall inside a numeric range.
    let lo = 0
    let hi = n - 1
    while (lo < n && at(lo) === null) lo++
    while (hi >= 0 && at(hi) === null) hi--
    if (lo > hi) return isStart ? lo : hi
    const first = (ok: (x: number) => boolean): number => {
      let a = lo
      let b = hi + 1
      while (a < b) {
        const m = (a + b) >> 1
        if (ok(at(m) as number)) b = m
        else a = m + 1
      }
      return a
    }
    if (isStart) return first(desc ? (x) => x <= thr : (x) => x >= thr)
    return first(desc ? (x) => x < thr : (x) => x > thr) - 1
  }
  const bound = (b: NonNullable<WindowSlot['frame']>['start'], isStart: boolean): number => {
    switch (b.kind) {
      case 'unbounded':
        return isStart ? 0 : n - 1
      case 'current':
        // RANGE includes the whole peer group; ROWS stops at the row.
        if (f.unit !== 'RANGE') return p
        return isStart ? peerStart() : peerEnd()
      case 'preceding':
        return f.unit === 'RANGE' ? range(b.n, 'preceding', isStart) : p - b.n
      case 'following':
        return f.unit === 'RANGE' ? range(b.n, 'following', isStart) : p + b.n
    }
  }
  return [Math.max(0, bound(f.start, true)), Math.min(n - 1, bound(f.end, false))]
}

const collators = new Map<string, Intl.Collator>()
function collatorFor(locale: string): Intl.Collator {
  const key = locale.replace(/_/g, '-')
  let c = collators.get(key)
  if (!c) {
    let known = false
    try {
      known = Intl.Collator.supportedLocalesOf([key]).length > 0
    } catch {
      known = false
    }
    if (!known) throw new CHError(186, `Unknown collation ${locale}`)
    c = new Intl.Collator(key)
    collators.set(key, c)
  }
  return c
}

function cmpOrder(a: unknown, b: unknown, desc: boolean, nullsFirst?: boolean, collator?: Intl.Collator): number {
  const an = a === null || a === undefined || (typeof a === 'number' && Number.isNaN(a))
  const bn = b === null || b === undefined || (typeof b === 'number' && Number.isNaN(b))
  if (an || bn) {
    if (an && bn) return 0
    const first = nullsFirst ?? false
    return an ? (first ? -1 : 1) : first ? 1 : -1
  }
  // Composite keys compare element by element, so nested NULLs keep the same
  // direction-independent placement as the top-level ones.
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = cmpOrder(a[i], b[i], desc, nullsFirst, collator)
      if (c) return c
    }
    const c = a.length - b.length
    return desc ? -c : c
  }
  if (a instanceof Map && b instanceof Map) {
    const ea = [...a]
    const eb = [...b]
    for (let i = 0; i < Math.min(ea.length, eb.length); i++) {
      const c =
        cmpOrder((ea[i] as [unknown, unknown])[0], (eb[i] as [unknown, unknown])[0], desc, nullsFirst, collator) ||
        cmpOrder((ea[i] as [unknown, unknown])[1], (eb[i] as [unknown, unknown])[1], desc, nullsFirst, collator)
      if (c) return c
    }
    const c = ea.length - eb.length
    return desc ? -c : c
  }
  const c = collator && typeof a === 'string' && typeof b === 'string' ? collator.compare(a, b) : compareValues(a, b)
  return desc ? -c : c
}

export function executeSelect(sel: Select, outerSession: Session, outer: Map<string, Query>): Relation {
  const ctes = new Map(outer)
  for (const c of sel.ctes) ctes.set(c.name, c.q)
  const s = withAliasesOf(sel, outerSession)
  const aliases = new Map<string, Expr>()
  collectAliases([...sel.with, ...sel.columns, sel.where, sel.prewhere, sel.having, ...(Array.isArray(sel.groupBy) ? sel.groupBy : [])], aliases)
  // The old planner inlines SELECT-list aliases in column names, but not WITH aliases.
  const selectAliases = new Map<string, Expr>()
  collectAliases(sel.columns, selectAliases)
  const old = !s.analyzer
  const firstQual = refQual(sel.from)
  let lastRef = sel.from
  let joinSources = sel.from ? 1 : 0
  for (const j of sel.joins)
    if (!('arrayJoin' in j)) {
      lastRef = j.table
      joinSources++
    }
  const lastQual = refQual(lastRef)

  let rel = sel.from ? resolveTable(sel.from, s, ctes, limitHint(sel)) : ONE
  for (const j of sel.joins) {
    if ('arrayJoin' in j) rel = arrayJoin(rel, j.arrayJoin.items, j.arrayJoin.left, s, aliases, ctes)
    else rel = doJoin(rel, j, s, ctes)
  }
  // Hidden positional columns for star expansion.
  const starCols = rel.cols.map((c, i) => ({ ...c, name: `__col${i}`, quals: [] }))

  // arrayJoin() in SELECT / WHERE / GROUP BY multiplies rows before anything else.
  const ajNodes: Expr[] = []
  const postNodes: Expr[] = []
  const canonical = new Map<string, Expr>()
  for (const c of sel.columns) if (c.alias) canonical.set(c.alias, c)
  // A grouped query evaluates SELECT-list arrayJoins that are not under an aggregate once per
  // result group; everything else multiplies rows before grouping.
  const willGroup =
    (sel.groupBy !== undefined && sel.groupBy !== null) ||
    [...sel.columns, sel.having, ...(sel.orderBy ?? []).map((o) => o.e)].some((e) => e && hasAggregate(e, { aliases }))
  for (const e of [sel.where, sel.prewhere, ...(Array.isArray(sel.groupBy) ? sel.groupBy : [])]) findArrayJoins(e, ajNodes, aliases, new Set(), canonical)
  for (const e of sel.columns) {
    if (willGroup) splitSelectArrayJoins(e, ajNodes, postNodes, aliases, new Set(), canonical)
    else findArrayJoins(e, ajNodes, aliases, new Set(), canonical)
  }
  const ajMap = new Map<Expr, number>()
  for (const node of ajNodes) {
    const sc = scopeFor(s, [...rel.cols, ...starCols], aliases, ctes, sel)
    sc.arrayJoins = ajMap
    const ajArgs = (node as Expr & { k: 'fn' }).args
    // 23.x reports an empty argument list as TYPE_MISMATCH; later versions as a count error.
    if (ajArgs.length !== 1)
      throw new CHError(s.version.major < 24 ? 53 : 42, `Number of arguments for function arrayJoin doesn't match: passed ${ajArgs.length}, should be 1`)
    const arg = compile(ajArgs[0] as Expr, sc)
    const t = bare(arg.type)
    // A Map joins as its entries, each one a named (keys, values) tuple.
    const mapJoin = t.base === 'Map'
    const elType = isArray(t)
      ? inner(t)
      : mapJoin
        ? {
            base: 'Tuple',
            args: [
              { field: 'keys', type: inner(t, 0) },
              { field: 'values', type: inner(t, 1) },
            ],
          }
        : arg.type
    const idx = rel.cols.length
    const rows: unknown[][] = []
    for (const r of rel.rows) {
      const joined = arg.ev({ row: [...r, ...r] })
      const vs = mapJoin ? [...((joined as Map<unknown, unknown>) ?? new Map())] : ((joined as unknown[]) ?? [])
      for (const v of vs) rows.push([...r, v])
    }
    rel = { cols: [...rel.cols, { name: `__arrayJoin${idx}`, type: elType, quals: [] }], rows }
    ajMap.set(node, idx)
    // The alias-expanded copy of this expression (a shallow clone) compiles through the same column.
    for (const [name, expr] of canonical)
      if (expr === node) {
        const copy = aliases.get(name)
        if (copy) ajMap.set(copy, idx)
      }
  }
  // Rows carry their values twice: as named columns and as __colN for *.
  const allCols = [...rel.cols, ...rel.cols.map((c, i) => ({ ...c, name: `__col${i}`, quals: [] }))]
  const base = scopeFor(s, allCols, aliases, ctes, sel)
  base.arrayJoins = ajMap
  let rows = rel.rows.map((r) => {
    const doubled: TaggedRow = [...r, ...r]
    const env = (r as TaggedRow)[ROW_ENV]
    if (env) doubled[ROW_ENV] = env
    return doubled
  })

  // untuple expands inside WITH aliases as well; an alias that expands to one
  // expression is replaced, a bare untuple keeps its tuple.
  for (const w of sel.with) {
    if (!w.alias) continue
    const r = expandUntuple(w, base, s)
    if (r.length === 1 && r[0] !== w) aliases.set(w.alias, r[0] as Expr)
  }

  for (const cond of [sel.prewhere, sel.where]) {
    if (!cond) continue
    const c = compile(cond, base)
    rows = rows.filter((r) => truthy(c.ev({ row: r })))
  }

  // untuple(x) expands a tuple into one tupleElement column per element, here or nested.
  const selectItems = sel.columns.flatMap((e) => expandStar(e, rel.cols, firstQual, old)).flatMap((e) => expandUntuple(e, base, s))
  if (old) {
    // Only aliases of earlier SELECT items are in scope for this item's lookup.
    const earlier = new Map<string, Expr>()
    for (const e of selectItems) {
      const f = shadowedAlias(e, earlier)
      if (f) throw new CHError(47, `Unknown identifier: ${f}`)
      if (e.alias) earlier.set(e.alias, e)
    }
  }
  const groupExprs = sel.groupBy === 'ALL' ? selectItems.filter((e) => !hasAggregate(e, base)) : sel.groupBy
  const grouped = Boolean(groupExprs) || [...selectItems, sel.having, ...(sel.orderBy ?? []).map((o) => o.e)].some((e) => e && hasAggregate(e, base))

  let ctxs: Ctx[]
  const final: Scope = { ...base, grouped, slots: [] }
  if (grouped) {
    const keys = (groupExprs ?? []).map((g) => {
      // An integer constant is a position in the SELECT list, negative from the end (24.1+); others are keys.
      if (g.k === 'lit' && (typeof g.v === 'number' || typeof g.v === 'bigint') && Number.isInteger(Number(g.v))) {
        const pos = BigInt(g.v)
        const n = BigInt(selectItems.length)
        if (pos < 0n && base.s.version.major < 24) return compile(g, base)
        if (pos === 0n || (pos > 0n ? pos > n : -pos > n))
          throw new CHError(36, `Positional argument number ${pos} is out of bounds. Expected in range [1, ${n}]`)
        return compile(selectItems[pos > 0n ? Number(pos) - 1 : selectItems.length + Number(pos)] as Expr, base)
      }
      return compile(g, base)
    })
    // A JSON group key is rejected before 25.
    if (Number.parseInt(base.s.env.version, 10) < 25) {
      const hasJson = (t: (typeof keys)[number]['type']): boolean => bare(t).base === 'JSON' || (bare(t).args ?? []).some((x) => 'base' in x && hasJson(x))
      if (keys.some((k) => hasJson(k.type))) throw new CHError(43, 'Illegal type JSON of argument of GROUP BY')
    }
    // Key sets as bit masks, the first key in the highest bit: ROLLUP drops keys from the right, CUBE walks every subset.
    const n = keys.length
    // The key mask is a 64-bit word on the server, and JS bitwise operators only cover 32 bits.
    if (sel.groupMod && n > 32) throw new CHError(161, `Too many keys in GROUP BY ${sel.groupMod} modifier: ${n}`)
    const full = 2 ** n - 1
    const sets = sel.groupSets
      ? sel.groupSets.map((set) =>
          set.reduce((m, x) => {
            let idx = (groupExprs as Expr[]).indexOf(x)
            if (idx < 0) idx = (groupExprs as Expr[]).findIndex((g) => exprName(g) === exprName(x))
            return idx < 0 ? m : m | (2 ** (n - 1 - idx))
          }, 0)
        )
      : sel.groupMod === 'ROLLUP'
        ? keys.map((_, i) => full - (2 ** i - 1)).concat(n ? [0] : [])
        : sel.groupMod === 'CUBE'
          ? Array.from({ length: full + 1 }, (_, i) => full - i)
          : [full]
    const emptyRow = allCols.map((c) => defaultValue(c.type))
    ctxs = []
    for (const m of sets) {
      const kept = keys.filter((_, i) => (m >> (n - 1 - i)) & 1)
      const groups = new Map<string, unknown[][]>()
      for (const r of rows) {
        const k = rowKey(kept.map((c) => c.ev({ row: r })))
        const g = groups.get(k)
        if (g) g.push(r)
        else groups.set(k, [r])
      }
      if (!groupExprs?.length && groups.size === 0) groups.set('', [])
      const masked = m === full ? undefined : new Set(keys.map((_, i) => i).filter((i) => !((m >> (n - 1 - i)) & 1)))
      for (const g of groups.values()) ctxs.push({ row: g[0] ?? emptyRow, group: g, masked })
    }
  } else ctxs = rows.map((r) => ({ row: r }))

  // arrayJoin() outside aggregates expands each result group, after GROUP BY.
  for (const node of postNodes) {
    const ajArgs = (node as Expr & { k: 'fn' }).args
    if (ajArgs.length !== 1)
      throw new CHError(s.version.major < 24 ? 53 : 42, `Number of arguments for function arrayJoin doesn't match: passed ${ajArgs.length}, should be 1`)
    const arg = compile(ajArgs[0] as Expr, final)
    const t = bare(arg.type)
    const mapJoin = t.base === 'Map'
    const elType = isArray(t)
      ? inner(t)
      : mapJoin
        ? {
            base: 'Tuple',
            args: [
              { field: 'keys', type: inner(t, 0) },
              { field: 'values', type: inner(t, 1) },
            ],
          }
        : arg.type
    const idx = final.cols.length
    const next: Ctx[] = []
    for (const c of ctxs) {
      const joined = arg.ev(c)
      const vs = mapJoin ? [...((joined as Map<unknown, unknown>) ?? new Map())] : ((joined as unknown[]) ?? [])
      for (const v of vs) {
        const row: TaggedRow = [...c.row, v]
        const env = (c.row as TaggedRow)[ROW_ENV]
        if (env) row[ROW_ENV] = env
        next.push({ ...c, row })
      }
    }
    ctxs = next
    final.cols = [...final.cols, { name: `__arrayJoin${idx}`, type: elType, quals: [] }]
    final.arrayJoins.set(node, idx)
    for (const [name, expr] of canonical)
      if (expr === node) {
        const copy = aliases.get(name)
        if (copy) final.arrayJoins.set(copy, idx)
      }
  }

  // Compile everything (this registers window slots).
  const outputName = (e: Expr): string => {
    if (e.alias) return e.alias
    // `t.col` is named `col` when `t` qualifies a table (not for Nested `a.b` columns).
    if (e.k === 'id' && e.parts.length > 1 && !rel.cols.some((c) => c.name === e.parts.join('.'))) {
      const qual = e.parts.slice(0, -1).join('.')
      const field = e.parts[e.parts.length - 1] as string
      // A right-side join column whose name the left side also has keeps its qualifier (t2.engine).
      // With three or more columns of one name every one of them is qualified (t1.dummy, t2.dummy, t3.dummy).
      const own = rel.cols.findIndex((c) => c.name === field && c.quals.includes(qual))
      const sameName = rel.cols.filter((c) => c.name === field).length
      const first = rel.cols.findIndex((c) => c.name === field)
      // A later source of a two-source join keeps its qualifier; with three or more sources
      // every qualified reference does. The old planner only strips it for the first source.
      const clash = sameName > 2 || own > first || (!s.analyzer && joinSources >= 3)
      // A clashing bare reference keeps the qualifier as written (never the old planner's `--`).
      if (rel.cols.some((c) => c.quals.includes(qual))) return clash ? e.parts.join('.') : field
    }
    // A qualified column in an expression is named short unless its qualifier is needed:
    // all three of a.test/b.test/c.test keep theirs, the left one of two keeps none.
    const display = (parts: string[]): string | null => {
      if (parts.length < 2) return null
      const field = parts[parts.length - 1] as string
      const qual = parts.slice(0, -1).join('.')
      const named = rel.cols.map((c, i) => [c, i] as const).filter(([c]) => c.name === field)
      const own = named.find(([c]) => c.quals.includes(qual))?.[1]
      if (own === undefined) return null
      // An earlier SELECT alias of the same name counts as an occurrence before the column.
      const aliasFirst = selectAliases.has(field)
      const first = aliasFirst ? -1 : (named[0] as readonly [Col, number])[1]
      const count = named.length + (aliasFirst ? 1 : 0)
      return count > 2 || (s.analyzer && own > first) ? null : field
    }
    // The old planner names a nested reference by its short name, except for a repeated name
    // inside a multi-join: all but the last source print as `--source.name`.
    const displayOld = (parts: string[]): string | null => {
      if (parts.length < 2) return null
      const field = parts[parts.length - 1] as string
      const qual = parts.slice(0, -1).join('.')
      const named = rel.cols.map((c, i) => [c, i] as const).filter(([c]) => c.name === field)
      const own = named.find(([c]) => c.quals.includes(qual))?.[1]
      if (own === undefined) return null
      if (named.length <= 1) return field
      if (joinSources >= 3) {
        const isLast = lastQual !== undefined && (rel.cols[own] as Col).quals.includes(lastQual)
        return isLast ? field : `--${qual}.${field}`
      }
      return own === (named[0] as readonly [Col, number])[1] ? field : null
    }
    return s.analyzer ? exprName(e, aliases, display) : exprNameInlined(e, selectAliases, displayOld)
  }
  // Compile before naming: a constant if() that folds to one branch is named after it.
  const outputs = selectItems.map((e) => {
    const c = compile(e, final)
    return { name: outputName(e), c }
  })
  // 25.8 folds EXISTS to its constant and names the column after the value.
  if (meetsMinVersion(s.version, 25, 8))
    outputs.forEach((o, j) => {
      const e = selectItems[j] as Expr
      if (!e.alias && e.k === 'fn' && /^exists$/i.test(e.name) && e.args[0]?.k === 'subq' && o.c.konst) o.name = String(o.c.ev({ row: [] }))
    })
  if ((sel.groupMod || sel.groupSets) && Array.isArray(groupExprs))
    outputs.forEach((o, j) => {
      const e = selectItems[j] as Expr
      const ki = groupExprs.findIndex(
        (g) => (g.k === 'id' && g.parts.length === 1 && g.parts[0] === e.alias) || exprName(g) === exprName(e) || (g.k === 'lit' && g.v === j + 1)
      )
      if (ki < 0) return
      const { ev } = o.c
      const d = defaultValue(o.c.type)
      o.c = { ...o.c, ev: (c) => (c.masked?.has(ki) ? d : ev(c)) }
    })
  const having = sel.having ? compile(sel.having, final) : null
  const qualify = sel.qualify ? compile(sel.qualify, final) : null
  const outputIndex = (e: Expr): number => {
    if (e.k === 'id' && e.parts.length === 1) {
      const i = outputs.findIndex((o) => o.name === e.parts[0])
      if (i >= 0) return i
    }
    if (e.k === 'lit' && typeof e.v === 'number' && Number.isInteger(e.v) && e.v >= 1 && e.v <= outputs.length && !e.alias) return e.v - 1
    return outputs.findIndex((o) => o.name === exprName(e))
  }
  // ORDER BY ALL means every output column, in SELECT order (24.1+).
  const orderItems = (sel.orderBy ?? []).flatMap((o) =>
    meetsMinVersion(s.version, 24) && o.e.k === 'id' && o.e.parts.length === 1 && /^all$/i.test(o.e.parts[0] as string)
      ? outputs.map((_, i) => ({ ...o, e: { k: 'lit', v: i + 1 } as Expr }))
      : [o]
  )
  const orderSpec = orderItems.map((o) => {
    const oi = outputIndex(o.e)
    // A bad COLLATE locale is an error even when there is nothing to sort.
    return { o, oi, c: oi >= 0 ? null : compile(o.e, final), coll: o.collate ? collatorFor(o.collate) : undefined }
  })

  if (having) ctxs = ctxs.filter((c) => truthy(having.ev(c)))
  if (final.slots.length) computeWindows(final.slots, ctxs, s)
  if (qualify) ctxs = ctxs.filter((c) => truthy(qualify.ev(c)))

  // Block-wide expressions (blockSerializedSize) are evaluated once over all rows.
  const columns = outputs.map((o) => (o.c.evBlock ? o.c.evBlock(ctxs) : null))
  let out = ctxs.map((c, i) => ({
    vals: outputs.map((o, j) => {
      const col = columns[j]
      return col ? col[i] : o.c.ev(c)
    }),
    keys: orderSpec.map((x) => (x.c ? x.c.ev(c) : undefined)),
    ctx: c,
  }))
  for (const r of out)
    orderSpec.forEach((x, k) => {
      if (x.oi >= 0) r.keys[k] = r.vals[x.oi]
    })

  if (sel.distinct) {
    const seen = new Set<string>()
    out = out.filter((r) => {
      const k = rowKey(r.vals)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  }
  if (orderSpec.length) {
    const idx = out.map((_, i) => i)
    idx.sort((a, b) => {
      for (let k = 0; k < orderSpec.length; k++) {
        const { o, coll } = orderSpec[k] as (typeof orderSpec)[number]
        const c = cmpOrder((out[a] as (typeof out)[number]).keys[k], (out[b] as (typeof out)[number]).keys[k], o.desc, o.nullsFirst, coll)
        if (c) return c
      }
      return a - b
    })
    out = idx.map((i) => out[i] as (typeof out)[number])
  }
  // Merging the result block: columns that share a name must have the same
  // structure (type, and the same value when constant). ClickHouse reports the
  // clash as AMBIGUOUS_COLUMN_NAME instead of returning two different columns.
  for (let i = 0; i < outputs.length; i++) {
    for (let j = 0; j < i; j++) {
      const x = outputs[i] as (typeof outputs)[number]
      const y = outputs[j] as (typeof outputs)[number]
      if (x.name !== y.name) continue
      const differs =
        typeToString(x.c.type) !== typeToString(y.c.type) ||
        // From 26.10 two constant columns with the same name and type may hold
        // different values; before that the block merge rejects them.
        (!meetsMinVersion(s.version, 26, 10) && x.c.konst && y.c.konst && rowKey([x.c.ev({ row: [] })]) !== rowKey([y.c.ev({ row: [] })]))
      if (differs) throw new CHError(352, `Block structure mismatch in (columns with identical name must have identical structure) stream: column '${x.name}'`)
    }
  }
  const cols: Col[] = outputs.map((o) => ({
    name: o.name,
    type: o.c.type,
    quals: [],
    ...(o.c.konst ? { konst: { value: o.c.ev({ row: [] }) } } : {}),
  }))
  let resultRows = out.map((r) => r.vals)
  const fillIdx = orderSpec.findIndex((x) => x.o.fill)
  if (fillIdx >= 0)
    resultRows = withFill(
      resultRows,
      out.map((r) => r.keys),
      orderSpec,
      fillIdx,
      cols,
      final
    )

  if (sel.limitBy) {
    const sc = scopeFor(s, [], new Map(), ctes, null)
    const by = sel.limitBy.by.map((e) => {
      const oi = outputIndex(e)
      // An expression outside the SELECT list is evaluated on the source row (unless WITH FILL changed the rows).
      if (oi < 0 && fillIdx < 0) return { oi, c: compile(e, final) }
      if (oi < 0) throw new CHError(47, `LIMIT BY expression ${exprName(e)} must be in the SELECT list`)
      return { oi, c: null }
    })
    const counts = new Map<string, number>()
    const n = toNumber(evalConst(compile(sel.limitBy.n, sc)))
    const offset = toNumber(evalConst(compile(sel.limitBy.offset, sc)))
    resultRows = resultRows.filter((r, ri) => {
      const k = rowKey(by.map((b) => (b.oi >= 0 ? r[b.oi] : b.c?.ev(out[ri]?.ctx as Ctx))))
      const c = (counts.get(k) ?? 0) + 1
      counts.set(k, c)
      return c > offset && c <= offset + n
    })
  }
  if (s.limitProbe?.sel === sel) s.limitProbe.rows = resultRows.length
  if (sel.limit || sel.offset) {
    const sc = scopeFor(s, [], new Map(), ctes, null)
    // LIMIT takes an integer count: a float keeps its value only when whole, and text or dates are refused.
    const count = (e: Expr): number => {
      const c = compile(e, sc)
      const n = toNumber(evalConst(c))
      const t = bare(c.type)
      if (!(isInt(t) || t.base === 'Bool' || (isFloat(t) && Number.isInteger(n))))
        throw new CHError(440, `Argument of LIMIT must be an integer, got ${typeToString(c.type)}`)
      return n
    }
    const off = sel.offset ? count(sel.offset) : 0
    const lim = sel.limit ? count(sel.limit) : Number.POSITIVE_INFINITY
    // A negative count is an error before 26.10, and returns the last rows from then on.
    if (lim < 0 && Number.parseInt(s.env.version, 10) < 26) throw new CHError(440, 'Argument of LIMIT must not be negative')
    if (lim < 0) resultRows = resultRows.slice(Math.max(0, resultRows.length + lim))
    else {
      let end = off + lim
      // WITH TIES keeps the rows whose ORDER BY keys equal the last kept row's.
      if (sel.withTies && orderSpec.length && end > off && end < resultRows.length) {
        const keyAt = (i: number): unknown[] => {
          const r = resultRows[i]
          return orderSpec.map((x) => (x.oi >= 0 ? r?.[x.oi] : out[i]?.keys[orderSpec.indexOf(x)]))
        }
        const last = keyAt(end - 1)
        while (end < resultRows.length && orderSpec.every((x, k) => cmpOrder(last[k], keyAt(end)[k], x.o.desc, x.o.nullsFirst, x.coll) === 0)) end++
      }
      resultRows = resultRows.slice(off, end)
    }
  }
  return { cols, rows: resultRows }
}

function withFill(rows: unknown[][], keys: unknown[][], orderSpec: { o: OrderItem; oi: number }[], fillIdx: number, cols: Col[], sc: Scope): unknown[][] {
  const spec = orderSpec[fillIdx] as { o: OrderItem; oi: number }
  const col = spec.oi
  if (col < 0) return rows
  const type = (cols[col] as Col).type
  const fill = spec.o.fill as NonNullable<OrderItem['fill']>
  const desc = spec.o.desc
  const ev = (e: Expr | undefined) => (e ? compile(e, sc) : null)
  const fromC = ev(fill.from)
  const toC = ev(fill.to)
  const stepC = ev(fill.step)
  const toKeyNum = (v: unknown, t: CHType) =>
    isDate(t) && !isDate(type) ? toNumber(v) * DAY : !isDate(t) && isDate(type) ? Math.floor(toNumber(v) / DAY) : toNumber(v)
  let step = 1
  let monthStep = 0
  if (stepC) {
    const sv = toNumber(stepC.ev({ row: [] }))
    const sb = bare(stepC.type).base
    const unitSecs: Record<string, number> = { IntervalSecond: 1, IntervalMinute: 60, IntervalHour: 3600, IntervalDay: DAY, IntervalWeek: 7 * DAY }
    if (sb === 'IntervalMonth' || sb === 'IntervalQuarter' || sb === 'IntervalYear')
      monthStep = sv * (sb === 'IntervalYear' ? 12 : sb === 'IntervalQuarter' ? 3 : 1)
    else if (unitSecs[sb]) step = (sv * (unitSecs[sb] as number)) / (isDate(type) ? DAY : 1)
    else step = sv
  } else if (isTimeLike(type) && !isDate(type)) step = 1
  void monthStep
  const dir = desc ? -1 : 1
  step = Math.abs(step) * dir
  // An unsigned column cannot hold a negative bound or step.
  if (isInt(bare(type)) && isUnsigned(bare(type))) {
    for (const c of [fromC, toC, stepC]) if (c && toNumber(c.ev({ row: [] })) < 0) throw new CHError(69, 'Value is out of range')
  }
  // Fill inside groups of the preceding sort keys.
  const prefix = (i: number) => rowKey((keys[i] as unknown[]).slice(0, fillIdx))
  const out: unknown[][] = []
  const groupsOrder: string[] = []
  const groups = new Map<string, unknown[][]>()
  rows.forEach((r, i) => {
    const k = prefix(i)
    if (!groups.has(k)) {
      groups.set(k, [])
      groupsOrder.push(k)
    }
    ;(groups.get(k) as unknown[][]).push(r)
  })
  if (!rows.length) groupsOrder.push('')
  for (const k of groupsOrder) {
    const g = groups.get(k) ?? []
    const template = g[0] ?? cols.map((c) => defaultValue(c.type))
    const blank = (v: number) => {
      const r = cols.map((c) => defaultValue(c.type))
      orderSpec.slice(0, fillIdx).forEach((x) => {
        if (x.oi >= 0) r[x.oi] = template[x.oi]
      })
      r[col] = v
      return r
    }
    let cur = fromC ? toKeyNum(fromC.ev({ row: [] }), fromC.type) : g.length ? toNumber((g[0] as unknown[])[col]) : Number.NaN
    const end = toC ? toKeyNum(toC.ev({ row: [] }), toC.type) : null
    // A NaN key cannot be stepped through: keep the rows without filling.
    if (Number.isNaN(cur)) {
      out.push(...g)
      continue
    }
    const before = (a: number, b: number) => (dir > 0 ? a < b : a > b)
    const inRange = (x: number) => end === null || before(x, end)
    for (const r of g) {
      const v = toNumber(r[col])
      while (before(cur, v) && inRange(cur)) {
        out.push(blank(cur))
        cur += step
      }
      out.push(r)
      if (!before(v, cur)) cur = v + step
    }
    if (end !== null) {
      while (before(cur, end)) {
        out.push(blank(cur))
        cur += step
      }
    }
  }
  return out
}

export { tupleElements }
