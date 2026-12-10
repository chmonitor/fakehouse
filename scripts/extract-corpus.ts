#!/usr/bin/env bun
/**
 * Extract the SQL corpus the chmonitor dashboard sends to ClickHouse.
 *
 *   bun scripts/extract-corpus.ts --chmonitor <path to a chmonitor checkout> [--out corpus/queries.json]
 *
 * Sources (all read from the checkout, nothing is copied by hand):
 *   - config:*  every QueryConfig in apps/dashboard/src/lib/query-config/index.ts
 *   - chart:*   every chart in apps/dashboard/src/lib/api/chart-registry.ts
 *   - agent:*   static SELECT/WITH string literals in the agent tools
 *               (apps/dashboard/src/lib/ai/agent/tools/*.ts); literals built
 *               with \${...} substitutions are counted as skipped
 *   - client:*  static probe SQL in packages/clickhouse-client/src
 *   - app:*     every other static ClickHouse SQL literal in apps/dashboard/src
 *               (health checks, alerting rules, insights, advisor, routes, ...)
 *   - mcp:*     static ClickHouse SQL literals in packages/mcp-server/src
 *
 * The checkout must have its dependencies installed (the registries import
 * their modules). The output is deterministic: entries are sorted by id.
 */

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

interface VersionedSql {
  since: string
  sql: string
  requires?: string[]
}

export interface CorpusEntry {
  id: string
  source: 'config' | 'chart' | 'agent' | 'client' | 'app' | 'mcp'
  sql: string | VersionedSql[]
  params: Record<string, string | number | boolean>
  settings: Record<string, string | number | boolean>
  optional: boolean
  tableCheck: string[]
  columnCheck: string[]
  /** Repo-relative file for agent/client literals. */
  file?: string
}

function parseArgs(argv: string[]) {
  let chmonitor: string | undefined
  let out = 'corpus/queries.json'
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--chmonitor') chmonitor = argv[++i] ?? chmonitor
    else if (argv[i] === '--out') out = argv[++i] ?? out
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  if (!chmonitor) throw new Error('pass --chmonitor <path to a chmonitor checkout>')
  return { chmonitor: resolve(chmonitor), out }
}

const toList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : ([] as string[]).concat(v))

function plainObject(v: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const [k, val] of Object.entries((v ?? {}) as Record<string, unknown>)) {
    if (['string', 'number', 'boolean'].includes(typeof val)) out[k] = val as never
  }
  return out
}

function cleanSql(sql: string | VersionedSql[]): string | VersionedSql[] {
  if (typeof sql === 'string') return sql
  return sql.map((v) => ({
    since: v.since,
    sql: v.sql,
    ...(v.requires?.length ? { requires: [...v.requires] } : {}),
  }))
}

async function registryEntries(root: string): Promise<CorpusEntry[]> {
  const dash = join(root, 'apps/dashboard/src/lib')
  const { queries } = await import(join(dash, 'query-config/index.ts'))
  const { getAvailableCharts, getChartQuery } = await import(join(dash, 'api/chart-registry.ts'))
  const entries: CorpusEntry[] = []
  for (const config of queries as Array<Record<string, any>>) {
    entries.push({
      id: `config:${config.name}`,
      source: 'config',
      sql: cleanSql(config.sql),
      params: plainObject(config.defaultParams),
      settings: plainObject(config.clickhouseSettings),
      optional: Boolean(config.optional),
      tableCheck: toList(config.tableCheck),
      columnCheck: toList(config.columnCheck),
    })
  }
  for (const name of getAvailableCharts() as string[]) {
    const result = getChartQuery(name, {})
    if (!result) continue
    if ('queries' in result) {
      for (const sub of result.queries) {
        entries.push({
          id: `chart:${name}#${sub.key}`,
          source: 'chart',
          sql: cleanSql(sub.query),
          params: {},
          settings: {},
          optional: Boolean(sub.optional),
          tableCheck: [],
          columnCheck: [],
        })
      }
      continue
    }
    entries.push({
      id: `chart:${name}`,
      source: 'chart',
      sql: cleanSql(result.sql ?? result.query),
      params: plainObject(result.queryParams),
      settings: plainObject(result.clickhouseSettings),
      optional: Boolean(result.optional),
      tableCheck: toList(result.tableCheck),
      columnCheck: toList(result.columnCheck),
    })
  }
  return entries
}

