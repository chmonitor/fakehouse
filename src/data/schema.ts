/** Per-version system schemas recorded from real ClickHouse servers. */

import { compareVersions, parseVersion } from '../versions'
import { PROFILES } from './schemas/index'

export interface SchemaProfile {
  /** Full version of the recorded server, e.g. 24.8.14.39. */
  version: string
  systemTables: string[]
  /** `system.<table>` → [name, type][] in position order. */
  columns: Record<string, [string, string][]>
  /** `system.<table>` → ALIAS column names (left out of SELECT *). */
  aliasColumns: Record<string, string[]>
  /** [name, value, type] */
  settings: [string, string, string][]
  mergeTreeSettings: [string, string, string][]
  formats: string[]
  functions: string[]
  errorNames: Record<string, string>
}

export const SUPPORTED_VERSIONS = PROFILES.map((p) => p.version)

/** The recorded profile closest to (and not newer than) `version`; the oldest otherwise. */
export function profileFor(version: string): SchemaProfile {
  const want = parseVersion(version)
  const sorted = [...PROFILES].sort((a, b) => compareVersions(parseVersion(a.version), parseVersion(b.version)))
  const minor = (v: string) => {
    const p = parseVersion(v)
    return { ...p, patch: 0, build: undefined }
  }
  let best = sorted[0] as SchemaProfile
  for (const p of sorted) if (compareVersions(minor(p.version), minor(version)) <= 0) best = p
  void want
  return best
}

/** Expand a short version (`24.8`) to the recorded full version when one matches. */
export function fullVersion(version: string): string {
  const p = profileFor(version)
  const a = parseVersion(p.version)
  const b = parseVersion(version)
  if (a.major === b.major && a.minor === b.minor && version.split('.').length <= 2) return p.version
  return version.split('.').length >= 4 ? version : [...version.split('.'), '0', '0', '0'].slice(0, 4).join('.')
}
