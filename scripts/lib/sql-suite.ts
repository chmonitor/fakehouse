/**
 * The SQL suite: standalone queries (scripts/build-sql-suite.ts), what real
 * ClickHouse answered (scripts/record-sql-oracle.ts) and how fakehouse's
 * answer is compared with it.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { handle } from '../../src/index'

export interface SqlCase {
  id: string
  sql: string
  /** Compare column names and types only (fixture tables). */
  metaOnly?: boolean
}

/** An error code, or the column names, types and JSONCompact rows. */
export type SqlResult = { c: number } | { m: [string, string][]; d: unknown[][] }

export interface SqlOracle {
  version: string
  results: Record<string, SqlResult>
}

const DIR = join(import.meta.dir, '../../corpus/sql')

export function loadSuite(): SqlCase[] {
  return (JSON.parse(readFileSync(join(DIR, 'queries.json'), 'utf8')) as { cases: SqlCase[] }).cases
}

export function loadSqlOracle(version: string): SqlOracle {
  const oracle = JSON.parse(readFileSync(join(DIR, `oracle/${version}.json`), 'utf8')) as SqlOracle
  followClock(oracle)
  return oracle
}

// ClickHouse reads '0000-00-00 00:00:00' here as January 1 of the current year, so the
// recorded year is only right during the year it was recorded in.
function followClock(oracle: SqlOracle): void {
  const want = oracle.results['ch:01186_conversion_to_nullable#4']
  const row = want && 'd' in want ? want.d[2] : undefined
  if (row && /^20\d\d-01-01 00:00:00$/.test(String(row[0]))) row[0] = `${new Date().getFullYear()}-01-01 00:00:00`
}

export function baselinePath(version: string): string {
  return join(DIR, `baseline/${version}.json`)
}

export function loadBaseline(version: string): string[] {
  const p = baselinePath(version)
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as string[]) : []
}

/** Read a JSONCompact response, or the error code of a failed one. */
export function parseResponse(status: number, text: string): SqlResult | null {
  if (status !== 200) {
    const m = /Code: (\d+)\./.exec(text)
    return m ? { c: Number(m[1]) } : null
  }
  try {
    const j = JSON.parse(text) as { meta: { name: string; type: string }[]; data: unknown[][] }
    return { m: j.meta.map((x) => [x.name, x.type]), d: j.data }
  } catch {
    // An exception after the header was sent: not a stable answer.
    return null
  }
}

export const SUITE_SEARCH = { default_format: 'JSONCompact', output_format_json_quote_64bit_integers: '1' }

export async function runOnFakehouse(c: SqlCase, version: string): Promise<SqlResult | null> {
  const url = new URL('http://fakehouse.local/')
  for (const [k, v] of Object.entries(SUITE_SEARCH)) url.searchParams.set(k, v)
  const res = await handle(new Request(url, { method: 'POST', body: c.sql, headers: { 'X-ClickHouse-Version': version } }), {})
  return parseResponse(res.status, await res.text())
}

/** Why the two answers differ, or null when they match. */
export function difference(want: SqlResult, got: SqlResult | null, metaOnly = false): string | null {
  if (!got) return 'no parsable answer'
  if ('c' in want) return 'c' in got ? (got.c === want.c ? null : `error ${got.c}, want ${want.c}`) : `rows, want error ${want.c}`
  if ('c' in got) return `error ${got.c}`
  if (JSON.stringify(got.m) !== JSON.stringify(want.m)) return `meta ${JSON.stringify(got.m)}, want ${JSON.stringify(want.m)}`
  if (!metaOnly && JSON.stringify(got.d) !== JSON.stringify(want.d))
    return `data ${JSON.stringify(got.d).slice(0, 200)}, want ${JSON.stringify(want.d).slice(0, 200)}`
  return null
}
