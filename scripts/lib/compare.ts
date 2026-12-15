/**
 * Run corpus queries on the fakehouse engine and classify each against a
 * recorded oracle (or a live server response with the same shape).
 */

import { parseClusterConfig } from '../../src/cluster'
import { runSql } from '../../src/engine/run'
import { CHError } from '../../src/errors'
import { handle } from '../../src/index'
import { typeToString } from '../../src/types'
import { parseVersion } from '../../src/versions'
import { type CorpusEntry, planQuery } from './corpus'
import { EMPTY_SELECT, ERROR_PROBES, TYPED_SELECT } from './samples'

export interface OracleQuery {
  sql?: string
  status?: number
  meta?: { name: string; type: string }[]
  rows?: number
  sample?: unknown[]
  error?: { code: number; name: string | null; message: string }
  gated?: string
}

export interface Oracle {
  version: string
  tables: string[]
  columns: Record<string, [string, string][]>
  queries: Record<string, OracleQuery>
  formatSamples?: Record<string, HttpSample & { empty?: string }>
  errorSamples?: Record<string, HttpSample>
}

export type Verdict = 'equal' | 'shape-only' | 'gated' | 'known-gap' | 'mismatch'

export interface Outcome {
  id: string
  verdict: Verdict
  detail?: string
}

/** Known gaps: id (or id prefix) → reason. Each one must say why it cannot be emulated. */
export const KNOWN_GAPS: Record<string, string> = {}

export function oracleSets(o: Oracle) {
  return {
    tables: new Set(o.tables),
    columns: new Set(Object.entries(o.columns).flatMap(([t, cols]) => cols.map(([c]) => `${t}.${c}`))),
  }
}

export function splitSearch(search: Record<string, string>) {
  const params: Record<string, string> = {}
  const settings: Record<string, string> = {}
  for (const [k, v] of Object.entries(search)) {
    if (k.startsWith('param_')) params[k.slice(6)] = v
    else settings[k] = v
  }
  return { params, settings }
}

export function runCorpusEntry(entry: CorpusEntry, o: Oracle, sets = oracleSets(o)) {
  const plan = planQuery(entry, parseVersion(o.version), sets.tables, sets.columns)
  if (!plan.send) return { plan, result: null, error: null }
  const { params, settings } = splitSearch(plan.search)
  const cluster = parseClusterConfig({ INSTANCES: '1', MOCK_CLICKHOUSE_VERSION: o.version }, o.version)
  try {
    const r = runSql(plan.sql, { cluster, instance: 0, params, settings })
    return { plan, result: { meta: r.cols.map((c) => ({ name: c.name, type: typeToString(c.type) })), rows: r.rows }, error: null }
  } catch (e) {
    if (e instanceof CHError) return { plan, result: null, error: { code: e.code, name: e.errorName, message: e.message } }
    return { plan, result: null, error: { code: -1, name: 'CRASH', message: String((e as Error).stack ?? e) } }
  }
}

export function classify(entry: CorpusEntry, o: Oracle, sets = oracleSets(o)): Outcome {
  const want = o.queries[entry.id]
  if (!want) return { id: entry.id, verdict: 'mismatch', detail: 'not in oracle' }
  const got = runCorpusEntry(entry, o, sets)
  const gap = KNOWN_GAPS[entry.id]
  const fail = (detail: string): Outcome => (gap ? { id: entry.id, verdict: 'known-gap', detail: gap } : { id: entry.id, verdict: 'mismatch', detail })
  if (want.gated !== undefined || !got.plan.send) {
    if ((want.gated !== undefined) !== !got.plan.send) return fail('gating differs')
    return { id: entry.id, verdict: 'gated' }
  }
  if (want.error) {
    if (!got.error) return fail(`want error ${want.error.code}, got rows`)
    if (got.error.code !== want.error.code) return fail(`want error ${want.error.code}, got ${got.error.code}: ${got.error.message.slice(0, 200)}`)
    return { id: entry.id, verdict: 'equal' }
  }
  if (got.error) return fail(`error ${got.error.code} ${got.error.name}: ${got.error.message.slice(0, 300)}`)
  const wm = JSON.stringify(want.meta)
  const gm = JSON.stringify(got.result?.meta)
  if (wm !== gm) return fail(`meta\n  want ${wm}\n  got  ${gm}`)
  return { id: entry.id, verdict: 'shape-only' }
}

/** Recorded HTTP sample: status, stable headers and body. */
export interface HttpSample {
  status: number
  headers: Record<string, string>
  body: string
}

export interface SampleOutcome {
  id: string
  ok: boolean
  detail?: string
}

