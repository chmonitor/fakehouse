// Drives fakehouse with the official JS client. Read-only, so it is safe against the live deployment.
import { describe, expect, test } from 'bun:test'
import { type ClickHouseClient, createClient } from '@clickhouse/client'

const URL_ = process.env.FAKEHOUSE_URL
const suite = URL_ ? describe : describe.skip

function client(extra: Record<string, unknown> = {}): ClickHouseClient {
  return createClient({ url: URL_, request_timeout: 30_000, ...extra })
}

async function rows<T>(c: ClickHouseClient, query: string, query_params?: Record<string, unknown>): Promise<T[]> {
  const rs = await c.query({ query, format: 'JSONEachRow', query_params })
  return (await rs.json()) as T[]
}

suite('@clickhouse/client against fakehouse', () => {
  test('ping succeeds, as chmonitor health checks rely on it', async () => {
    const c = client()
    const res = await c.ping()
    expect(res.success).toBe(true)
    await c.close()
  })

  test('version() is a dotted ClickHouse version', async () => {
    const c = client()
    const [r] = await rows<{ v: string }>(c, 'SELECT version() AS v')
    expect(r?.v).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
    await c.close()
  })

  test('typed columns decode to the right JS values', async () => {
    const c = client()
    const rs = await c.query({
      query: `SELECT toUInt64(18446744073709551615) AS u, 'héllo' AS s, [1, 2, 3] AS a,
        toDateTime('2024-01-02 03:04:05', 'UTC') AS dt, CAST(NULL AS Nullable(Int32)) AS n,
        toDecimal64(1.25, 2) AS d`,
      format: 'JSONEachRow',
      // 25.8+ stops quoting 64-bit ints by default; ask for the quoted form so precision survives JS.
      clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
    })
    const [r] = (await rs.json()) as Record<string, unknown>[]
    // Quoted, so it is not rounded by a JS double.
    expect(r?.u).toBe('18446744073709551615')
    expect(r?.s).toBe('héllo')
    expect(r?.a).toEqual([1, 2, 3])
    expect(r?.dt).toBe('2024-01-02 03:04:05')
    expect(r?.n).toBeNull()
    expect(String(r?.d)).toBe('1.25')
    // The type names in meta are what typed clients branch on.
    const meta = await (
      await c.query({ query: 'SELECT toUInt64(1) AS u, [1] AS a, CAST(NULL AS Nullable(Int32)) AS n, toDecimal64(1.25, 2) AS d', format: 'JSON' })
    ).json<{ meta: { name: string; type: string }[] }>()
    expect(meta.meta?.map((m) => m.type)).toEqual(['UInt64', 'Array(UInt8)', 'Nullable(Int32)', 'Decimal(18, 2)'])
    await c.close()
  })

  test('query parameters are bound with their declared type', async () => {
    const c = client()
    const [r] = await rows<{ y: number }>(c, 'SELECT {x:UInt32} + 1 AS y', { x: 41 })
    expect(r?.y).toBe(42)
    await c.close()
  })

  test('instances are addressable by URL path and by database', async () => {
    const base = await rows<{ h: string }>(client(), 'SELECT hostName() AS h')
    const viaPath = client({ url: `${URL_}/i/1` })
    const viaDb = client({ database: 'i/1' })
    const [p] = await rows<{ h: string }>(viaPath, 'SELECT hostName() AS h')
    const [d] = await rows<{ h: string }>(viaDb, 'SELECT hostName() AS h')
    // Different hosts are what let a dashboard show a multi-node cluster.
    expect(p?.h).not.toBe(base[0]?.h)
    expect(d?.h).toBe(p?.h)
    await viaPath.close()
    await viaDb.close()
  })

  test('unknown table raises code 60 so clients can branch on it', async () => {
    const c = client()
    const err = await c.query({ query: 'SELECT * FROM default.no_such_table_e2e', format: 'JSONEachRow' }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as { code?: string }).code).toBe('60')
    await c.close()
  })

  test('cluster topology: 16 cluster rows, one ZooKeeper leader of 3', async () => {
    const c = client()
    const [cl] = await rows<{ n: string }>(c, "SELECT count() AS n FROM system.clusters WHERE cluster = 'default'")
    expect(Number(cl?.n)).toBe(16)
    const [zk] = await rows<{ leaders: string; total: string }>(c, 'SELECT countIf(is_leader = 1) AS leaders, count() AS total FROM system.zookeeper_info')
    expect([Number(zk?.leaders), Number(zk?.total)]).toEqual([1, 3])
    await c.close()
  })

  test('gzip response compression is decoded transparently', async () => {
    const c = client({ compression: { response: true } })
    const out = await rows<{ n: number }>(c, 'SELECT number AS n FROM numbers(1000)')
    expect(out.length).toBe(1000)
    expect(out[999]?.n).toBe(999)
    await c.close()
  })
})
