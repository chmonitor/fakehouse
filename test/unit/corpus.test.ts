import { describe, expect, test } from 'bun:test'
import { classify, oracleSets } from '../../scripts/lib/compare'
import { loadCorpus } from '../../scripts/lib/corpus'
import { parse } from '../../src/sql/parser'
import { loadOracle, VERSIONS } from './oracle'

const corpus = loadCorpus()

test('every corpus query parses', () => {
  const failures: string[] = []
  for (const q of corpus.queries) {
    const sqls = typeof q.sql === 'string' ? [q.sql] : q.sql.map((v) => v.sql)
    for (const sql of sqls) {
      try {
        // {x:Identifier} is substituted before parsing, as runSql does.
        parse(sql.replace(/\{\s*\w+\s*:\s*Identifier\s*\}/g, 'x'))
      } catch (e) {
        failures.push(`${q.id}: ${(e as Error).message}`)
      }
    }
  }
  expect(failures).toEqual([])
})

// chmonitor's dashboards only work if every query returns the column names
// and types a real server of that version returns (or the same error).
describe.each(VERSIONS)('corpus vs ClickHouse %s oracle', (v) => {
  const o = loadOracle(v)
  const sets = oracleSets(o)
  test('no query mismatches the recorded oracle', () => {
    const mismatches = corpus.queries.map((q) => classify(q, o, sets)).filter((r) => r.verdict === 'mismatch')
    expect(mismatches.map((m) => `${m.id}: ${m.detail}`)).toEqual([])
  }, 120_000)
})
