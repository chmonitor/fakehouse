import { describe, expect, test } from 'bun:test'
import { parseClusterConfig } from '../../src/cluster'
import { profileFor } from '../../src/data/schema'
import { columnDemand, runSql } from '../../src/engine/run'
import { parse } from '../../src/sql/parser'

// Fixture tables build only the columns a statement mentions. These tests pin
// the two things that must hold for that to be invisible to clients.
const cluster = parseClusterConfig({ MOCK_CLICKHOUSE_VERSION: '25.8', INSTANCES: '3' }, '25.8')
const now = 1_765_000_000

describe('column demand', () => {
  test('collects identifiers, including dotted nested column names', () => {
    const d = columnDemand(parse('SELECT key.names AS k, count() FROM system.dictionaries WHERE database = {db:String}'))
    expect(d).not.toBeNull()
    expect([...(d as Set<string>)]).toEqual(expect.arrayContaining(['key.names', 'key', 'names', 'database']))
  })

  test('a star in the output needs every column', () => {
    expect(columnDemand(parse('SELECT * FROM system.metric_log'))).toBeNull()
    expect(columnDemand(parse("SELECT COLUMNS('^CurrentMetric_') FROM system.metric_log"))).toBeNull()
    expect(columnDemand(parse('SELECT * FROM (SELECT * FROM system.parts)'))).toBeNull()
    expect(columnDemand(parse('SELECT name FROM system.tables WHERE (database, name) IN (SELECT * FROM system.tables)'))).toBeNull()
    // DISTINCT * compares whole rows, so narrowing would change the count.
    expect(columnDemand(parse('SELECT count() FROM (SELECT DISTINCT * FROM system.parts)'))).toBeNull()
  })

  test('a star in a CTE or FROM subquery only needs the names used outside it', () => {
    const d = columnDemand(parse('WITH q AS (SELECT *, 1 AS one FROM system.query_log) SELECT query_id, one FROM q WHERE type = 2'))
    expect(d).not.toBeNull()
    expect(d?.has('query_id')).toBe(true)
    expect(d?.has('type')).toBe(true)
    expect(d?.has('read_rows')).toBe(false)
  })

  test('a narrowed CTE star returns the same values as a full read', () => {
    const opts = { cluster, instance: 0, now }
    const viaCte = runSql('WITH q AS (SELECT * FROM system.query_log) SELECT query_id, read_rows FROM q ORDER BY query_id', opts)
    const direct = runSql('SELECT query_id, read_rows FROM (SELECT * FROM system.query_log) ORDER BY query_id', opts)
    const full = runSql('SELECT * FROM system.query_log', opts)
    const [id, rr] = ['query_id', 'read_rows'].map((n) => full.cols.findIndex((c) => c.name === n)) as [number, number]
    const expected = full.rows.map((r) => [r[id], r[rr]]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    expect(viaCte.rows).toEqual(expected)
    expect(direct.rows).toEqual(expected)
  })

  test('values do not depend on which columns a query reads', () => {
    const opts = { cluster, instance: 0, now }
    const all = runSql('SELECT * FROM system.metric_log', opts)
    const some = runSql('SELECT event_time, CurrentMetric_Query, ProfileEvent_Query FROM system.metric_log', opts)
    const idx = ['event_time', 'CurrentMetric_Query', 'ProfileEvent_Query'].map((n) => all.cols.findIndex((c) => c.name === n))
    expect(some.rows).toEqual(all.rows.map((r) => idx.map((i) => r[i])))
  })

  test('a narrow read of a wide table returns every row', () => {
    const r = runSql('SELECT count() FROM system.metric_log', { cluster, instance: 0, now })
    expect(Number(r.rows[0]?.[0])).toBeGreaterThan(100)
  })
})

// Log history must reach the dashboard's longest preset (12M+) while the newest
// row stays inside a 24h view, otherwise long or short presets render empty.
const THIRTY_FIVE_MONTHS = 35 * 30 * 86400
const TIME_COLUMNS = ['event_time', 'timestamp', 'start_time', 'finish_date']

describe('history window', () => {
  const profile = profileFor('25.8')
  for (const full of profile.systemTables.filter((t) => t.endsWith('_log'))) {
    const table = full.slice('system.'.length)
    test(`${table} spans three years and ends now`, () => {
      const cols = profile.columns[full] ?? []
      const hit = TIME_COLUMNS.map((name) => cols.find(([c]) => c === name)).find(Boolean) as [string, string] | undefined
      expect(hit).toBeDefined()
      const [col, type] = hit as [string, string]
      const r = runSql(`SELECT min(${col}) AS lo, max(${col}) AS hi FROM system.${table}`, { cluster, instance: 0, now })
      const inDays = type === 'Date' || type.startsWith('Date32')
      const secs = (v: unknown) => Number(v) * (inDays ? 86400 : 1)
      const oldest = secs(r.rows[0]?.[0])
      const newest = secs(r.rows[0]?.[1])
      expect(now - oldest).toBeGreaterThanOrEqual(THIRTY_FIVE_MONTHS)
      expect(now - newest).toBeLessThanOrEqual(inDays ? 86400 : 60)
    })
  }
})
