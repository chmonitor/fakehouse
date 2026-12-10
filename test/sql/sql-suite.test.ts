import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { difference, loadBaseline, loadSqlOracle, loadSuite, runOnFakehouse } from '../../scripts/lib/sql-suite'

// Not part of `pnpm test`: it runs ~27k queries (about 20 s). `pnpm test:sql` and CI run it.

// The SQL suite holds standalone queries whose answers do not depend on table
// data (ClickHouse's own tests, every function over typed literals, clause
// grids, system table schemas). The baseline lists the cases fakehouse answers
// exactly like the real server; none of them may regress.
const ORACLES = join(import.meta.dir, '../../corpus/sql/oracle')
const versions = existsSync(ORACLES) ? readdirSync(ORACLES).map((f) => f.replace(/\.json$/, '')) : []
const cases = new Map(loadSuite().map((c) => [c.id, c]))

describe.each(versions)('SQL suite on %s', (version) => {
  test('every baseline case still matches the real server', async () => {
    const oracle = loadSqlOracle(version)
    const failures: string[] = []
    for (const id of loadBaseline(version)) {
      const c = cases.get(id)
      const want = oracle.results[id]
      if (!c || !want) {
        failures.push(`${id}: in the baseline but not in the suite`)
        continue
      }
      const why = difference(want, await runOnFakehouse(c, oracle.version), c.metaOnly)
      if (why) failures.push(`${id}: ${why}`)
    }
    expect(failures).toEqual([])
  }, 120_000)
})
