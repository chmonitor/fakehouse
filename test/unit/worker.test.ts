import { describe, expect, test } from 'bun:test'
import { json, query } from './http'

describe('HTTP interface', () => {
  test('/ping answers Ok.', async () => {
    const r = await query('', { path: '/ping' })
    expect(r.body).toBe('Ok.\n')
  })

  test('default format is TabSeparated', async () => {
    const r = await query("SELECT 1 AS x, 'a' AS y")
    expect(r.body).toBe('1\ta\n')
    expect(r.headers.get('x-clickhouse-format')).toBe('TabSeparated')
  })

  test('default_format and the X-ClickHouse-Format header pick the format', async () => {
    expect((await query('SELECT 1 AS x', { search: { default_format: 'CSVWithNames' } })).body).toBe('"x"\n1\n')
    expect((await query('SELECT 1 AS x', { headers: { 'X-ClickHouse-Format': 'JSONEachRow' } })).body).toBe('{"x":1}\n')
  })

  test('POST body is the query, appended to ?query=', async () => {
    const r = await query('SELECT', { method: 'POST', body: '42 AS n' })
    expect(r.body).toBe('42\n')
  })

  test('param_* binds typed query parameters', async () => {
    const r = await json('SELECT {n:UInt32} + 1 AS n, {s:String} AS s', { search: { param_n: '41', param_s: 'hi' } })
    expect(r.data).toEqual([{ n: 42, s: 'hi' }])
  })

  test('a missing parameter is a ClickHouse error, not an empty result', async () => {
    const r = await query('SELECT {p:String}', { env: { MOCK_CLICKHOUSE_VERSION: '25.8' } })
    expect(r.status).toBe(500)
    expect(r.headers.get('x-clickhouse-exception-code')).toBe('456')
  })

  test('unknown settings are rejected with code 115', async () => {
    const r = await query('SELECT 1', { search: { no_such_setting: '1' } })
    expect(r.status).toBe(404)
    expect(r.body).toStartWith('Code: 115.')
  })

  test('known settings are accepted', async () => {
    expect((await query('SELECT 1', { search: { max_execution_time: '10', readonly: '1' } })).status).toBe(200)
  })

  test('unknown table is 404 with code 60', async () => {
    const r = await query('SELECT * FROM system.nope')
    expect(r.status).toBe(404)
    expect(r.headers.get('x-clickhouse-exception-code')).toBe('60')
  })

  test('INSERT is accepted and discarded; DDL is refused as readonly', async () => {
    const ins = await query('', { method: 'POST', search: { query: 'INSERT INTO analytics.events FORMAT JSONEachRow' }, body: '{"a":1}' })
    expect(ins.status).toBe(200)
    expect(ins.body).toBe('')
    const ddl = await query('DROP TABLE analytics.events', { method: 'POST' })
    expect(ddl.status).toBe(403)
    expect(ddl.body).toStartWith('Code: 164.')
  })

  test('MOCK_CH_KEY, when set, is required', async () => {
    const env = { MOCK_CH_KEY: 'k' }
    expect((await query('SELECT 1', { env })).status).toBe(401)
    expect((await query('SELECT 1', { env, headers: { 'X-ClickHouse-User': 'default', 'X-ClickHouse-Key': 'k' } })).status).toBe(200)
    expect((await query('SELECT 1', { env, headers: { Authorization: `Basic ${btoa('default:k')}` } })).status).toBe(200)
  })

  test('CORS preflight is answered', async () => {
    const r = await query('', { method: 'OPTIONS' })
    expect(r.status).toBe(204)
    expect(r.headers.get('access-control-allow-origin')).toBe('*')
  })

  test('the database parameter sets the current database', async () => {
    const r = await json('SELECT count() > 0 AS ok FROM events', { search: { database: 'analytics' } })
    expect(r.data).toEqual([{ ok: 1 }])
  })
})

describe('version matrix', () => {
  test.each([
    ['23.3', '23.3.22.3'],
    ['24.8', '24.8.14.39'],
    ['25.8', '25.8.33.6'],
    ['26.10', '26.10.2.103'],
  ])('MOCK_CLICKHOUSE_VERSION=%s reports %s', async (v, full) => {
    const r = await query('SELECT version()', { env: { MOCK_CLICKHOUSE_VERSION: v } })
    expect(r.body).toBe(`${full}\n`)
  })

  test('the X-ClickHouse-Version header overrides the configured version', async () => {
    const r = await query('SELECT version()', { env: { MOCK_CLICKHOUSE_VERSION: '25.8' }, headers: { 'X-ClickHouse-Version': '23.3' } })
    expect(r.body).toBe('23.3.22.3\n')
  })

  test('system tables follow the version schema', async () => {
    const cols = async (v: string) => (await json('SELECT * FROM system.parts LIMIT 1', { env: { MOCK_CLICKHOUSE_VERSION: v } })).meta.map((m) => m.name)
    const [old, recent] = [await cols('23.3'), await cols('26.10')]
    expect(recent.length).toBeGreaterThan(old.length)
  })

  test('64-bit integers are quoted in JSON before 25.8 only', async () => {
    const sql = 'SELECT toUInt64(1) AS n'
    expect((await query(`${sql} FORMAT JSONEachRow`, { env: { MOCK_CLICKHOUSE_VERSION: '24.8' } })).body).toBe('{"n":"1"}\n')
    expect((await query(`${sql} FORMAT JSONEachRow`, { env: { MOCK_CLICKHOUSE_VERSION: '25.8' } })).body).toBe('{"n":1}\n')
  })

  test('UInt64 arithmetic is exact', async () => {
    const r = await query('SELECT toUInt64(18446744073709551615 - number) FROM numbers(2)')
    expect(r.body).toBe('18446744073709551615\n18446744073709551614\n')
  })
})
