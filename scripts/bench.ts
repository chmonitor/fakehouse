#!/usr/bin/env bun
/**
 * CPU benchmark over the query corpus, run in-process through the Worker's
 * handler. "fresh" times a request in a new minute (fixture tables rebuild);
 * "cached" repeats it in the same minute. Each value is the median of 3.
 *
 *   bun scripts/bench.ts [--version 25.8] [--top 15]
 *
 * Cloudflare's free plan allows 10 ms of CPU per request. Local timings are a
 * guide only: a cold isolate on Cloudflare runs before the JIT warms up.
 */
import { handle } from '../src/index'
import { loadCorpus } from './lib/corpus'

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback
}
const env = { MOCK_CLICKHOUSE_VERSION: arg('version', '25.8'), INSTANCES: '3' }
const top = Number(arg('top', '15'))

let clock = Date.now()
Date.now = () => clock

const requests = loadCorpus().queries.map((q) => {
  const sql = typeof q.sql === 'string' ? q.sql : (q.sql.at(-1)?.sql ?? '')
  const url = new URL('http://fakehouse/')
  url.searchParams.set('query', `${sql} FORMAT JSON`)
  for (const [k, v] of Object.entries({ cluster: 'default', ...(q.params ?? {}) })) url.searchParams.set(`param_${k.replace(/^param_/, '')}`, String(v))
  return { id: q.id, url: url.toString() }
})

async function time(url: string): Promise<number> {
  const start = performance.now()
  await (await handle(new Request(url), env)).text()
  return performance.now() - start
}

for (const r of requests) await time(r.url) // warm the JIT once

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number
const results: { id: string; fresh: number; cached: number }[] = []
for (const r of requests) {
  const fresh: number[] = []
  const cached: number[] = []
  for (let k = 0; k < 3; k++) {
    clock += 61_000
    fresh.push(await time(r.url))
    cached.push(await time(r.url))
  }
  results.push({ id: r.id, fresh: median(fresh), cached: median(cached) })
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] as number
const line = (label: string, xs: number[]) =>
  `${label.padEnd(7)} p50 ${pct(xs, 0.5).toFixed(1)} ms  p90 ${pct(xs, 0.9).toFixed(1)} ms  p99 ${pct(xs, 0.99).toFixed(1)} ms  max ${pct(xs, 1).toFixed(1)} ms  over 10 ms: ${xs.filter((x) => x > 10).length}`
console.log(`${results.length} queries, ClickHouse ${env.MOCK_CLICKHOUSE_VERSION}`)
console.log(
  line(
    'fresh',
    results.map((r) => r.fresh)
  )
)
console.log(
  line(
    'cached',
    results.map((r) => r.cached)
  )
)
console.log('\nslowest fresh:')
for (const r of results.sort((a, b) => b.fresh - a.fresh).slice(0, top))
  console.log(`  ${r.id.padEnd(48)} ${r.fresh.toFixed(1).padStart(6)} ms  cached ${r.cached.toFixed(1)} ms`)
process.exit(0)
