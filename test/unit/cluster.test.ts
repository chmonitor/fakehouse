import { describe, expect, test } from 'bun:test'
import { json, query } from './http'

const env = { INSTANCES: '3' }

describe('simulated cluster', () => {
  test('system.clusters lists every instance', async () => {
    const r = await json("SELECT shard_num, replica_num, host_name FROM system.clusters WHERE cluster = 'default' ORDER BY shard_num, replica_num", { env })
    expect(r.rows).toBe(3)
    expect(new Set(r.data.map((x) => x.host_name)).size).toBe(3)
  })

  test('each /i/N path is a different server', async () => {
    const names = await Promise.all([0, 1, 2].map(async (i) => (await query('SELECT hostName()', { env, path: `/i/${i}` })).body))
    expect(new Set(names).size).toBe(3)
  })

  test('the instance can also come from the database parameter the web client sends', async () => {
    // @clickhouse/client turns a URL path of /i/2 into database=i/2 on the root path.
    const a = await query('SELECT hostName()', { env, search: { database: 'i/2' } })
    const b = await query('SELECT hostName()', { env, path: '/i/2' })
    const root = await query('SELECT hostName()', { env })
    expect(a.body).toBe(b.body)
    expect(a.body).not.toBe(root.body)
  })

  test('an instance past the end is an error', async () => {
    expect((await query('SELECT 1', { env, path: '/i/9' })).status).not.toBe(200)
  })

  test('clusterAllReplicas fans out to every instance', async () => {
    const r = await json("SELECT hostName() AS h, count() AS c FROM clusterAllReplicas('default', system.one) GROUP BY h", { env })
    expect(r.rows).toBe(3)
  })

  test('per-instance versions', async () => {
    const e = { INSTANCES: '2', MOCK_CLICKHOUSE_VERSION: '25.8,24.8' }
    expect((await query('SELECT version()', { env: e, path: '/i/0' })).body).toBe('25.8.33.6\n')
    expect((await query('SELECT version()', { env: e, path: '/i/1' })).body).toBe('24.8.14.39\n')
  })

  test('a down instance refuses requests and breaks fan-out unless skip_unavailable_shards', async () => {
    const e = { INSTANCES: '3', DOWN_INSTANCES: '2' }
    expect((await query('SELECT 1', { env: e, path: '/i/2' })).status).toBe(502)
    const fan = "SELECT count() AS c FROM clusterAllReplicas('default', system.one)"
    const broken = await query(fan, { env: e })
    expect(broken.headers.get('x-clickhouse-exception-code')).toBe('279')
    const r = await json(fan, { env: e, search: { skip_unavailable_shards: '1' } })
    expect(r.data).toEqual([{ c: 2 }])
  })

  test('an unknown cluster name is error 701', async () => {
    const r = await query("SELECT * FROM clusterAllReplicas('nope', system.one)", { env })
    expect(r.headers.get('x-clickhouse-exception-code')).toBe('701')
  })
})
