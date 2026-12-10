#!/usr/bin/env bun
/**
 * Record what real ClickHouse answers to the SQL suite.
 *
 *   bun scripts/record-sql-oracle.ts --bin <clickhouse> [--bin <clickhouse> ...]
 *
 * Each query runs twice under tight limits. Answers that change between runs,
 * hit a limit or are large are dropped, as are most function calls that fail
 * on argument types: one failing call per function is enough to check it.
 * Afterwards corpus/sql/queries.json keeps only the cases some version kept.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseVersion } from '../src/versions'
import { ClickHouseServer } from './lib/clickhouse-server'
import { scrub } from './lib/scrub'
import { loadSuite, parseResponse, type SqlCase, type SqlResult, SUITE_SEARCH } from './lib/sql-suite'

const ROOT = join(import.meta.dir, '..')
const LIMITS = {
  ...SUITE_SEARCH,
  readonly: '2',
  max_execution_time: '5',
  max_result_rows: '1000',
  max_result_bytes: '100000',
  result_overflow_mode: 'throw',
  max_memory_usage: '200000000',
  max_rows_to_read: '10000000',
}
// Limits, timeouts and resource errors say nothing about the function under test.
const UNSTABLE = new Set([3, 32, 159, 160, 158, 241, 396, 307, 394, 210, 209, 1001])
const MAX_BODY = 4000

/**
 * POST, giving up after 15 s. The request is left to finish on its own: in Bun
 * an aborted fetch can reject outside the awaiting code and end the process.
 */
async function post(server: ClickHouseServer, sql: string, search: Record<string, string>): Promise<{ status: number; text: string }> {
  const url = new URL(server.url)
  url.searchParams.set('user', 'default')
  for (const [k, v] of Object.entries(search)) url.searchParams.set(k, v)
  // A fresh connection per request: the server may close it after an exception.
  const request = fetch(url, { method: 'POST', body: sql, headers: { Connection: 'close' } }).then(async (res) => ({
    status: res.status,
    text: await res.text(),
  }))
  request.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), 15_000)
  })
  try {
    return await Promise.race([request, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function ask(server: ClickHouseServer, c: SqlCase): Promise<{ r: SqlResult | null; text: string; failed?: boolean }> {
  try {
    const res = await post(server, c.sql, LIMITS)
    return { r: parseResponse(res.status, res.text), text: res.text }
  } catch (e) {
    // A timeout drops the case; a refused connection means the server is gone.
    console.log(`  ${c.id}: ${(e as Error).message}`)
    return { r: null, text: '', failed: (e as Error).message !== 'timeout' }
  }
}

/** The server under test; restarted when a query crashes it. */
class Target {
  constructor(
    public server: ClickHouseServer,
    private readonly bin: string,
    private port: number
  ) {}
  private restarting: Promise<void> | null = null

  async alive(): Promise<boolean> {
    try {
      return (await post(this.server, 'SELECT 1', {})).status === 200
    } catch {
      return false
    }
  }

  /** Restart once however many workers saw the crash. */
  async recover(): Promise<void> {
    this.restarting ??= (async () => {
      if (await this.alive()) return
      this.server.stop()
      this.port += 10
      this.server = await ClickHouseServer.start(this.bin, this.port)
    })().finally(() => {
      this.restarting = null
    })
    await this.restarting
  }
}

async function recordVersion(target: Target, cases: SqlCase[]) {
  const results: Record<string, SqlResult> = {}
  const failedFn = new Set<string>()
  let next = 0
  const worker = async () => {
    while (next < cases.length) {
      const c = cases[next++] as SqlCase
      const a = await ask(target.server, c)
      if (a.failed) {
        // Connection refused: the query (or one beside it) crashed the server. Drop it and go on.
        await target.recover()
        continue
      }
      if (!a.r || a.text.length > MAX_BODY || ('c' in a.r && UNSTABLE.has(a.r.c))) continue
      const b = await ask(target.server, c)
      // Compare parsed answers: the raw body carries timing statistics that differ on every run.
      if (JSON.stringify(b.r) !== JSON.stringify(a.r)) continue
      results[c.id] = a.r
    }
  }
  // Three workers: the host is shared, and a recorder that runs out of memory records nothing.
  await Promise.all(Array.from({ length: 3 }, worker))
  // Keep the first failing call of each function and drop the rest.
  for (const c of cases) {
    const r = results[c.id]
    if (!c.id.startsWith('fn:') || !r || !('c' in r)) continue
    const fn = c.id.slice(0, c.id.indexOf('#'))
    if (failedFn.has(fn)) delete results[c.id]
    else failedFn.add(fn)
  }
  return results
}

async function main() {
  const bins: string[] = []
  let resume = false
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--bin') bins.push(argv[++i] as string)
    else if (argv[i] === '--resume') resume = true
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  if (!bins.length) throw new Error('pass --bin <clickhouse>')
  const cases = loadSuite()
  const kept = new Set<string>()
  mkdirSync(join(ROOT, 'corpus/sql/oracle'), { recursive: true })
  for (const [i, bin] of bins.entries()) {
    // --resume keeps an oracle recorded earlier for this version instead of recording it again.
    const v0 = parseVersion(execFileSync(bin, ['local', '-q', 'SELECT version()'], { encoding: 'utf8' }).trim())
    const existing = join(ROOT, `corpus/sql/oracle/${v0.major}.${v0.minor}.json`)
    if (resume && existsSync(existing)) {
      for (const id of Object.keys((JSON.parse(readFileSync(existing, 'utf8')) as { results: object }).results)) kept.add(id)
      console.log(`${existing}: kept from an earlier run`)
      continue
    }
    const port = 19400 + i * 100
    const target = new Target(await ClickHouseServer.start(bin, port), bin, port)
    try {
      const version = (await post(target.server, 'SELECT version()', { default_format: 'TSV' })).text.trim()
      // Log tables appear after their first flush (every 500 ms); SYSTEM FLUSH LOGS can block for minutes on a fresh server.
      await Bun.sleep(5000)
      const results = await recordVersion(target, cases)
      for (const id of Object.keys(results)) kept.add(id)
      const v = parseVersion(version)
      const out = join(ROOT, `corpus/sql/oracle/${v.major}.${v.minor}.json`)
      const lines = Object.entries(results).map(([id, r]) => `${JSON.stringify(id)}:${JSON.stringify(r)}`)
      writeFileSync(out, scrub(`{"version":${JSON.stringify(version)},"results":{\n${lines.join(',\n')}\n}}\n`))
      console.log(`${version}: kept ${lines.length} of ${cases.length} -> ${out}`)
    } finally {
      target.server.stop()
    }
  }
  const pruned = cases.filter((c) => kept.has(c.id))
  writeFileSync(
    join(ROOT, 'corpus/sql/queries.json'),
    `{"note":"ch:* cases come from ClickHouse tests/queries/0_stateless (Apache-2.0)","cases":[\n${pruned.map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`
  )
  console.log(`queries.json: ${pruned.length} cases`)
  process.exit(0)
}

if (import.meta.main) await main()