/** Headers that vary per request or per transport (compression, chunking, random tags). */
const IGNORED_HEADERS = new Set([
  'date',
  'x-clickhouse-query-id',
  'x-clickhouse-summary',
  'keep-alive',
  'connection',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'x-clickhouse-exception-tag',
])

const masked = (s: string) => s.replace(/("elapsed": |<elapsed>)[0-9.e-]+/g, '$1X').replace(/("bytes_read": |<bytes_read>)\d+/g, '$1B')

/** Binary samples are recorded as base64; bodies are compared as latin1 strings, one char per byte. */
const isBinaryFormat = (fmt: string) => /^RowBinary/.test(fmt)

/** The recorded samples went through a UTF-8 text decode: invalid bytes became U+FFFD, kept as 0xFD. Reproduce that to compare. */
const asRecorded = (latin1: string) => Buffer.from(new TextDecoder().decode(Buffer.from(latin1, 'latin1')), 'latin1').toString('latin1')

export async function mockRequest(version: string, sql: string, search: Record<string, string> = {}): Promise<HttpSample> {
  const url = new URL('http://fakehouse.test/')
  url.searchParams.set('query', sql)
  for (const [k, v] of Object.entries(search)) url.searchParams.set(k, v)
  const res = await handle(new Request(url), { MOCK_CLICKHOUSE_VERSION: version, INSTANCES: '1' })
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    headers[k] = v
  })
  const bytes = Buffer.from(await res.arrayBuffer())
  const binary = headers['content-type'] === 'application/octet-stream'
  return { status: res.status, headers, body: bytes.toString(binary ? 'latin1' : 'utf8') }
}

function sameSample(want: HttpSample, got: HttpSample, compareBody: (a: string, b: string) => boolean): string | null {
  if (want.status !== got.status) return `status ${got.status}, want ${want.status}: ${got.body.slice(0, 200)}`
  for (const [k, v] of Object.entries(want.headers)) {
    if (IGNORED_HEADERS.has(k) || k === 'x-clickhouse-server-display-name') continue
    if (got.headers[k] !== v) return `header ${k}: ${got.headers[k]}, want ${v}`
  }
  if (!compareBody(want.body, got.body)) {
    let i = 0
    while (i < want.body.length && want.body[i] === got.body[i]) i++
    return `body differs at ${i}: want ${JSON.stringify(want.body.slice(i, i + 60))}, got ${JSON.stringify(got.body.slice(i, i + 60))}`
  }
  return null
}

/** Every text format sample (typed rows and an empty result) through the Worker. */
export async function compareFormats(o: Oracle & { formatSamples: Record<string, HttpSample & { empty?: string }> }): Promise<SampleOutcome[]> {
  const out: SampleOutcome[] = []
  for (const [fmt, sample] of Object.entries(o.formatSamples)) {
    // The empty-result sample is recorded as a body only.
    const typed = isBinaryFormat(fmt) ? { ...sample, body: Buffer.from(sample.body, 'base64').toString('latin1') } : sample
    const empty = sample.empty === undefined ? undefined : { status: 200, headers: {}, body: sample.empty }
    for (const [sql, want, tag] of [
      [TYPED_SELECT, typed, ''],
      [EMPTY_SELECT, empty, ' (empty)'],
    ] as const) {
      if (!want) continue
      const got = await mockRequest(o.version, `${sql} FORMAT ${fmt}`)
      const same = isBinaryFormat(fmt) && want === typed ? (a: string, b: string) => a === asRecorded(b) : (a: string, b: string) => masked(a) === masked(b)
      const why = sameSample(want, got, same)
      out.push({ id: fmt + tag, ok: !why, detail: why ?? undefined })
    }
  }
  return out
}

/** Error probes: status, headers, code and the exact message (syntax errors: up to "Expected"). */
export async function compareErrors(o: Oracle & { errorSamples: Record<string, HttpSample> }): Promise<SampleOutcome[]> {
  const out: SampleOutcome[] = []
  for (const probe of ERROR_PROBES) {
    const want = o.errorSamples[probe.id]
    if (!want) continue
    const got = await mockRequest(o.version, probe.sql, probe.search)
    // Syntax errors: the "Maybe you meant" hint and "Expected one of" list are not emulated.
    const body =
      probe.id === 'syntax'
        ? (s: string) => (s.split(/\. (?:Expected one of|\(SYNTAX_ERROR\))/)[0] ?? s).replace(/\. Maybe you meant: \w+$/, '')
        : (s: string) => s
    const why = sameSample(want, got, (a, b) => body(a) === body(b))
    out.push({ id: probe.id, ok: !why, detail: why ?? undefined })
  }
  return out
}
