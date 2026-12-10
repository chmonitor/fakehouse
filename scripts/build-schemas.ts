#!/usr/bin/env bun
/**
 * Build the schema profiles the Worker bundles (src/data/schemas/profiles.json)
 * from the recorded oracles.
 *
 *   bun scripts/build-schemas.ts
 *
 * The versions share most of their tables, settings and functions, so each
 * entry is stored once with a mask of the versions that have it, and long enum
 * bodies are stored once and referenced from types. src/data/schemas/decode.ts
 * reverses this; the build checks that every version decodes to exactly what
 * the oracle recorded.
 */

import { deepStrictEqual } from 'node:assert'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SchemaProfile } from '../src/data/schema'
import { decodeProfiles, type EncodedList, type EncodedProfiles, LONG_ENUM, maskWidth } from '../src/data/schemas/decode'
import { compareVersions, parseVersion } from '../src/versions'

const ROOT = join(import.meta.dir, '..')
const dir = join(ROOT, 'corpus/oracle')
const outDir = join(ROOT, 'src/data/schemas')

const profiles: SchemaProfile[] = readdirSync(dir)
  .filter((x) => x.endsWith('.json'))
  .map((f) => {
    const o = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    return {
      version: o.version,
      systemTables: Object.keys(o.columns).sort(),
      columns: o.columns,
      aliasColumns: o.aliasColumns ?? {},
      settings: o.settingValues ?? o.settings.map((n: string) => [n, '', 'String']),
      mergeTreeSettings: o.mergeTreeSettings ?? [],
      formats: o.formats,
      functions: o.functions,
      errorNames: o.errorNames,
    }
  })
  .sort((a, b) => compareVersions(parseVersion(a.version), parseVersion(b.version)))

// Long enum bodies, stored once: the names when the values run 0, 1, 2, ..., else the body text.
const enums: (string[] | string)[] = []
const enumIndex = new Map<string, number>()
const shortenType = (type: string) =>
  type.replace(LONG_ENUM, (whole, bits: string, body: string) => {
    if (body.length < 500) return whole
    let i = enumIndex.get(body)
    if (i === undefined) {
      const names = [...body.matchAll(/'((?:[^'\\]|\\.)*)' = (-?\d+)/g)]
      const sequential =
        names.every((m, k) => Number(m[2]) === k) &&
        names.map((m) => `'${m[1]}' = `).join('').length + names.reduce((s, _, k) => s + String(k).length, 0) + 2 * (names.length - 1) === body.length
      i = enums.push(sequential ? names.map((m) => m[1] as string) : body) - 1
      enumIndex.set(body, i)
    }
    return `Enum${bits}(@${i})`
  })

/** Merge one ordered list per version into a single list that keeps every version's order. */
function merge<T>(lists: T[][]): EncodedList<T> {
  const width = maskWidth(lists.length)
  let merged: { item: T; key: string; mask: number }[] = []
  lists.forEach((list, v) => {
    const keys = list.map((x) => JSON.stringify(x))
    // Longest common subsequence of keys, so shared entries line up.
    const n = merged.length
    const m = keys.length
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) lcs[i]![j] = merged[i]!.key === keys[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    const out: typeof merged = []
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && merged[i]!.key === keys[j]) {
        out.push({ ...merged[i]!, mask: merged[i]!.mask | (1 << v) })
        i++
        j++
      } else if (j >= m || (i < n && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) out.push(merged[i++]!)
      else {
        out.push({ item: list[j]!, key: keys[j]!, mask: 1 << v })
        j++
      }
    }
    merged = out
  })
  return [merged.map((x) => x.item), merged.map((x) => x.mask.toString(32).padStart(width, '0')).join('')]
}

const tables = [...new Set(profiles.flatMap((p) => p.systemTables))].sort()
const encoded: EncodedProfiles = {
  versions: profiles.map((p) => p.version),
  enums,
  columns: Object.fromEntries(
    tables.map((t) => [
      t,
      merge(
        profiles.map((p) => {
          const alias = new Set(p.aliasColumns[t] ?? [])
          return (p.columns[t] ?? []).map(([n, type]): [string, string] | [string, string, 1] =>
            alias.has(n) ? [n, shortenType(type), 1] : [n, shortenType(type)]
          )
        })
      ),
    ])
  ),
  settings: merge(profiles.map((p) => p.settings)),
  mergeTreeSettings: merge(profiles.map((p) => p.mergeTreeSettings)),
  formats: merge(profiles.map((p) => p.formats)),
  functions: merge(profiles.map((p) => p.functions)),
  errorNames: merge(profiles.map((p) => Object.entries(p.errorNames))),
}

// Every version must decode to exactly what its oracle recorded.
const decoded = decodeProfiles(encoded)
for (const [i, p] of profiles.entries()) deepStrictEqual(decoded[i], p, `${p.version} does not round-trip`)

for (const f of readdirSync(outDir)) if (f !== 'decode.ts') rmSync(join(outDir, f))
writeFileSync(join(outDir, 'profiles.json'), JSON.stringify(encoded))
const before = profiles.reduce((s, p) => s + JSON.stringify(p).length, 0)
console.log(`profiles: ${encoded.versions.join(', ')}; ${before} -> ${JSON.stringify(encoded).length} bytes`)
