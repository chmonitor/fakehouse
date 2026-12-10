#!/usr/bin/env bun
/**
 * Run the SQL suite on fakehouse and compare with the recorded oracles.
 *
 *   bun scripts/sql-report.ts            pass rate and the largest failure groups
 *   bun scripts/sql-report.ts --write    also write corpus/sql/baseline/<version>.json
 *   bun scripts/sql-report.ts --only '^fn:toDecimal' --version 26.10   a subset (cannot be combined with --write)
 *
 * The baseline lists the cases that pass. test/unit/sql-suite.test.ts fails when
 * one of them stops passing, so coverage only moves forward.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { argCrashes } from '../src/engine/compile'
import { baselinePath, difference, loadBaseline, loadSqlOracle, loadSuite, runOnFakehouse } from './lib/sql-suite'

const argv = process.argv.slice(2)
const flag = (name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const write = argv.includes('--write')
const only = flag('--only')
const onlyVersion = flag('--version')
if (write && (only || onlyVersion)) throw new Error('--write needs the whole suite')
const ORACLES = join(import.meta.dir, '../corpus/sql/oracle')
const versions = (existsSync(ORACLES) ? readdirSync(ORACLES).map((f) => f.replace(/\.json$/, '')) : []).filter((v) => !onlyVersion || v === onlyVersion)
const onlyRe = only ? new RegExp(only) : null
const cases = loadSuite().filter((c) => !onlyRe || onlyRe.test(c.id))
const verbose = Boolean(onlyRe)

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
    if (verbose) console.log(`FAIL ${c.id}: ${why.slice(0, 200)}\n     ${c.sql.slice(0, 200)}`)
    const reason = why.replace(/\d+/g, 'N').slice(0, 60)
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  }
  const passed = new Set(passing)
  const lost = [...before].filter((id) => oracle.results[id] && (!onlyRe || onlyRe.test(id)) && !passed.has(id))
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
  const hidden = [...argCrashes].sort((a, b) => b[1] - a[1])
  if (hidden.length)
    console.log(
      `JS crashes reported as argument errors (engine bugs): ${hidden
        .slice(0, 20)
        .map(([f, n]) => `${f}:${n}`)
        .join(' ')}`
    )
  argCrashes.clear()
  if (write) {
    mkdirSync(dirname(baselinePath(version)), { recursive: true })
    writeFileSync(baselinePath(version), `[\n${passing.map((id) => JSON.stringify(id)).join(',\n')}\n]\n`)
  }
}
