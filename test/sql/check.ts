import { describe, expect, test } from 'bun:test'
import { difference, loadBaseline, loadSqlOracle, loadSuite, runOnFakehouse } from '../../scripts/lib/sql-suite'

// The SQL suite holds standalone queries whose answers do not depend on table
// data (ClickHouse's own tests, every function over typed literals, clause
// grids, system table schemas). The baseline lists the cases fakehouse answers
// exactly like the real server; none of them may regress.
// One test file per version, so `bun test test/sql --parallel` and CI run versions side by side.
export function checkSqlVersion(version: string) {
  describe(`SQL suite on ${version}`, () => {
    test('every baseline case still matches the real server', async () => {
      const cases = new Map(loadSuite().map((c) => [c.id, c]))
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
}
