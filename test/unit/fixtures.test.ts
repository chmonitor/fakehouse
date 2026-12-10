import { describe, expect, test } from 'bun:test'
import { parseClusterConfig } from '../../src/cluster'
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

  test('star and COLUMNS() need every column', () => {
    expect(columnDemand(parse('SELECT * FROM system.metric_log'))).toBeNull()
    expect(columnDemand(parse("SELECT COLUMNS('^CurrentMetric_') FROM system.metric_log"))).toBeNull()
    expect(columnDemand(parse('SELECT n FROM (SELECT * FROM system.parts)'))).toBeNull()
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
