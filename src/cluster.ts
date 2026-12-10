/**
 * The simulated cluster: N instances (default 3) in cluster `default`,
 * two replicas per shard. Each instance has its own hostname, shard/replica,
 * uptime, version and fixture seed, and can be marked down.
 */

import type { InstanceInfo } from './data/fixtures'
import { fullVersion } from './data/schema'

export const CLUSTER_NAME = 'default'
const WEEK = 7 * 86400

export interface ClusterConfig {
  instances: number
  /** One version for all instances, or one per instance. */
  versions: string[]
  down: Set<number>
}

export function parseClusterConfig(
  env: { INSTANCES?: string; MOCK_CLICKHOUSE_VERSION?: string; DOWN_INSTANCES?: string },
  defaultVersion: string
): ClusterConfig {
  const n = Number.parseInt(env.INSTANCES ?? '3', 10)
  const instances = Number.isFinite(n) && n >= 1 && n <= 16 ? n : 3
  const versions = (env.MOCK_CLICKHOUSE_VERSION ?? defaultVersion)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  const down = new Set(
    (env.DOWN_INSTANCES ?? '')
      .split(',')
      .map((x) => Number.parseInt(x.trim(), 10))
      .filter((x) => Number.isInteger(x) && x >= 0 && x < instances)
  )
  return { instances, versions: versions.length ? versions : [defaultVersion], down }
}

export function instanceInfo(cfg: ClusterConfig, index: number, now: number, versionOverride?: string): InstanceInfo {
  const shard = Math.floor(index / 2) + 1
  const replica = (index % 2) + 1
  // Instances restart weekly, staggered by three hours, so uptime keeps growing.
  const started = Math.floor(now / WEEK) * WEEK - 2 * 86400 - index * 3 * 3600
  const version = fullVersion(versionOverride ?? cfg.versions[Math.min(index, cfg.versions.length - 1)] ?? (cfg.versions[0] as string))
  return {
    index,
    hostName: `chi-fakehouse-${CLUSTER_NAME}-${shard - 1}-${replica - 1}`,
    shard,
    replica,
    uptime: Math.max(1, Math.floor(now) - started),
    version,
  }
}

export function clusterInstances(cfg: ClusterConfig, now: number, versionOverride?: string): InstanceInfo[] {
  return Array.from({ length: cfg.instances }, (_, i) => instanceInfo(cfg, i, now, versionOverride))
}

/**
 * Which instance a request addresses: `/i/N` in the path (the chmonitor client
 * also sends it as `database=i/N`), or the `X-Fakehouse-Instance` header
 * (`?http_header_X-Fakehouse-Instance=N` in client URLs). Defaults to 0.
 */
export function addressedInstance(url: URL, headers: Headers, cfg: ClusterConfig): number | null {
  // @clickhouse/client sends a URL path such as /i/1 as database=i/1, so both address an instance.
  const m = /^\/i\/(\d+)\/?$/.exec(url.pathname) ?? /^i\/(\d+)$/.exec(url.searchParams.get('database') ?? '')
  const raw = m?.[1] ?? headers.get('x-fakehouse-instance') ?? url.searchParams.get('http_header_X-Fakehouse-Instance') ?? '0'
  const n = Number.parseInt(raw, 10)
  return Number.isInteger(n) && n >= 0 && n < cfg.instances ? n : null
}
