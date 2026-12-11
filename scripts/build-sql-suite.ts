#!/usr/bin/env bun
/**
 * Build the SQL suite: standalone, read-only queries whose answers do not
 * depend on table data, so fakehouse must return exactly what ClickHouse does.
 *
 *   bun scripts/build-sql-suite.ts --ch-tests <checkout>/tests/queries/0_stateless --bin <newest clickhouse binary>
 *
 * Sources:
 *   - ch:*     SELECT/WITH statements from ClickHouse's stateless tests (Apache-2.0)
 *              that read no tables, or only numbers(), zeros(), values() and
 *              system.one. Files that SET settings are skipped.
 *   - fn:*     every function of the newest recorded version called over a small
 *              pool of typed literals
 *   - agg:*    every aggregate function over numbers(10)
 *   - clause:* a grid of WHERE / GROUP BY / ORDER BY / LIMIT combinations
 *   - schema:* SELECT * FROM <table> LIMIT 0 for every table the server lists
 *
 * The real server filters this list when the oracle is recorded
 * (scripts/record-sql-oracle.ts): queries that differ between two runs or
 * return large bodies are dropped there.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { SqlCase } from './lib/sql-suite'

const ROOT = join(import.meta.dir, '..')
const OUT = join(ROOT, 'corpus/sql/queries.json')

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** Split a .sql file into statements: top-level semicolons, outside quotes and comments. */
export function splitStatements(text: string): string[] {
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    const next = text[i + 1]
    if (c === '-' && next === '-') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      cur += '\n'
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 1
      cur += ' '
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1
      cur += text.slice(i, j + 1)
      i = j
    } else if (c === ';') {
      out.push(cur.trim())
      cur = ''
    } else cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out.filter(Boolean)
}

const SOURCES = /^(numbers(_mt)?|zeros(_mt)?|values|system\.one|system\.numbers(_mt)?|system\.zeros(_mt)?)$/i
// Tokens whose answer changes between runs or servers.
// Answers that depend on the clock, the machine or the connection, not on the query.
const VOLATILE =
  /\b(getOSKernelVersion\b|getOSInformation\b|getServerPort\b|tid\b|zookeeperSessionUptime\b|UTCTimestamp\b|localtime\b|\w*QueryStartTime\w*|currentRequestURL\b|getClientHTTPHeader\b|connection_?id\b|displayName\b|hasThreadFuzzer\b|generateRandomStructure\b|rand\w*|now\w*|today|yesterday|generateUUID\w*|generateULID|generateSnowflakeID|randomString\w*|fuzzBits|hostName|fqdn|version|uptime|queryID|initialQueryID|serverUUID|currentUser|sleep\w*|getSetting|getServerSetting|buildId|tcpPort|timezone|serverTimezone|currentProfiles|currentRoles|enabledRoles|defaultRoles|getMacro|file|url|s3|hdfs|mysql|postgresql|remote\w*|cluster\w*|dictGet\w*|joinGet\w*|filesystem\w*|globalVariable|blockSize|blockNumber|rowNumberInAllBlocks|runningAccumulate|neighbor|ignore|identity|transactionID|initializeAggregation|catboostEvaluate|evalMLMethod|addressToLine\w*|addressToSymbol|demangle|trace\w*|SHOW|EXPLAIN|INTO\s+OUTFILE|FORMAT|SETTINGS|INFILE|system\.(?!one\b|numbers\b|zeros\b))/i

// A shuffle without a seed picks a random one, so it answers the same twice only when all elements are equal.
const UNSEEDED = /\barrayShuffle\(\[([^\]]*)\]\s*\)|\barrayPartialShuffle\(\[([^\]]*)\](?:\s*,\s*\d+)?\s*\)/gi
const randomShuffle = (sql: string) => [...sql.matchAll(UNSEEDED)].some((m) => new Set((m[1] ?? m[2] ?? '').split(',').map((x) => x.trim())).size > 1)

/** True when every FROM / JOIN source is a stateless one. */
function statelessSources(sql: string): boolean {
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+([\w.`]+)\s*(\()?/gi)) {
    const name = (m[1] as string).replace(/`/g, '')
    if (!SOURCES.test(name)) return false
  }
  return true
}

function harvest(dir: string): SqlCase[] {
  const cases: SqlCase[] = []
  const seen = new Set<string>()
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith('.sql'))
    .sort()) {
    const text = readFileSync(join(dir, f), 'utf8')
    // Statements in files that change settings or need state rely on them.
    if (/^\s*(SET|CREATE|INSERT|SYSTEM|USE|DROP)\b/im.test(text)) continue
    let n = 0
    for (const stmt of splitStatements(text)) {
      n++
      const sql = stmt.replace(/\s+/g, ' ').trim()
      if (!/^(SELECT|WITH)\b/i.test(sql) || sql.length > 1500) continue
      if (VOLATILE.test(sql) || !statelessSources(sql) || seen.has(sql)) continue
      seen.add(sql)
      cases.push({ id: `ch:${f.replace(/\.sql$/, '')}#${n}`, sql })
    }
  }
  return cases
}

