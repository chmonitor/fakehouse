/**
 * The Keeper quorum behind the simulated cluster: three ClickHouse Keeper
 * nodes, keeper-1 leading, and the znode tree replicated tables keep in it.
 * Everything is derived from the cluster layout and the query minute, so two
 * requests in the same minute see the same quorum.
 */

import { hashString, rng } from '../engine/values'
import type { FixtureCtx, InstanceInfo } from './fixtures'
import { USER_TABLES } from './model'

type Row = Record<string, unknown>

const KEEPERS = 3
const PORT = 9181
const RAFT_PORT = 9234
const WEEK = 7 * 86400
/** Raft writes per second the replicated tables cause. */
const WRITE_RATE = 40

export interface KeeperNode {
  index: number
  host: string
  leader: boolean
}

export const KEEPER_NODES: KeeperNode[] = Array.from({ length: KEEPERS }, (_, i) => ({ index: i, host: `keeper-${i + 1}`, leader: i === 0 }))

/** The Keeper node an instance holds its session with. */
export const keeperFor = (inst: InstanceInfo): KeeperNode => KEEPER_NODES[inst.index % KEEPERS] as KeeperNode

/** Raft log position now: grows with time, so dashboards see progress. */
function logIndex(now: number): number {
  return 1_000_000 + Math.floor((now % (52 * WEEK)) * WRITE_RATE)
}

/** zxid: epoch 7 in the high 32 bits, the log position below. */
const zxid = (now: number) => 7 * 2 ** 32 + logIndex(now)

// ------------------------------------------------------------ znode tree

interface Znode {
  path: string
  name: string
  value: string
  ephemeral: boolean
}

const TABLE_CHILDREN = [
  'alter_partition_version',
  'block_numbers',
  'blocks',
  'columns',
  'leader_election',
  'log',
  'metadata',
  'mutations',
  'nonincrement_block_numbers',
  'quorum',
  'replicas',
  'table_shared_id',
]
const REPLICA_CHILDREN = ['columns', 'host', 'is_active', 'log_pointer', 'metadata', 'mutation_pointer', 'parts', 'queue']

function znodes(ctx: FixtureCtx): Znode[] {
  const out: Znode[] = []
  const add = (parent: string, name: string, value = '', ephemeral = false) => {
    out.push({ path: parent, name, value, ephemeral })
    return parent === '/' ? `/${name}` : `${parent}/${name}`
  }
  const ch = add('/', 'clickhouse')
  const keeper = add('/', 'keeper')
  add(keeper, 'api_version', '0')
  add(keeper, 'feature_flags', '')
  const tables = add(ch, 'tables')
  const shards = [...new Set(ctx.cluster.instances.map((i) => i.shard))]
  const replicated = USER_TABLES.filter((t) => t.engine.startsWith('Replicated'))
  for (const shard of shards) {
    const s = add(tables, String(shard))
    for (const db of [...new Set(replicated.map((t) => t.database))]) {
      const d = add(s, db)
      for (const t of replicated.filter((x) => x.database === db)) {
        const tp = add(d, t.name)
        for (const c of TABLE_CHILDREN) {
          const cp = add(tp, c, c === 'metadata' ? `metadata format version: 1\ndate column: \nsampling expression: \nindex granularity: 8192\nmode: 0\n` : '')
          if (c !== 'replicas') continue
          for (const inst of ctx.cluster.instances.filter((i) => i.shard === shard)) {
            const rp = add(cp, inst.hostName)
            for (const rc of REPLICA_CHILDREN) {
              const value =
                rc === 'host'
                  ? `host: ${inst.hostName}\nport: 9009\ntcp_port: 9000\ndatabase: ${db}\ntable: ${t.name}\nscheme: http\n`
                  : rc === 'log_pointer'
                    ? String(120_332 + inst.index)
                    : ''
              add(rp, rc, value, rc === 'is_active')
            }
          }
        }
      }
    }
  }
  const ddl = add(add(ch, 'task_queue'), 'ddl')
  for (let i = 0; i < 8; i++) add(ddl, `query-${String(41 + i).padStart(10, '0')}`, 'version: 5\nquery: OPTIMIZE TABLE analytics.events ON CLUSTER default\n')
  return out
}

