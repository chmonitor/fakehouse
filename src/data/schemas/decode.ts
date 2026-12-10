/**
 * Decoding for profiles.json, written by scripts/build-schemas.ts: entries
 * shared across versions are stored once with a mask of the versions that
 * have them, and long enum bodies are stored once and referenced as @N.
 */

import type { SchemaProfile } from '../schema'

/** Items in merged order, then one fixed-width base-32 mask per item (bit i = versions[i]). */
export type EncodedList<T> = [T[], string]

type EncodedColumn = [string, string] | [string, string, 1]

export interface EncodedProfiles {
  versions: string[]
  enums: (string[] | string)[]
  columns: Record<string, EncodedList<EncodedColumn>>
  settings: EncodedList<[string, string, string]>
  mergeTreeSettings: EncodedList<[string, string, string]>
  formats: EncodedList<string>
  functions: EncodedList<string>
  errorNames: EncodedList<[string, string]>
}

export const LONG_ENUM = /Enum(8|16)\(((?:[^()']|'(?:[^'\\]|\\.)*')*)\)/g

export const maskWidth = (versions: number) => Math.ceil(versions / 5)

function pick<T>([items, masks]: EncodedList<T>, version: number, width: number): T[] {
  // Base-32 digits, most significant first; version v is bit v % 5 of digit width - 1 - floor(v / 5).
  const offset = width - 1 - Math.floor(version / 5)
  const bit = 1 << version % 5
  const out: T[] = []
  for (let i = 0; i < items.length; i++) {
    const c = masks.charCodeAt(i * width + offset)
    if (((c < 97 ? c - 48 : c - 87) & bit) !== 0) out.push(items[i] as T)
  }
  return out
}

export function decodeProfiles(e: EncodedProfiles): SchemaProfile[] {
  const width = maskWidth(e.versions.length)
  const enums = e.enums.map((x) => (typeof x === 'string' ? x : x.map((n, i) => `'${n}' = ${i}`).join(', ')))
  const typeOf = (t: string) => (t.includes('(@') ? t.replace(/Enum(8|16)\(@(\d+)\)/g, (_, bits, i) => `Enum${bits}(${enums[Number(i)]})`) : t)
  return e.versions.map((version, v) => {
    const columns: SchemaProfile['columns'] = {}
    const aliasColumns: SchemaProfile['aliasColumns'] = {}
    for (const [table, list] of Object.entries(e.columns)) {
      const cols = pick(list, v, width)
      if (!cols.length) continue
      columns[table] = cols.map(([n, t]) => [n, typeOf(t)])
      const alias = cols.filter((c) => c[2] === 1).map((c) => c[0])
      if (alias.length) aliasColumns[table] = alias
    }
    return {
      version,
      systemTables: Object.keys(columns).sort(),
      columns,
      aliasColumns,
      settings: pick(e.settings, v, width),
      mergeTreeSettings: pick(e.mergeTreeSettings, v, width),
      formats: pick(e.formats, v, width),
      functions: pick(e.functions, v, width),
      errorNames: Object.fromEntries(pick(e.errorNames, v, width)),
    }
  })
}
