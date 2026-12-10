#!/usr/bin/env bun
/**
 * Differential report: fakehouse against real ClickHouse.
 *
 *   bun scripts/diff-report.ts                      # every recorded oracle in corpus/oracle
 *   bun scripts/diff-report.ts 25.8                  # one recorded version
 *   bun scripts/diff-report.ts --url http://localhost:8123   # record a live server now and compare
 *
 * Prints a markdown table (equal / shape-only / gated / known-gap / mismatch
 * per version) and exits 1 on any mismatch.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ClickHouseServer } from './lib/clickhouse-server'
import type { Oracle } from './lib/compare'
import { diffOracle, failed, markdown, type Report } from './lib/report'
import { record } from './record-oracle'

const ROOT = join(import.meta.dir, '..')
const argv = process.argv.slice(2)
const reports: Report[] = []

if (argv[0] === '--url') {
  const server = ClickHouseServer.attach(argv[1] ?? 'http://localhost:8123', {
    user: process.env.CLICKHOUSE_USER ?? 'default',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
  })
  reports.push(await diffOracle((await record(server)) as unknown as Oracle))
} else {
  for (const f of readdirSync(join(ROOT, 'corpus/oracle'))
    .filter((x) => x.endsWith('.json'))
    .sort()) {
    if (argv[0] && f !== `${argv[0]}.json`) continue
    reports.push(await diffOracle(JSON.parse(readFileSync(join(ROOT, 'corpus/oracle', f), 'utf8'))))
  }
}

process.stdout.write(markdown(reports))
process.exit(reports.some(failed) ? 1 : 0)