interface LiteralOptions {
  /** Subdirectories (relative to dir) another source already covers. */
  skip?: string[]
  /**
   * Keep only SQL with a ClickHouse marker. The dashboard also sends SQLite
   * (D1) and Postgres SQL, which must not enter the corpus.
   */
  clickhouseOnly?: boolean
  /** Prefix ids with the path under dir, since file names repeat. */
  pathIds?: boolean
}

const CLICKHOUSE_MARKER = /\bsystem\.|clusterAllReplicas|\bmerge\s*\(|\bFINAL\b|toStartOf|formatReadable|countIf|sumIf|\buniq|arrayJoin|\{[A-Za-z_]\w*:[A-Z]/
const NOT_CLICKHOUSE_FILE = /postgres|(^|\/)pg[-_/]|sqlite|(^|\/)d1[-_/.]|migrations|conversations/i

/** Static SQL string literals (no \${} substitutions) under a directory. */
async function literalEntries(
  root: string,
  dir: string,
  source: CorpusEntry['source'],
  opts: LiteralOptions = {}
): Promise<{ entries: CorpusEntry[]; skipped: string[] }> {
  const ts = (await import(join(root, 'node_modules/typescript/lib/typescript.js'))).default
  const files = readdirSync(join(root, dir), { recursive: true })
    .map(String)
    // postgres-* agent tools send Postgres SQL, never ClickHouse SQL.
    .filter((f) => f.endsWith('.ts') && !f.includes('__tests__') && !f.endsWith('.test.ts'))
    .filter((f) => !/(^|\/)postgres-[^/]*$/.test(f))
    .filter((f) => !opts.skip?.some((s) => f.startsWith(`${s}/`) || f === s))
    .filter((f) => !opts.clickhouseOnly || !NOT_CLICKHOUSE_FILE.test(f))
    .sort()
  const entries: CorpusEntry[] = []
  const skipped: string[] = []
  const isSql = (s: string) => /^\s*(\/\*[\s\S]*?\*\/\s*)?(SELECT|WITH)\s/i.test(s) && /\bFROM\b|\bSELECT\s+\w+\(/i.test(s)
  for (const f of files) {
    const path = join(root, dir, f)
    const rel = relative(root, path)
    const text = readFileSync(path, 'utf8')
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    let n = 0
    const visit = (node: any) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (isSql(node.text) && (!opts.clickhouseOnly || CLICKHOUSE_MARKER.test(node.text))) {
          n++
          const name = opts.pathIds ? relative(join(root, dir), path) : rel.replace(/^.*\//, '')
          entries.push({
            id: `${source}:${name.replace(/\.ts$/, '')}#${n}`,
            source,
            sql: node.text.trim(),
            params: {},
            settings: {},
            optional: false,
            tableCheck: [],
            columnCheck: [],
            file: rel,
          })
        }
      } else if (ts.isTemplateExpression(node)) {
        const head = node.head.text
        if (isSql(`${head} FROM`)) skipped.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.pos).line + 1}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { entries, skipped }
}

/** Read a `const NAME = '...'` string constant from a source file. */
function constant(path: string, name: string): string {
  const text = readFileSync(path, 'utf8')
  const m = new RegExp(`const ${name} = '((?:[^'\\\\]|\\\\.)*)'`).exec(text)
  if (!m) throw new Error(`${name} not found in ${path}; the client changed shape`)
  return JSON.parse(`"${(m[1] as string).replace(/"/g, '\\"')}"`)
}

/**
 * Client probes built from templates. Their SQL shape is copied from the
 * client source with the substitutions filled in; the constants they
 * interpolate are read from that source so a change there fails loudly.
 */
function templateProbes(root: string): CorpusEntry[] {
  const dir = join(root, 'packages/clickhouse-client/src')
  const sentinel = constant(join(dir, 'table-existence-cache.ts'), 'SYSTEM_SENTINEL')
  const base = { source: 'client' as const, settings: {}, optional: false, tableCheck: [], columnCheck: [] }
  return [
    {
      ...base,
      id: 'client:version-probe',
      sql: 'SELECT version() as version',
      params: {},
      file: 'packages/clickhouse-client/src/clickhouse-version.ts',
    },
    {
      ...base,
      id: 'client:table-exists',
      sql: `
          SELECT
            countIf(database = {database:String} AND name = {table:String}) AS count,
            countIf(database = 'system' AND name = '${sentinel}') AS sentinel
          FROM system.tables
          WHERE (database = {database:String} AND name = {table:String})
             OR (database = 'system' AND name = '${sentinel}')
        `.trim(),
      params: { database: 'system', table: 'query_log' },
      file: 'packages/clickhouse-client/src/table-existence-cache.ts',
    },
    {
      ...base,
      id: 'client:table-has-data',
      sql: 'SELECT count() > 0 as has_data FROM `system`.`query_log` LIMIT 1',
      params: {},
      file: 'packages/clickhouse-client/src/clickhouse-version.ts',
    },
  ]
}

async function main() {
  const { chmonitor, out } = parseArgs(process.argv.slice(2))
  const commit = execFileSync('git', ['-C', chmonitor, 'rev-parse', '--short=9', 'HEAD']).toString().trim()
  const registry = await registryEntries(chmonitor)
  const agent = await literalEntries(chmonitor, 'apps/dashboard/src/lib/ai/agent/tools', 'agent')
  const client = await literalEntries(chmonitor, 'packages/clickhouse-client/src', 'client')
  const probes = templateProbes(chmonitor)
  const covered = ['lib/ai/agent/tools', 'lib/query-config', 'lib/api/chart-registry.ts']
  const app = await literalEntries(chmonitor, 'apps/dashboard/src', 'app', { skip: covered, clickhouseOnly: true, pathIds: true })
  const mcp = await literalEntries(chmonitor, 'packages/mcp-server/src', 'mcp', { clickhouseOnly: true, pathIds: true })
  // A literal the registries already send is not a new case.
  const known = new Set(
    [...registry, ...agent.entries, ...client.entries, ...probes].flatMap((e) => (typeof e.sql === 'string' ? [e.sql.trim()] : e.sql.map((v) => v.sql.trim())))
  )
  const fresh = [...app.entries, ...mcp.entries].filter((e) => {
    const sql = (e.sql as string).trim()
    if (known.has(sql)) return false
    known.add(sql)
    return true
  })
  const queryComment = constant(join(chmonitor, 'packages/clickhouse-client/src/clickhouse/constants.ts'), 'QUERY_COMMENT')
  const all = [...registry, ...agent.entries, ...client.entries, ...probes, ...fresh]
  const seen = new Set<string>()
  for (const e of all) {
    if (seen.has(e.id)) throw new Error(`duplicate corpus id ${e.id}`)
    seen.add(e.id)
  }
  all.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const corpus = {
    source: { repo: 'chmonitor/chmonitor', commit },
    /** Prepended by the dashboard client to every query it sends. */
    queryComment,
    counts: {
      config: registry.filter((e) => e.source === 'config').length,
      chart: registry.filter((e) => e.source === 'chart').length,
      agent: agent.entries.length,
      client: client.entries.length + probes.length,
      app: fresh.filter((e) => e.source === 'app').length,
      mcp: fresh.filter((e) => e.source === 'mcp').length,
    },
    skippedTemplates: [...agent.skipped, ...client.skipped, ...app.skipped, ...mcp.skipped],
    queries: all,
  }
  writeFileSync(out, `${JSON.stringify(corpus, null, 2)}\n`)
  console.log(`${all.length} queries -> ${out}`, corpus.counts, `skipped templates: ${corpus.skippedTemplates.length}`)
  process.exit(0)
}

await main()
