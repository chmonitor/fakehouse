#!/usr/bin/env bun
/** Compare every rendered format sample with the recorded oracle bodies. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseClusterConfig } from '../src/cluster'
import { runSql } from '../src/engine/run'
import { render } from '../src/formats/index'
import { formatProfile } from '../src/formats/profile'
import { parseVersion } from '../src/versions'
import { EMPTY_SELECT, TYPED_SELECT } from './lib/samples'

const ROOT = join(import.meta.dir, '..')
const maskElapsed = (s: string) => s.replace(/("elapsed": |<elapsed>)[0-9.e-]+/g, '$1X')
const firstDiff = (a: string, b: string) => {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return { at: i, want: JSON.stringify(a.slice(Math.max(0, i - 30), i + 50)), got: JSON.stringify(b.slice(Math.max(0, i - 30), i + 50)) }
}
let bad = 0
for (const f of readdirSync(join(ROOT, 'corpus/oracle')).filter((x) => x.endsWith('.json')).sort()) {
  const o = JSON.parse(readFileSync(join(ROOT, 'corpus/oracle', f), 'utf8'))
  const cluster = parseClusterConfig({ INSTANCES: '1', MOCK_CLICKHOUSE_VERSION: o.version }, o.version)
  const p = formatProfile(parseVersion(o.version))
  const ok: string[] = []
  for (const [fmt, sample] of Object.entries(o.formatSamples as Record<string, { body: string; empty: { body: string } }>)) {
    for (const [sql, want] of [[TYPED_SELECT, sample.body], [EMPTY_SELECT, sample.empty?.body]] as const) {
      if (want === undefined) continue
      let got: string
      try {
        const r = runSql(sql, { cluster, instance: 0 })
        got = render(fmt, { cols: r.cols, rows: r.rows, stats: { elapsed: 0, rowsRead: r.rows.length, bytesRead: r.rows.length * 8 }, limited: /LIMIT/.test(sql), rowsBeforeLimit: r.rows.length, tz: 'UTC' }, p).body
      } catch (e) {
        got = `ERROR ${(e as Error).message}`
      }
      if (maskElapsed(got).replace(/("bytes_read": |<bytes_read>)\d+/g, '$1B') === maskElapsed(want).replace(/("bytes_read": |<bytes_read>)\d+/g, '$1B')) ok.push(fmt)
      else {
        bad++
        console.log(o.version, fmt, sql === EMPTY_SELECT ? '(empty)' : '', JSON.stringify(firstDiff(want, got)))
      }
    }
  }
  console.log(o.version, 'ok:', [...new Set(ok)].length)
}
process.exit(bad ? 1 : 0)