/** Typed literals for function calls: one or two per common type family. */
const POOL = [
  '0',
  '1',
  '-5',
  '3.7',
  'toUInt64(18446744073709551615)',
  'toInt32(-42)',
  'toFloat32(1.5)',
  'toDecimal64(12.345, 3)',
  "'hello'",
  "''",
  "'2024-03-15'",
  "toDate('2024-03-15')",
  "toDateTime('2024-03-15 10:20:30', 'UTC')",
  "toDateTime64('2024-03-15 10:20:30.123', 3, 'UTC')",
  '[1, 2, 3]',
  "['a', 'b']",
  '[]',
  "(1, 'x')",
  "map('a', 1, 'b', 2)",
  'NULL',
  'toNullable(7)',
  "toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0')",
  "toIPv4('192.168.1.1')",
  'true',
]
const PAIRS = [
  ['1', '2'],
  ['10', '3'],
  ['3.5', '2'],
  ["'hello'", "'l'"],
  ["'abc'", '2'],
  ['[1, 2, 3]', '2'],
  ['[3, 1, 2]', '[2, 4]'],
  ["toDate('2024-03-15')", '7'],
  ["toDateTime('2024-03-15 10:20:30', 'UTC')", "'UTC'"],
  ["'day'", "toDate('2024-03-15')"],
  ["map('a', 1)", "'a'"],
  ['NULL', '1'],
]

function functionCases(functions: string[], aggregates: Set<string>): SqlCase[] {
  const cases: SqlCase[] = []
  for (const f of functions) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(f) || VOLATILE.test(f) || aggregates.has(f)) continue
    let n = 0
    cases.push({ id: `fn:${f}#${n++}`, sql: `SELECT ${f}()` })
    for (const a of POOL) cases.push({ id: `fn:${f}#${n++}`, sql: `SELECT ${f}(${a})` })
    for (const [a, b] of PAIRS) cases.push({ id: `fn:${f}#${n++}`, sql: `SELECT ${f}(${a}, ${b})` })
  }
  return cases
}

function aggregateCases(aggregates: Set<string>): SqlCase[] {
  const cases: SqlCase[] = []
  for (const f of [...aggregates].sort()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(f) || VOLATILE.test(f)) continue
    const args = ['number', 'toFloat64(number) / 3', 'toString(number)', 'number, number % 3', 'number % 2 = 0']
    for (const [n, a] of args.entries()) cases.push({ id: `agg:${f}#${n}`, sql: `SELECT ${f}(${a}) FROM numbers(10)` })
  }
  return cases
}

