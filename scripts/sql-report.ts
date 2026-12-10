#!/usr/bin/env bun
/**
 * Run the SQL suite on fakehouse and compare with the recorded oracles.
 *
 *   bun scripts/sql-report.ts            pass rate and the largest failure groups
 *   bun scripts/sql-report.ts --write    also write corpus/sql/baseline/<version>.json
 *
 * The baseline lists the cases that pass. test/unit/sql-suite.test.ts fails when
 * one of them stops passing, so coverage only moves forward.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { baselinePath, difference, loadBaseline, loadSqlOracle, loadSuite, runOnFakehouse } from './lib/sql-suite'

const write = process.argv.includes('--write')
const ORACLES = join(import.meta.dir, '../corpus/sql/oracle')
const versions = existsSync(ORACLES) ? readdirSync(ORACLES).map((f) => f.replace(/\.json$/, '')) : []
const cases = loadSuite()

/** Group a case by source and, for functions, by name. */
const group = (id: string) => (/^(fn|agg):/.test(id) ? id.slice(0, id.indexOf('#')) : id.slice(0, id.indexOf(':')))

for (const version of versions.sort()) {
  const oracle = loadSqlOracle(version)
  const before = new Set(loadBaseline(version))
  const passing: string[] = []
  const failures = new Map<string, number>()
  const reasons = new Map<string, number>()
  let total = 0
  for (const c of cases) {
    const want = oracle.results[c.id]
    if (!want) continue
    total++
    const why = difference(want, await runOnFakehouse(c, oracle.version), c.metaOnly)
    if (!why) {
      passing.push(c.id)
      continue
    }
    failures.set(group(c.id), (failures.get(group(c.id)) ?? 0) + 1)
    const reason = why.replace(/\d+/g, 'N').slice(0, 60)
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  }
  const lost = [...before].filter((id) => oracle.results[id] && !passing.includes(id))
  console.log(
    `\n## ${oracle.version}: ${passing.length}/${total} pass (${((100 * passing.length) / Math.max(1, total)).toFixed(1)}%), baseline ${before.size}, regressions ${lost.length}`
  )
  const top = (m: Map<string, number>) =>
    [...m]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([k, n]) => `  ${String(n).padStart(5)}  ${k}`)
      .join('\n')
  console.log(`largest failure groups:\n${top(failures)}\nreasons:\n${top(reasons)}`)
  if (lost.length) console.log(`regressions:\n${lost.slice(0, 30).join('\n')}`)
  if (write) {
    mkdirSync(dirname(baselinePath(version)), { recursive: true })
    writeFileSync(baselinePath(version), `[\n${passing.map((id) => JSON.stringify(id)).join(',\n')}\n]\n`)
  }
}
