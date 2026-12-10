#!/usr/bin/env bun
/** Classify every corpus query on every recorded version (offline). */
import { readdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { classify, type Oracle, oracleSets } from './lib/compare'
import { loadCorpus } from './lib/corpus'

const ROOT = join(import.meta.dir, '..')
const corpus = loadCorpus()
const only = process.argv[2]
const report: Record<string, unknown> = {}
for (const f of readdirSync(join(ROOT, 'corpus/oracle')).filter((x) => x.endsWith('.json')).sort()) {
  if (only && !f.startsWith(only)) continue
  const o: Oracle = JSON.parse(readFileSync(join(ROOT, 'corpus/oracle', f), 'utf8'))
  const sets = oracleSets(o)
  const outcomes = corpus.queries.map((q) => {
    if (process.env.TRACE) writeSync(2, `${q.id}\n`)
    const t0 = performance.now()
    const r = classify(q, o, sets)
    const ms = performance.now() - t0
    if (ms > 500) writeSync(2, `slow ${q.id} ${ms.toFixed(0)}ms\n`)
    return r
  })
  const counts: Record<string, number> = {}
  for (const x of outcomes) counts[x.verdict] = (counts[x.verdict] ?? 0) + 1
  console.log(o.version, JSON.stringify(counts))
  report[o.version] = outcomes.filter((x) => x.verdict === 'mismatch' || x.verdict === 'known-gap')
}
writeFileSync(process.env.REPORT ?? '/dev/stdout', `${JSON.stringify(report, null, 1)}\n`)
