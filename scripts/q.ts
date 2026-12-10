#!/usr/bin/env bun
/** Debug: run SQL on the engine. bun scripts/q.ts <version> "<sql>" [param=value ...] */
import { parseClusterConfig } from '../src/cluster'
import { runSql } from '../src/engine/run'
import { typeToString } from '../src/types'

const [version = '24.8', sql = 'SELECT 1', ...rest] = process.argv.slice(2)
const params = Object.fromEntries(rest.map((kv) => kv.split('=') as [string, string]))
const r = runSql(sql, { cluster: parseClusterConfig({ MOCK_CLICKHOUSE_VERSION: version }, version), instance: 0, params })
console.log(r.cols.map((c) => `${c.name} ${typeToString(c.type)}`).join(' | '))
for (const row of r.rows.slice(0, 20))
  console.log(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Map ? Object.fromEntries(v) : v)))
console.log(`(${r.rows.length} rows)`)
