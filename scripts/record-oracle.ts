#!/usr/bin/env bun
/**
 * Record what real ClickHouse answers, per version, as the oracle the mock is
 * tested against offline.
 *
 *   bun scripts/record-oracle.ts --bin <clickhouse binary> [--bin ...]
 *   bun scripts/record-oracle.ts --url http://localhost:8123
 *
 * Writes corpus/oracle/<major>.<minor>.json with:
 *   - the server's tables and system column types (the per-version schema),
 *   - setting / function / format names, error code names,
 *   - the typed probe in every text format, and the error probes,
 *   - for every corpus query: the variant sent, status, error, `meta`, row
 *     count and a short sample.
 * One server runs at a time and is stopped before the next starts.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseVersion } from '../src/versions'
import { ClickHouseServer, type HttpResult } from './lib/clickhouse-server'
import { loadCorpus, planQuery } from './lib/corpus'
import { EMPTY_SELECT, ERROR_PROBES, TEXT_FORMATS, TYPED_SELECT } from './lib/samples'
import { scrub } from './lib/scrub'

const ROOT = join(import.meta.dir, '..')
const VOLATILE_HEADERS = new Set(['date', 'x-clickhouse-query-id', 'x-clickhouse-summary', 'keep-alive', 'connection', 'content-length'])

function stableHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(h).sort()) if (!VOLATILE_HEADERS.has(k)) out[k] = v
  return out
}

function errorOf(r: HttpResult) {
  const code = Number(r.headers['x-clickhouse-exception-code'] ?? r.text.match(/Code: (\d+)/)?.[1] ?? 0)
  const name = r.text.match(/\(([A-Z][A-Z0-9_]+)\)/)?.[1] ?? null
  return { code, name, message: (r.text.trim().split('\n')[0] ?? '').slice(0, 500) }
}

const clip = (v: unknown): unknown => (typeof v === 'string' ? v.slice(0, 120) : Array.isArray(v) ? v.slice(0, 5).map(clip) : v)

export async function record(server: ClickHouseServer) {
  await server.warmUp()
  const version = (await server.text('SELECT version()')).trim()
  const parsed = parseVersion(version)
  const lines = (t: string) => t.split('\n').filter(Boolean)
  const tables = lines(await server.text("SELECT database || '.' || name FROM system.tables ORDER BY 1 FORMAT TSV"))
  const colRows = (
    JSON.parse(
      await server.text("SELECT table, name, type, default_kind FROM system.columns WHERE database = 'system' ORDER BY table, position FORMAT JSONCompact")
    ) as { data: [string, string, string, string][] }
  ).data
  const columns: Record<string, [string, string][]> = {}
  // ALIAS columns exist in the schema but SELECT * leaves them out.
  const aliasColumns: Record<string, string[]> = {}
  for (const [table, name, type, kind] of colRows) {
    const key = `system.${table}`
    columns[key] = [...(columns[key] ?? []), [name, type]]
    if (kind === 'ALIAS') aliasColumns[key] = [...(aliasColumns[key] ?? []), name]
  }
  const settingRows = (table: string) =>
    server
      .text(`SELECT name, value, type FROM system.${table} ORDER BY name FORMAT JSONCompact`)
      .then((t) => (JSON.parse(t) as { data: [string, string, string][] }).data)
  const settingValues = await settingRows('settings')
  const settings = settingValues.map(([n]) => n)
  const mergeTreeSettings = await settingRows('merge_tree_settings')
  const functions = lines(await server.text('SELECT name FROM system.functions ORDER BY name FORMAT TSV'))
  const formats = lines(await server.text('SELECT name FROM system.formats WHERE is_output ORDER BY name FORMAT TSV'))
  const errorNames: Record<string, string> = {}
  for (const row of lines(await server.text("SELECT number, errorCodeToName(number) FROM numbers(1100) WHERE errorCodeToName(number) != '' FORMAT TSV"))) {
    const [code, name] = row.split('\t') as [string, string]
    errorNames[code] = name
  }

  const formatSamples: Record<string, { status: number; headers: Record<string, string>; body: string; empty: string }> = {}
  for (const format of TEXT_FORMATS) {
    const r = await server.request(`${TYPED_SELECT}\nFORMAT ${format}`)
    const e = await server.request(`${EMPTY_SELECT}\nFORMAT ${format}`)
    formatSamples[format] = {
      status: r.status,
      headers: stableHeaders(r.headers),
      body: /^RowBinary/.test(format) ? Buffer.from(r.text, 'latin1').toString('base64') : r.text,
      empty: e.text,
    }
  }
  const errorSamples: Record<string, { status: number; headers: Record<string, string>; body: string }> = {}
  for (const probe of ERROR_PROBES) {
    const r = await server.request(probe.sql, probe.search)
    errorSamples[probe.id] = { status: r.status, headers: stableHeaders(r.headers), body: r.text }
  }

  const corpus = loadCorpus(ROOT)
  const tableSet = new Set(tables)
  const columnSet = new Set(Object.entries(columns).flatMap(([t, cols]) => cols.map(([c]) => `${t}.${c}`)))
  const queries: Record<string, unknown> = {}
  for (const entry of corpus.queries) {
    const plan = planQuery(entry, parsed, tableSet, columnSet)
    if (!plan.send) {
      queries[entry.id] = { gated: plan.reason }
      continue
    }
    const r = await server.request(corpus.queryComment + plan.sql, { ...plan.search, default_format: 'JSON' })
    if (r.status !== 200) {
      queries[entry.id] = { sql: plan.sql, status: r.status, error: errorOf(r), invented: plan.invented }
      continue
    }
    const body = JSON.parse(r.text) as { meta: { name: string; type: string }[]; data: Record<string, unknown>[]; rows: number }
    queries[entry.id] = {
      sql: plan.sql,
      status: 200,
      meta: body.meta,
      rows: body.rows,
      sample: body.data.slice(0, 2).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, clip(v)]))),
    }
  }
  return {
    version,
    tables,
    columns,
    aliasColumns,
    settings,
    settingValues,
    mergeTreeSettings,
    functions,
    formats,
    errorNames,
    formatSamples,
    errorSamples,
    queries,
  }
}

async function main() {
  const bins: string[] = []
  const urls: string[] = []
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--bin') bins.push(argv[++i] as string)
    else if (argv[i] === '--url') urls.push(argv[++i] as string)
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  if (!bins.length && !urls.length) throw new Error('pass --bin <clickhouse> or --url <http url>')
  mkdirSync(join(ROOT, 'corpus/oracle'), { recursive: true })
  const targets = [...urls.map((u) => ({ url: u })), ...bins.map((b) => ({ bin: b }))]
  for (const [i, t] of targets.entries()) {
    const server = 'url' in t ? ClickHouseServer.attach(t.url) : await ClickHouseServer.start(t.bin, 19300 + i * 10)
    try {
      const oracle = await record(server)
      const v = parseVersion(oracle.version)
      const out = join(ROOT, `corpus/oracle/${v.major}.${v.minor}.json`)
      writeFileSync(out, scrub(`${JSON.stringify(oracle, null, 1)}\n`))
      const q = Object.values(oracle.queries) as Array<{ gated?: string; status?: number }>
      console.log(
        `${oracle.version}: ${q.filter((x) => x.status === 200).length} ok, ${q.filter((x) => x.status && x.status !== 200).length} error, ${q.filter((x) => x.gated).length} gated -> ${out}`
      )
    } finally {
      server.stop()
    }
  }
  process.exit(0)
}

if (import.meta.main) await main()
