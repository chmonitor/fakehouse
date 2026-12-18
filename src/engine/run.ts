import { CLUSTER_NAME, CLUSTER_NAMES, type ClusterConfig, clusterInstances } from '../cluster'
import { type FixtureCtx, hiddenSystemColumns, type InstanceInfo, systemTable, systemTableError, userTable, zookeeperRequiresPath } from '../data/fixtures'
import { informationSchemaTable, informationSchemaTableNames } from '../data/informationSchema'
import { DATABASES, USER_TABLES } from '../data/model'
import { profileFor } from '../data/schema'
import { CHError } from '../errors'
import type { Expr, Query, Select, Statement, TableRef } from '../sql/ast'
import { SyntaxFailure } from '../sql/lexer'
import { parse } from '../sql/parser'
import { parseType, setTypeFieldQuoting } from '../types'
import { type ClickHouseVersion, compareVersions, meetsMinVersion, parseVersion } from '../versions'
import { type Catalog, type Col, type Relation, ROW_ENV, type Session, type TaggedRow } from './compile'
import { executeQuery } from './executor'
import { FUNCTIONS, lookupFunction, type ScalarDef } from './functions'
import { missingParam, syntaxError, unknownDatabase, unknownTable } from './messages'
import { setAliasNames, setArrayCommonNames, setSecretArgNames, setWideCastQuoted } from './naming'
import { setDateTime64Clamped } from './values'

export interface RunOptions {
  cluster: ClusterConfig
  instance: number
  /** Version override for this request (X-ClickHouse-Version). */
  version?: string
  params?: Record<string, string>
  settings?: Record<string, string>
  /** Epoch seconds; defaults to Date.now(). */
  now?: number
  /** Current database (the `database` URL parameter). */
  database?: string
  /** X-ClickHouse-Query-Id of the request, for queryID(). */
  queryId?: string
}

export interface RunResult {
  cols: Col[]
  rows: unknown[][]
  statement: Statement
  instance: InstanceInfo
  /** The outermost SELECT has a LIMIT, and how many rows it had before it. */
  limited: boolean
  rowsBeforeLimit: number
}

const NUMBERS_CAP = 100_000
/** An explicit LIMIT may read more than the default cap, up to this many rows (offset included). */
const NUMBERS_LIMIT_CAP = 1_100_000

/** The analyzer is on by default from 24.3 and can be switched off per query. */
function analyzerOn(v: ClickHouseVersion, settings: Record<string, string>): boolean {
  const off = settings.enable_analyzer ?? settings.allow_experimental_analyzer
  if (off === '0' || off === 'false') return false
  return v.major > 24 || (v.major === 24 && v.minor >= 3)
}

function relation(cols: [string, string][], rows: unknown[][], hidden: string[] = []): Relation {
  return { cols: cols.map(([name, type]) => ({ name, type: parseType(type), quals: [], hidden: hidden.includes(name) || undefined })), rows }
}

class FixtureCatalog implements Catalog {
  constructor(
    private readonly instances: InstanceInfo[],
    private readonly cfg: ClusterConfig,
    private readonly now: number,
    private readonly settings: Record<string, string>
  ) {}

  private ctx(s: Session): FixtureCtx {
    const inst = this.instances[s.instance] as InstanceInfo
    return { inst, cluster: { name: CLUSTER_NAME, instances: this.instances }, now: this.now, profile: profileFor(inst.version) }
  }

