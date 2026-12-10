/**
 * Load the corpus and plan one query for one server: which variant the
 * dashboard would pick, which params and settings it would send, and whether
 * it would send it at all (optional queries are gated on table existence).
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  bindParams,
  type ClickHouseVersion,
  dropUnsupportedSettings,
  selectVersionedSql,
  type VersionedSql,
} from '../../src/versions'

export interface CorpusEntry {
  id: string
  source: 'config' | 'chart' | 'agent' | 'client'
  sql: string | VersionedSql[]
  params: Record<string, string | number | boolean>
  settings: Record<string, string | number | boolean>
  optional: boolean
  tableCheck: string[]
  columnCheck: string[]
  file?: string
}

export interface Corpus {
  source: { repo: string; commit: string }
  queryComment: string
  queries: CorpusEntry[]
}

export function loadCorpus(root = join(import.meta.dir, '../..')): Corpus {
  return JSON.parse(readFileSync(join(root, 'corpus/queries.json'), 'utf8'))
}

export type Planned =
  | { send: false; reason: string }
  | {
      send: true
      sql: string
      /** URL search params: settings plus `param_*`. */
      search: Record<string, string>
      invented: boolean
    }

export function planQuery(
  entry: CorpusEntry,
  version: ClickHouseVersion,
  tables: ReadonlySet<string>,
  columns: ReadonlySet<string>
): Planned {
  if (entry.optional) {
    const missing =
      entry.tableCheck.find((t) => !tables.has(t)) ?? entry.columnCheck.find((c) => !columns.has(c))
    if (missing) return { send: false, reason: `${missing} absent` }
  }
  const sql = selectVersionedSql(entry.sql, version, tables)
  // The harness servers define one cluster, `default`.
  const { bound, invented } = bindParams(sql, { cluster: 'default', ...entry.params })
  const search: Record<string, string> = {}
  for (const [k, v] of Object.entries(dropUnsupportedSettings(entry.settings, version))) search[k] = String(v)
  for (const [k, v] of Object.entries(bound)) search[`param_${k}`] = v
  return { send: true, sql, search, invented }
}
