import { describe, expect, test } from 'bun:test'
import { compareErrors, compareFormats } from '../../scripts/lib/compare'
import { loadOracle, VERSIONS } from './oracle'

// Clients parse these bytes directly, so every text format must match the
// real server byte for byte (timing statistics masked).
describe.each(VERSIONS)('ClickHouse %s', (v) => {
  const o = loadOracle(v)
  test('every text format matches the oracle', async () => {
    const out = await compareFormats(o)
    expect(out.length).toBeGreaterThan(60)
    expect(out.filter((x) => !x.ok).map((x) => `${x.id}: ${x.detail}`)).toEqual([])
  })
  test('error probes match status, headers, code and message', async () => {
    const out = await compareErrors(o)
    expect(out.length).toBe(8)
    expect(out.filter((x) => !x.ok).map((x) => `${x.id}: ${x.detail}`)).toEqual([])
  })
})
