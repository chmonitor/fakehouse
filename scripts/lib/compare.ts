/**
 * Run corpus queries on the fakehouse engine and classify each against a
 * recorded oracle (or a live server response with the same shape).
 */

import { parseClusterConfig } from '../../src/cluster'
import { CHError } from '../../src/errors'
import { runSql } from '../../src/engine/run'
import { typeToString } from '../../src/types'
import { parseVersion } from '../../src/versions'
import { type CorpusEntry, planQuery } from './corpus'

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
