/**
 * Differential tests against a live ClickHouse server:
 *
 *   CLICKHOUSE_HOST=http://localhost:8123 CLICKHOUSE_USER=default bun test test/differential --isolate
 *
 * Records the server (schema, formats, errors, every corpus query) and runs the
 * same requests through fakehouse emulating that version. Without
 * CLICKHOUSE_HOST the suite reports "differential: pending server".
 *
 * An attached server is only read from. Its system log tables should hold some
 * activity; `bun scripts/differential.ts <binary>` starts and seeds a
 * throwaway server instead.
 */

import { expect, test } from 'bun:test'
import { ClickHouseServer } from '../../scripts/lib/clickhouse-server'
import type { Oracle } from '../../scripts/lib/compare'
import { diffOracle, markdown } from '../../scripts/lib/report'
import { record } from '../../scripts/record-oracle'
import { SUPPORTED_VERSIONS } from '../../src/data/schema'

const host = process.env.CLICKHOUSE_HOST

if (!host) {
  test.skip('differential: pending server (set CLICKHOUSE_HOST)', () => {})
} else {
  test('fakehouse matches the live server', async () => {
    const server = ClickHouseServer.attach(host, { user: process.env.CLICKHOUSE_USER ?? 'default', password: process.env.CLICKHOUSE_PASSWORD ?? '' })
    const live = (await record(server)) as unknown as Oracle
    const [major, minor] = live.version.split('.')
    // fakehouse emulates the nearest recorded version at or below the server's.
    expect(SUPPORTED_VERSIONS.length).toBeGreaterThan(0)
    const report = await diffOracle(live)
    console.log(`differential vs ${major}.${minor}:\n${markdown([report])}`)
    expect(report.problems.filter((p) => p.verdict === 'mismatch').map((p) => `${p.id}: ${p.detail}`)).toEqual([])
    expect(report.formats.filter((x) => !x.ok).map((x) => `${x.id}: ${x.detail}`)).toEqual([])
    expect(report.errors.filter((x) => !x.ok).map((x) => `${x.id}: ${x.detail}`)).toEqual([])
  }, 600_000)
}