export function zookeeper(ctx: FixtureCtx): Row[] {
  const nodes = znodes(ctx)
  const children = new Map<string, number>()
  for (const n of nodes) children.set(n.path, (children.get(n.path) ?? 0) + 1)
  const weekStart = Math.floor(ctx.now / WEEK) * WEEK
  const top = zxid(ctx.now)
  return nodes.map((n) => {
    const full = n.path === '/' ? `/${n.name}` : `${n.path}/${n.name}`
    const r = rng(hashString(`znode:${full}`))
    const created = weekStart - 30 * 86400 + Math.floor(r() * 86400)
    // Ephemeral nodes are recreated with each session; pointers move with the log.
    const moving = n.ephemeral || n.name === 'log_pointer'
    const czxid = moving ? top - 5000 - Math.floor(r() * 1000) : 7 * 2 ** 32 + Math.floor(r() * 900_000)
    const mzxid = moving ? top - Math.floor(r() * 50) : czxid
    return {
      name: n.name,
      value: n.value,
      zookeeperName: 'default',
      czxid,
      mzxid,
      ctime: moving ? Math.floor(ctx.now) - 3600 - Math.floor(r() * 3600) : created,
      mtime: moving ? Math.floor(ctx.now) - Math.floor(r() * 60) : created,
      version: moving ? Math.floor(r() * 5000) : 0,
      cversion: children.get(full) ?? 0,
      aversion: 0,
      ephemeralOwner: n.ephemeral ? 72_057_594_037_928 + Math.floor(r() * 1000) : 0,
      dataLength: new TextEncoder().encode(n.value).length,
      numChildren: children.get(full) ?? 0,
      pzxid: mzxid,
      path: n.path,
    }
  })
}

// ------------------------------------------------------------ quorum views

/** system.zookeeper_info (26.1+): one row per Keeper node, as the four-letter-word commands report it. */
export function zookeeperInfo(ctx: FixtureCtx): Row[] {
  const nodes = znodes(ctx)
  const ephemerals = nodes.filter((n) => n.ephemeral).length
  const top = logIndex(ctx.now)
  const minute = Math.floor(ctx.now / 60)
  const uptime = ctx.now - (Math.floor(ctx.now / WEEK) * WEEK - 3 * 86400)
  return KEEPER_NODES.map((k) => {
    const r = rng(hashString(`keeper:${k.index}:${minute}`))
    const lag = k.leader ? 0 : Math.floor(r() * 3)
    const clients = ctx.cluster.instances.filter((i) => keeperFor(i) === k).length
    const received = Math.floor(uptime * (30 + 6 * clients))
    return {
      zookeeper_cluster_name: 'default',
      host: k.host,
      port: PORT,
      index: k.index,
      is_connected: 1,
      is_readonly: 0,
      version: `v${ctx.inst.version}`,
      avg_latency: Math.floor(r() * 2),
      max_latency: 8 + Math.floor(r() * 30),
      min_latency: 0,
      packets_received: received,
      packets_sent: received + Math.floor(uptime * 0.4),
      outstanding_requests: 0,
      server_state: k.leader ? 'leader' : 'follower',
      is_leader: k.leader ? 1 : 0,
      znode_count: nodes.length + 1,
      watch_count: clients * 14 + Math.floor(r() * 6),
      ephemerals_count: ephemerals,
      approximate_data_size: nodes.length * 180 + 4096,
      // mntr reports follower counts only on the leader.
      followers: k.leader ? KEEPERS - 1 : null,
      synced_followers: k.leader ? KEEPERS - 1 : null,
      pending_syncs: k.leader ? 0 : null,
      open_file_descriptor_count: 110 + clients * 4 + k.index,
      max_file_descriptor_count: 1_048_576,
      connections: clients,
      outstanding: 0,
      zxid: zxid(ctx.now) - lag,
      node_count: nodes.length + 1,
      snapshot_dir_size: 3 * (nodes.length * 220 + 8192),
      log_dir_size: 96 * 1024 * 1024 + (top % 100_000) * 120,
      first_log_idx: top - (top % 100_000) - 100_000,
      first_log_term: 7,
      last_log_idx: top - lag,
      last_log_term: 7,
      last_committed_idx: top - lag,
      leader_committed_log_idx: top,
      target_committed_log_idx: top,
      last_snapshot_idx: top - (top % 100_000),
    }
  })
}

/** system.keeper_cluster: the Raft configuration. */
export function keeperCluster(ctx: FixtureCtx): Row[] {
  return KEEPER_NODES.map((k) => ({
    server_id: k.index + 1,
    host: k.host,
    endpoint: `${k.host}:${RAFT_PORT}`,
    is_observer: false,
    priority: 1,
    is_leader: k.leader,
    is_self: false,
    last_log_index: logIndex(ctx.now),
  }))
}

/** system.zookeeper_connection: this instance's single session. */
export function zookeeperConnection(ctx: FixtureCtx): Row[] {
  const k = keeperFor(ctx.inst)
  const session = Math.max(1, ctx.inst.uptime - 5)
  const type = ctx.profile.columns['system.zookeeper_connection']?.find(([c]) => c === 'enabled_feature_flags')?.[1] ?? ''
  return [
    {
      name: 'default',
      host: k.host,
      port: PORT,
      index: k.index,
      connected_time: Math.floor(ctx.now) - session,
      session_uptime_elapsed_seconds: session,
      is_expired: 0,
      keeper_api_version: 0,
      client_id: 72_057_594_037_928 + ctx.inst.index,
      xid: Math.floor(session * 3) % 2 ** 31,
      // A Keeper of the same version supports every flag the client knows.
      enabled_feature_flags: [...type.matchAll(/'([A-Z_]+)' = /g)].map((m) => m[1]),
      availability_zone: '',
      session_timeout_ms: 30_000,
      last_zxid_seen: zxid(ctx.now),
    },
  ]
}