  table(db: string, name: string, s: Session, limitHint?: number): Relation {
    const ctx = this.ctx(s)
    if (db === 'system') {
      if (name === 'numbers' || name === 'numbers_mt' || name === 'zeros') {
        const n = limitHint === undefined ? NUMBERS_CAP : Math.min(limitHint, NUMBERS_LIMIT_CAP)
        const col = name === 'zeros' ? 'zero' : 'number'
        return relation(
          [[col, name === 'zeros' ? 'UInt8' : 'UInt64']],
          Array.from({ length: n }, (_, i) => [name === 'zeros' ? 0 : i])
        )
      }
      if (!ctx.profile.columns[`system.${name}`]) throw unknownTable(s, db, name)
      const tableError = systemTableError(name, ctx.profile)
      if (tableError) throw tableError
      // Old system.zookeeper can only read a path it was given.
      if (name === 'zookeeper' && zookeeperRequiresPath(ctx.profile) && !/\bpath\b/i.test(s.sql))
        throw new CHError(36, 'Cannot read system.zookeeper without a path condition')
      const t = systemTable(name, ctx, s.demand)
      return relation(t.cols, t.rows, [...(ctx.profile.aliasColumns?.[`system.${name}`] ?? []), ...hiddenSystemColumns(name, ctx.profile)])
    }
    // INFORMATION_SCHEMA is a virtual database: known names answer, unknown ones report unknown table, not unknown database.
    if (/^information_schema$/i.test(db)) {
      const t = informationSchemaTable(db, name, ctx.profile, limitHint)
      if (!t) throw unknownTable(s, db, name)
      return relation(t.cols, t.rows)
    }
    if (!DATABASES.some((d) => d.name === db)) throw unknownDatabase(s, db)
    const t = userTable(db, name, ctx)
    if (!t) throw unknownTable(s, db, name)
    return relation(t.cols, t.rows)
  }

  tableNames(db: string, s: Session): string[] {
    const ctx = this.ctx(s)
    if (db === 'system') return Object.keys(ctx.profile.columns).map((k) => k.slice('system.'.length))
    if (/^information_schema$/i.test(db)) return informationSchemaTableNames(ctx.profile.version, db)
    return USER_TABLES.filter((t) => t.database === db).map((t) => t.name)
  }

  fanOut(cluster: string, s: Session, fn: (s: Session) => Relation): Relation {
    if (!(CLUSTER_NAMES as readonly string[]).includes(cluster) && cluster !== '__remote__') throw new CHError(701, `Requested cluster '${cluster}' not found`)
    const targets = cluster === '__remote__' ? [s.instance] : this.instances.map((i) => i.index)
    const skip = this.settings.skip_unavailable_shards === '1'
    const parts: Relation[] = []
    for (const index of targets) {
      if (this.cfg.down.has(index)) {
        if (skip) continue
        const host = (this.instances[index] as InstanceInfo).hostName
        throw new CHError(279, `All connection tries failed. Log: \n\nCode: 210. DB::NetException: Connection refused (${host}:9000). (NETWORK_ERROR)\n`)
      }
      const inst = this.instances[index] as InstanceInfo
      const env = { ...s.env, hostName: inst.hostName, uptime: inst.uptime, version: inst.version, zkSessionUptime: inst.uptime - 5 }
      // Each server evaluates its own scalar subqueries (its own metrics, its own uptime).
      const part = fn({ ...s, instance: index, env, scalarCache: new Map() })
      const rows = part.rows.map((r) => {
        const tagged: TaggedRow = r.slice()
        tagged[ROW_ENV] = env
        return tagged
      })
      parts.push({ cols: part.cols, rows })
    }
    const first = parts[0]
    if (!first) return { cols: [], rows: [] }
    // A column constant within one server is not constant across the cluster.
    return { cols: first.cols.map(({ konst, ...c }) => c), rows: parts.flatMap((p) => p.rows) }
  }
}

/** Rewrite the few non-SELECT read statements dashboards send into SELECTs. */
function rewriteShow(sql: string): string | null {
  const body = sql
    .replace(/^\s*(\/\*[\s\S]*?\*\/\s*)*/, '')
    .trim()
    .replace(/;\s*$/, '')
  let m = /^SHOW\s+DATABASES\b(.*)$/is.exec(body)
  if (m) return `SELECT name FROM system.databases${m[1]}`
  m = /^SHOW\s+TABLES(?:\s+(?:FROM|IN)\s+(\w+))?\b(.*)$/is.exec(body)
  if (m) return `SELECT name FROM system.tables WHERE database = '${m[1] ?? 'default'}'${m[2]}`
  m = /^(?:DESCRIBE|DESC)\s+(?:TABLE\s+)?(?:(\w+)\.)?(\w+)\b(.*)$/is.exec(body)
  if (m)
    return `SELECT name, type, '' AS default_type, '' AS default_expression, comment, '' AS codec_expression, '' AS ttl_expression FROM system.columns WHERE database = '${m[1] ?? 'default'}' AND table = '${m[2]}'${m[3]}`
  m = /^EXISTS\s+(?:TABLE\s+)?(?:(\w+)\.)?(\w+)\b(.*)$/is.exec(body)
  if (m) return `SELECT toUInt8(count() > 0) AS result FROM system.tables WHERE database = '${m[1] ?? 'default'}' AND name = '${m[2]}'${m[3]}`
  return null
}

