#!/usr/bin/env bun
/** Debug: run one corpus query on the engine for a version. bun scripts/run-one.ts <version> <id> */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { classify, type Oracle, runCorpusEntry } from './lib/compare'
import { loadCorpus } from './lib/corpus'

const [version = '24.8', id = ''] = process.argv.slice(2)
const o: Oracle = JSON.parse(readFileSync(join(import.meta.dir, '../corpus/oracle', `${version}.json`), 'utf8'))
const entry = loadCorpus().queries.find((q) => q.id === id)
if (!entry) throw new Error(`no corpus entry ${id}`)
const r = runCorpusEntry(entry, o)
console.log(
  JSON.stringify(
    { plan: r.plan, error: r.error, meta: r.result?.meta, rows: r.result?.rows.slice(0, 5), nrows: r.result?.rows.length, want: o.queries[id] },
    (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Map ? Object.fromEntries(v) : v),
    1
  )
)
console.log(classify(entry, o))
