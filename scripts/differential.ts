#!/usr/bin/env bun
/**
 * Run the differential suite against a throwaway server started from an
 * official binary (see scripts/fetch-clickhouse.sh):
 *
 *   bun scripts/differential.ts "$(scripts/fetch-clickhouse.sh v25.8.33.6-lts)"
 *
 * The server is ours, so its log tables are seeded with a little activity.
 */

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { ClickHouseServer } from './lib/clickhouse-server'

const bin = process.argv[2]
if (!bin) throw new Error('usage: bun scripts/differential.ts <path to clickhouse binary>')
const server = await ClickHouseServer.start(bin, Number(process.env.FAKEHOUSE_CH_PORT ?? 19500))
let status = 1
try {
  const r = spawnSync('bun', ['test', 'test/differential', '--isolate'], {
    cwd: join(import.meta.dir, '..'),
    // Never inherit a CLICKHOUSE_* environment that points at a real server.
    env: { ...process.env, CLICKHOUSE_HOST: server.url, CLICKHOUSE_USER: 'default', CLICKHOUSE_PASSWORD: '', FAKEHOUSE_SEED: '1' },
    stdio: 'inherit',
  })
  status = r.status ?? 1
} finally {
  server.stop()
}
process.exit(status)