function clauseCases(): SqlCase[] {
  const wheres = ['', 'WHERE number % 3 = 1', 'WHERE number > 5 AND number < 15', "WHERE toString(number) LIKE '1%'"]
  const groups = [
    ['number', ''],
    ['number % 4 AS k, count() AS c, sum(number) AS s', 'GROUP BY k'],
    ['number % 3 AS k, groupArray(number) AS a', 'GROUP BY k WITH TOTALS'],
    ['number % 2 AS k, avg(number) AS a', 'GROUP BY k HAVING a > 5'],
  ]
  const orders = ['ORDER BY 1', 'ORDER BY 1 DESC', 'ORDER BY 1 DESC LIMIT 3', 'ORDER BY 1 LIMIT 2 OFFSET 1']
  const cases: SqlCase[] = []
  let n = 0
  for (const w of wheres)
    for (const [sel, g] of groups)
      for (const o of orders) cases.push({ id: `clause:${n++}`, sql: `SELECT ${sel} FROM numbers(20) ${w} ${g} ${o}`.replace(/\s+/g, ' ') })
  const extra = [
    'SELECT number, sum(number) OVER (ORDER BY number) AS s FROM numbers(10) ORDER BY number',
    'SELECT number % 3 AS k, number, row_number() OVER (PARTITION BY k ORDER BY number DESC) AS r FROM numbers(12) ORDER BY k, r',
    'SELECT number, lagInFrame(number) OVER (ORDER BY number ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS l FROM numbers(6) ORDER BY number',
    'SELECT arrayJoin([1, 2, 3]) AS x, x * 2 ORDER BY x',
    'SELECT x, y FROM (SELECT number AS x FROM numbers(5)) AS a INNER JOIN (SELECT number AS y FROM numbers(3, 5)) AS b ON x = y ORDER BY x',
    'SELECT x FROM (SELECT number AS x FROM numbers(5)) AS a LEFT JOIN (SELECT number AS y FROM numbers(3)) AS b ON x = y WHERE y = 0 ORDER BY x',
    'SELECT number FROM numbers(10) WHERE number IN (SELECT number * 2 FROM numbers(5)) ORDER BY number',
    'SELECT number FROM numbers(5) UNION ALL SELECT number + 100 FROM numbers(2) ORDER BY number',
    'SELECT DISTINCT number % 3 AS d FROM numbers(10) ORDER BY d',
    'SELECT number % 3 AS k, number FROM numbers(10) ORDER BY k, number LIMIT 1 BY k',
    "SELECT toStartOfHour(toDateTime(1700000000 + number * 1000, 'UTC')) AS h, count() FROM numbers(20) GROUP BY h ORDER BY h",
    'SELECT number AS n FROM numbers(3) ORDER BY n WITH FILL TO 6',
    'WITH 5 AS five SELECT number + five FROM numbers(3) ORDER BY 1',
    'WITH t AS (SELECT number AS x FROM numbers(4)) SELECT sum(x), max(x) FROM t',
    'SELECT (SELECT max(number) FROM numbers(7)) AS m',
    'SELECT count() FROM numbers(100) WHERE number % 7 = 0',
    "SELECT * FROM values('a UInt8, b String', (1, 'x'), (2, 'y')) ORDER BY a",
    "SELECT number, multiIf(number < 3, 'low', number < 6, 'mid', 'high') FROM numbers(9) ORDER BY number",
    "SELECT CASE number WHEN 1 THEN 'one' WHEN 2 THEN 'two' ELSE 'many' END FROM numbers(4) ORDER BY number",
    'SELECT quantileExact(0.5)(number), quantilesExact(0.25, 0.75)(number) FROM numbers(101)',
    'SELECT groupArray(3)(number), groupUniqArray(number % 3) FROM numbers(10)',
    'SELECT sumIf(number, number % 2 = 0), countIf(number > 4), avgIf(number, number < 5) FROM numbers(10)',
    'SELECT argMax(number, number % 4), argMin(number, -number) FROM numbers(10)',
    "SELECT tuple(1, 'a').1, (1, 2) < (1, 3), [1, 2] = [1, 2]",
    'SELECT toTypeName(1 + 1.5), toTypeName(toUInt8(1) + toInt8(1)), toTypeName(toUInt64(1) * 2)',
  ]
  for (const sql of extra) cases.push({ id: `clause:${n++}`, sql })
  return cases
}

function schemaCases(tables: string[]): SqlCase[] {
  return tables.map((t) => ({
    id: `schema:${t}`,
    sql: `SELECT * FROM ${t
      .split('.')
      .map((p) => `\`${p}\``)
      .join('.')} LIMIT 0`,
    metaOnly: true,
  }))
}

async function main() {
  const dir = arg('ch-tests')
  const bin = arg('bin')
  if (!dir || !bin) throw new Error('pass --ch-tests <checkout>/tests/queries/0_stateless --bin <clickhouse>')
  const local = (q: string) =>
    execFileSync(bin, ['local', '-q', q], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((l) => l.split('\t'))
  // Real functions only: aliases repeat the cases under another name.
  const fns = local("SELECT name, is_aggregate FROM system.functions WHERE alias_to = '' ORDER BY name FORMAT TSV")
  const aggregates = new Set(fns.filter((f) => f[1] === '1').map((f) => f[0] as string))
  const functions = fns.filter((f) => f[1] === '0').map((f) => f[0] as string)
  const oracle = JSON.parse(readFileSync(join(ROOT, 'corpus/oracle/26.10.json'), 'utf8')) as { tables: string[] }
  const systemTables = oracle.tables.filter((t) => /^(system|information_schema|INFORMATION_SCHEMA)\./.test(t))
  const cases = [
    ...harvest(dir),
    ...functionCases(functions, aggregates),
    ...aggregateCases(aggregates),
    ...clauseCases(),
    ...schemaCases(systemTables),
  ].filter((c) => !randomShuffle(c.sql))
  const ids = new Set<string>()
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate id ${c.id}`)
    ids.add(c.id)
  }
  mkdirSync(join(ROOT, 'corpus/sql'), { recursive: true })
  writeFileSync(
    OUT,
    `{"note":"ch:* cases come from ClickHouse tests/queries/0_stateless (Apache-2.0)","cases":[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`
  )
  const by = (p: string) => cases.filter((c) => c.id.startsWith(p)).length
  console.log(`${cases.length} candidates -> ${OUT}`, { ch: by('ch:'), fn: by('fn:'), agg: by('agg:'), clause: by('clause:'), schema: by('schema:') })
}

if (import.meta.main) await main()
