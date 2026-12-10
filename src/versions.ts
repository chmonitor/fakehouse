/**
 * ClickHouse version parsing and versioned-SQL selection.
 *
 * Mirrors chmonitor's `parseVersion` / `compareVersions` /
 * `selectVersionedSql` (packages/clickhouse-client/src/clickhouse-version.ts)
 * and `dropUnsupportedSettings` (apps/dashboard/src/lib/api/table-query-settings.ts)
 * so the harness sends each server exactly what the dashboard would.
 */

export interface ClickHouseVersion {
  major: number
  minor: number
  patch: number
  build?: number
  raw: string
}

export interface VersionedSql {
  /** Minimum version for this variant, e.g. "24.1" or "24.1.2.3". */
  since: string
  sql: string
  /** Fully qualified tables this variant needs (e.g. `system.metric_log`). */
  requires?: string[]
}

export function parseVersion(versionStr: string): ClickHouseVersion {
  const parts = versionStr.split('.')
  return {
    major: Number.parseInt(parts[0] || '0', 10),
    minor: Number.parseInt(parts[1] || '0', 10),
    patch: Number.parseInt(parts[2] || '0', 10),
    build: parts[3] ? Number.parseInt(parts[3], 10) : undefined,
    raw: versionStr,
  }
}

export function compareVersions(a: ClickHouseVersion, b: ClickHouseVersion): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  return 0
}

export function meetsMinVersion(version: ClickHouseVersion, major: number, minor = 0, patch = 0): boolean {
  return compareVersions(version, { major, minor, patch, raw: '' }) >= 0
}

/**
 * Pick the variant for `version`: the newest `since` <= version; on equal
 * `since` the later entry wins. A `requires` entry is usable only when every
 * table it names is in `availableTables`. Falls back to version-only, then to
 * the oldest entry.
 */
export function selectVersionedSql(
  sqlDef: string | VersionedSql[],
  version: ClickHouseVersion | null,
  availableTables?: ReadonlySet<string>
): string {
  if (typeof sqlDef === 'string') return sqlDef
  if (!Array.isArray(sqlDef) || sqlDef.length === 0) throw new Error('VersionedSql array cannot be empty')
  const first = sqlDef[0] as VersionedSql
  if (!version) return first.sql

  const sorted = sqlDef
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const byVersion = compareVersions(parseVersion(b.entry.since), parseVersion(a.entry.since))
      return byVersion !== 0 ? byVersion : b.index - a.index
    })
    .map(({ entry }) => entry)

  const pick = (usable: (entry: VersionedSql) => boolean) =>
    sorted.find((entry) => compareVersions(version, parseVersion(entry.since)) >= 0 && usable(entry))

  const picked =
    pick(
      (entry) =>
        !entry.requires?.length ||
        (availableTables !== undefined && entry.requires.every((t) => availableTables.has(t)))
    ) ?? pick(() => true)
  return (picked ?? first).sql
}

const ANALYZER_SETTINGS = ['allow_experimental_analyzer', 'enable_analyzer']
const FALSY = new Set(['0', 'false'])

/**
 * Settings a server version rejects, removed the way the dashboard removes them:
 * 26.9+ refuses to turn the analyzer off, and `session_timezone` is unknown
 * before 23.8.
 */
export function dropUnsupportedSettings<T extends Record<string, unknown>>(
  settings: T,
  version: ClickHouseVersion | null
): T {
  if (!version) return settings
  const out: Record<string, unknown> = { ...settings }
  if (meetsMinVersion(version, 26, 9)) {
    for (const key of ANALYZER_SETTINGS) {
      if (key in out && FALSY.has(String(out[key]).toLowerCase())) delete out[key]
    }
  }
  if (!meetsMinVersion(version, 23, 8)) delete out.session_timezone
  return out as T
}

/**
 * Bind every `{name:Type}` placeholder like chmonitor's query-config audit:
 * the shipped default first, else `''` for strings and `0` for numbers.
 */
export function bindParams(
  sql: string,
  defaults: Record<string, unknown>
): { bound: Record<string, string>; invented: boolean } {
  const bound: Record<string, string> = {}
  let invented = false
  for (const match of sql.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^}]+)\}/g)) {
    const [, name, type] = match as unknown as [string, string, string]
    if (name in bound) continue
    if (defaults[name] !== undefined) {
      bound[name] = String(defaults[name])
      continue
    }
    invented = true
    bound[name] = /^\s*(Nullable\()?(U?Int|Float|Decimal)/.test(type) ? '0' : /^\s*Array\(/.test(type) ? '[]' : ''
  }
  return { bound, invented }
}