export function isWrite(sql: string): 'insert' | 'ddl' | null {
  const body = sql.replace(/^\s*(\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*/, '').trimStart()
  if (/^INSERT\b/i.test(body)) return 'insert'
  if (/^(CREATE|DROP|ALTER|TRUNCATE|RENAME|OPTIMIZE|KILL|SYSTEM|GRANT|REVOKE|ATTACH|DETACH|DELETE|UPDATE|SET\s+ROLE)\b/i.test(body)) return 'ddl'
  return null
}

/**
 * Lowercased names of every identifier in the statement, so fixture tables
 * build only the columns it can read. Null when a `*` or COLUMNS() reaches
 * the output. A star inside a CTE or FROM subquery does not count: the outer
 * query can only use those columns by name, and the names are collected.
 */
export function columnDemand(statement: Statement): Set<string> | null {
  const names = new Set<string>()
  let all = false
  const query = (q: Query, visible: boolean): void => {
    for (const s of q.selects) select(s, visible)
    expr([q.orderBy, q.limit, q.offset])
  }
  const select = (s: Select, visible: boolean): void => {
    for (const c of s.ctes) query(c.q, false)
    // DISTINCT compares whole rows, so its star needs every column too.
    const output = visible || s.distinct
    for (const c of s.columns) {
      if (c.k === 'star' || c.k === 'columns') all ||= output
      else expr(c)
    }
    if (s.from) table(s.from)
    for (const j of s.joins) {
      if ('arrayJoin' in j) expr(j.arrayJoin.items)
      else {
        table(j.table)
        expr(j.on)
        for (const u of j.using ?? []) names.add(u.toLowerCase())
      }
    }
    expr([s.with, s.prewhere, s.where, s.groupBy, s.having, s.qualify, s.orderBy, s.limitBy, s.limit, s.offset, Object.values(s.windows)])
  }
  const table = (t: TableRef): void => {
    if (t.k === 'subq') query(t.q, false)
    else if (t.k === 'func') expr(t.args)
  }
  const expr = (node: unknown): void => {
    if (all || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const n of node) expr(n)
      return
    }
    const o = node as Record<string, unknown>
    if (o.k === 'star' || o.k === 'columns') {
      all = true
      return
    }
    // IN (...) and scalar subqueries use their rows as values.
    if (o.k === 'subq') {
      query(o.q as Query, true)
      return
    }
    if (o.k === 'id') {
      // Nested columns are named with dots (`key.names`), so add every run of parts.
      const parts = (o.parts as string[]).map((p) => p.toLowerCase())
      for (let i = 0; i < parts.length; i++) for (let j = i + 1; j <= parts.length; j++) names.add(parts.slice(i, j).join('.'))
    }
    for (const v of Object.values(o)) expr(v)
  }
  query(statement.query, true)
  return all ? null : names
}

/**
 * {name:Identifier} parameters name tables and columns, so ClickHouse
 * substitutes them before parsing; the other parameters stay typed values.
 */
