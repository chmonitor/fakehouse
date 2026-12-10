import { describe, expect, test } from 'bun:test'
import { json, query } from './http'

// Drivers send a fixed probe when they connect; if any function in it is
// missing, the driver cannot connect at all.
describe('driver connect probes', () => {
  // clickhouse-go v2 over HTTP. Values recorded from the official binaries.
  const REVISION: Record<string, number> = { '23.3': 54472, '24.8': 54502, '25.8': 54533, '26.10': 54516 }
  for (const [version, revision] of Object.entries(REVISION)) {
    if (version === '23.3') continue
    test(`clickhouse-go probe on ${version}`, async () => {
      const r = await json("SELECT displayName(), version(), revision(), serverTimezone(), toUInt8(getSetting('readonly'))", {
        headers: { 'X-ClickHouse-Version': version },
      })
      expect(r.meta.map((m) => m.type)).toEqual(['String', 'String', 'UInt32', 'String', 'UInt8'])
      const row = Object.values(r.data[0] as object)
      expect(row[2]).toBe(revision)
      expect(row[4]).toBe(0)
    })
  }

  test('clickhouse-go probe fails on 23.3 as on the real server, which lacks serverTimezone()', async () => {
    const r = await query("SELECT displayName(), version(), revision(), serverTimezone(), toUInt8(getSetting('readonly'))", {
      headers: { 'X-ClickHouse-Version': '23.3' },
    })
    expect(r.body).toContain('Code: 46.')
  })

  test('getSetting types values like ClickHouse does', async () => {
    const r = await json(
      "SELECT toTypeName(getSetting('max_execution_time')) AS a, toTypeName(getSetting('use_uncompressed_cache')) AS b, getSetting('max_threads') AS c, getSetting('load_balancing') AS d",
      { headers: { 'X-ClickHouse-Version': '25.8' } }
    )
    expect(r.data[0]).toEqual({ a: 'Float64', b: 'Bool', c: 16, d: 'random' })
  })

  test('getSetting reads the request settings', async () => {
    const r = await json("SELECT getSetting('max_threads') AS t", { search: { max_threads: '4' } })
    expect(r.data[0]).toEqual({ t: 4 })
  })

  test('queryID() is the query_id the client sent', async () => {
    const r = await json('SELECT queryID() AS q', { search: { query_id: 'probe-42' } })
    expect(r.data[0]).toEqual({ q: 'probe-42' })
  })

  test('getSetting of an unknown setting is error 115', async () => {
    await expect(json("SELECT getSetting('no_such_setting')")).rejects.toThrow(/Code: 115/)
  })
})
