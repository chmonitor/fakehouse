import { expect, test } from 'bun:test'
import { parseClusterConfig } from '../../src/cluster'
import { runSql } from '../../src/engine/run'

// JOIN ON equalities go through a hash index. The index only narrows which
// right rows are checked; these cases would silently lose rows if it ever
// decided equality differently from the ON condition itself.
const cluster = parseClusterConfig({ INSTANCES: '1', MOCK_CLICKHOUSE_VERSION: '25.8' }, '25.8')
const run = (sql: string) => runSql(sql, { cluster, instance: 0, now: 1_796_900_000 }).rows

test('keys of different integer widths still meet', () => {
  // toUInt64 values are bigints in the engine, toUInt8 values are numbers.
  const r = run(
    'SELECT a.n, b.m FROM (SELECT toUInt8(number) AS n FROM numbers(3)) a JOIN (SELECT toUInt64(number) AS m FROM numbers(3)) b ON a.n = b.m ORDER BY a.n'
  )
  expect(r.map((x) => Number(x[0]))).toEqual([0, 1, 2])
})

test('conditions beyond the equality still filter, and LEFT keeps unmatched rows', () => {
  const r = run(
    'SELECT a.n, b.m FROM (SELECT number AS n FROM numbers(4)) a LEFT JOIN (SELECT number AS m FROM numbers(4)) b ON a.n = b.m AND b.m % 2 = 0 ORDER BY a.n'
  )
  expect(r.map((x) => [Number(x[0]), Number(x[1])])).toEqual([
    [0, 0],
    [1, 0],
    [2, 2],
    [3, 0],
  ])
})

test('every matching right row joins, in right-table order', () => {
  const r = run('SELECT a.k, b.v FROM (SELECT 1 AS k) a JOIN (SELECT 1 AS k, number AS v FROM numbers(3)) b ON a.k = b.k')
  expect(r.map((x) => Number(x[1]))).toEqual([0, 1, 2])
})

test('a system.columns to system.tables join is cheap', () => {
  // chmonitor's cost estimator joins these two; a nested loop took ~500 ms, far over the 10 ms CPU budget.
  const t0 = performance.now()
  const r = run(
    "SELECT c.name, any(t.total_rows) FROM system.columns c INNER JOIN system.tables t ON t.database = c.database AND t.name = c.table WHERE c.database = 'system' AND c.table = 'query_log' GROUP BY c.name"
  )
  expect(r.length).toBeGreaterThan(10)
  expect(performance.now() - t0).toBeLessThan(200)
})