function substituteIdentifiers(sql: string, params: Record<string, string>, v: ClickHouseVersion): string {
  return sql.replace(/\{\s*([A-Za-z_]\w*)\s*:\s*Identifier\s*\}/g, (_m, name: string) => {
    const value = params[name]
    if (value === undefined) throw missingParam({ version: v, analyzer: true, sql }, name)
    if (value === '') {
      if (meetsMinVersion(v, 26)) throw new CHError(457, `Empty Identifier part after parameter \`${name}\` substitution`)
      throw new CHError(60, 'Both table name and UUID are empty')
    }
    return `\`${value.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``
  })
}

/** revision() of each recorded version. */
const REVISIONS: Record<string, number> = { '23.3': 54472, '24.8': 54502, '25.8': 54533, '26.10': 54516 }

function parseFor(sql: string, v: ClickHouseVersion): Statement {
  try {
    return parse(rewriteShow(sql) ?? sql, v)
  } catch (e) {
    if (e instanceof SyntaxFailure) throw syntaxError(v, e.position, e.token, e.near)
    throw e
  }
}

/** SQL spellings the parser resolves to the canonical function name. */
const PARSER_ALIASES: Record<string, string> = {
  trim: 'trimBoth',
  ltrim: 'trimLeft',
  rtrim: 'trimRight',
  position: 'position',
  extract: 'extract',
  exists: 'exists',
}

/** The analyzer names a subquery `_subquery_N`, numbered in the order they appear in the statement. */
function numberSubqueries(node: unknown, counter = { n: 0 }): void {
  if (!node || typeof node !== 'object') return
  const e = node as Expr
  if (e.k === 'subq') e.n = ++counter.n
  for (const v of Object.values(node)) numberSubqueries(v, counter)
}

/**
 * The analyzer's own order: it resolves the FROM clause before the projection and resolves an
 * `if` condition once before resolving the whole call, so each pass takes a number.
 */
function numberSubqueriesInResolveOrder(q: Query): void {
  const counter = { n: 0 }
  const expr = (e: Expr | undefined): void => {
    if (!e) return
    switch (e.k) {
      case 'subq':
        e.n = ++counter.n
        query(e.q)
        return
      case 'fn': {
        for (const p of e.params ?? []) expr(p)
        if (/^if$/i.test(e.name) && e.args.length) {
          expr(e.args[0])
          const cond = e.args[0]
          const constant = cond?.k === 'lit' && cond.v !== null ? Boolean(cond.v) : undefined
          if (constant !== undefined && e.args.length === 3) {
            expr(constant ? e.args[1] : e.args[2])
            return
          }
        }
        for (const a of e.args) expr(a)
        return
      }
      case 'cast':
        expr(e.e)
        if (e.typeExpr) expr(e.typeExpr)
        return
      case 'array':
      case 'tuple':
        for (const x of e.items) expr(x)
        return
      case 'lambda':
        expr(e.body)
        return
      case 'case':
        if (e.base) expr(e.base)
        for (const [w, t] of e.whens) {
          expr(w)
          expr(t)
        }
        if (e.else) expr(e.else)
        return
      default:
        return
    }
  }
  const tableRef = (t: TableRef | undefined): void => {
    if (!t) return
    if (t.k === 'subq') {
      counter.n++
      query(t.q)
    } else if (t.k === 'func') for (const a of t.args) expr(a)
  }
  const select = (s: Select): void => {
    tableRef(s.from)
    for (const j of s.joins) {
      if ('arrayJoin' in j) for (const x of j.arrayJoin.items) expr(x)
      else {
        tableRef(j.table)
        if (j.on) expr(j.on)
      }
    }
    for (const c of s.columns) expr(c)
    expr(s.prewhere)
    expr(s.where)
    if (Array.isArray(s.groupBy)) for (const g of s.groupBy) expr(g)
    if (s.groupSets) for (const set of s.groupSets) for (const g of set) expr(g)
    expr(s.having)
    for (const w of Object.values(s.windows)) {
      for (const x of w.partitionBy) expr(x)
      for (const x of w.orderBy) expr(x.e)
    }
    expr(s.qualify)
    for (const o of s.orderBy ?? []) expr(o.e)
    if (s.limitBy) {
      expr(s.limitBy.n)
      expr(s.limitBy.offset)
      for (const x of s.limitBy.by) expr(x)
    }
    expr(s.limit)
    expr(s.offset)
  }
  const query = (u: Query): void => {
    for (const s of u.selects) select(s)
    for (const o of u.orderBy ?? []) expr(o.e)
    expr(u.limit)
    expr(u.offset)
  }
  query(q)
}

let canon: Map<ScalarDef, string> | undefined
/**
 * The old planner names a call by the function's own name, not the alias or letter case it was
 * written with (date_trunc is dateTrunc). The analyzer keeps the written spelling, except for the
 * SQL-standard SUBSTRING family, which the parser always names `substring`.
 */
function canonicalNames(node: unknown, oldPlanner: boolean): void {
  if (!node || typeof node !== 'object') return
  const f = node as Expr
  if (f.k === 'fn') {
    canon ??= new Map(
      Object.entries(FUNCTIONS)
        .reverse()
        .map(([k, d]) => [d, k])
    )
    // The parser resolves these SQL spellings to the function's own name in every version.
    const alias = PARSER_ALIASES[f.name.toLowerCase()]
    if (alias) f.name = alias
    const def = lookupFunction(f.name)
    // toTimeZone and toTimezone are two registered names of one function; keep the one written.
    if (def && !alias && !/^totimezone$/i.test(f.name)) {
      if (oldPlanner) f.name = canon.get(def) ?? f.name
      else if (/^substring$/i.test(f.name)) f.name = 'substring'
    }
  }
  for (const v of Object.values(node)) canonicalNames(v, oldPlanner)
}

export function runSql(sql: string, opts: RunOptions): RunResult {
  const now = opts.now ?? Date.now() / 1000
  const instances = clusterInstances(opts.cluster, now, opts.version)
  const inst = instances[opts.instance]
  if (!inst) throw new CHError(36, `Instance ${opts.instance} does not exist`)
  const settings = opts.settings ?? {}
  const profile = profileFor(inst.version)
  const statement = parseFor(substituteIdentifiers(sql, opts.params ?? {}, parseVersion(inst.version)), parseVersion(inst.version))
  const merged = { ...settings, ...Object.fromEntries(Object.entries(statement.settings).map(([k, v]) => [k, String(v)])) }
  const version = parseVersion(inst.version)
  const analyzer = analyzerOn(version, merged)
  setAliasNames(analyzer)
  setArrayCommonNames(compareVersions(version, parseVersion('24.8')) >= 0)
  setSecretArgNames(compareVersions(version, parseVersion('24.8')) >= 0)
  setWideCastQuoted(compareVersions(version, parseVersion('26')) >= 0)
  setTypeFieldQuoting(compareVersions(version, parseVersion('26')) >= 0)
  setDateTime64Clamped(compareVersions(version, parseVersion('26')) < 0)
  canonicalNames(statement.query, !analyzer)
  if (analyzer) numberSubqueriesInResolveOrder(statement.query)
  else numberSubqueries(statement.query)
  const session: Session = {
    env: {
      tz: merged.session_timezone || 'UTC',
      now,
      hostName: inst.hostName,
      version: inst.version,
      uptime: inst.uptime,
      errorName: (code) => profile.errorNames[String(code)] ?? '',
      zkSessionUptime: inst.uptime - 5,
      queryId: opts.queryId ?? crypto.randomUUID(),
      revision: REVISIONS[profile.version.split('.').slice(0, 2).join('.')] ?? 0,
    },
    catalog: new FixtureCatalog(instances, opts.cluster, now, merged),
    params: opts.params ?? {},
    version,
    analyzer,
    sql,
    scalarCache: new Map(),
    instance: inst.index,
    database: opts.database,
    demand: columnDemand(statement),
    setting: (name) => {
      const d = profile.settings.find((x) => x[0] === name)
      return d && [merged[name] ?? d[1], d[2]]
    },
  }
  if (opts.database && opts.database !== 'system' && !DATABASES.some((d) => d.name === opts.database)) throw unknownDatabase(session, opts.database)
  const last = statement.query.selects[statement.query.selects.length - 1] as Select
  const limited = Boolean(last.limit || statement.query.limit)
  session.limitProbe = { sel: last, rows: 0 }
  const rel = executeQuery(statement.query, session)
  return { cols: rel.cols, rows: rel.rows, statement, instance: inst, limited, rowsBeforeLimit: Math.max(session.limitProbe.rows, rel.rows.length) }
}
