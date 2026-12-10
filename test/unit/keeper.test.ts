import { describe, expect, test } from 'bun:test'
import { parseClusterConfig } from '../../src/cluster'
import { runSql } from '../../src/engine/run'

// chmonitor's Cluster Topology page draws the Keeper quorum from
// system.zookeeper_info (26.1+) and each node's session from
// system.zookeeper_connection. A quorum shows as healthy only when every
// Keeper is connected and exactly one voter leads.
const NOW = 1_796_900_000
const cluster = parseClusterConfig({ INSTANCES: '6', MOCK_CLICKHOUSE_VERSION: '26.10' }, '26.10')
const rows = (sql: string, instance = 0, now = NOW) => {
  const r = runSql(sql, { cluster, instance, now })
  return r.rows.map((row) => Object.fromEntries(r.cols.map((c, i) => [c.name, row[i]])))
}

describe('Keeper quorum', () => {
  test('three connected Keeper nodes with exactly one leader', () => {
    const k = rows('SELECT host, is_connected, is_leader, server_state, followers, synced_followers FROM system.zookeeper_info ORDER BY host')
    expect(k.map((x) => x.host)).toEqual(['keeper-1', 'keeper-2', 'keeper-3'])
    expect(k.every((x) => x.is_connected === 1)).toBe(true)
    expect(k.filter((x) => x.is_leader === 1).map((x) => x.server_state)).toEqual(['leader'])
    expect(k.filter((x) => x.is_leader === 0).every((x) => x.server_state === 'follower' && x.followers === null)).toBe(true)
    const leader = k.find((x) => x.is_leader === 1)
    expect([leader?.followers, leader?.synced_followers]).toEqual([2, 2])
  })

  test('followers never commit past the leader', () => {
    const k = rows('SELECT last_log_idx, last_committed_idx, leader_committed_log_idx FROM system.zookeeper_info')
    for (const x of k) expect(Number(x.last_committed_idx)).toBeLessThanOrEqual(Number(x.leader_committed_log_idx))
  })

  test('the same minute gives the same quorum, and the log moves forward', () => {
    const q = 'SELECT host, avg_latency, max_latency, znode_count, last_log_idx FROM system.zookeeper_info ORDER BY host'
    expect(rows(q, 0, NOW)).toEqual(rows(q, 0, NOW + 1))
    expect(Number(rows(q, 0, NOW + 600)[0]?.last_log_idx)).toBeGreaterThan(Number(rows(q, 0, NOW)[0]?.last_log_idx))
  })

  test('zookeeper_info does not exist before 26.1, as on a real server', () => {
    const old = parseClusterConfig({ INSTANCES: '6', MOCK_CLICKHOUSE_VERSION: '25.8' }, '25.8')
    expect(() => runSql('SELECT * FROM system.zookeeper_info', { cluster: old, instance: 0, now: NOW })).toThrow(/zookeeper_info/)
  })
})

describe('Keeper sessions', () => {
  test('each instance holds one live session with a quorum member', () => {
    const keepers = new Set(rows('SELECT host FROM system.zookeeper_info').map((x) => x.host))
    const used = new Set<unknown>()
    for (let i = 0; i < 6; i++) {
      const s = rows('SELECT host, port, is_expired FROM system.zookeeper_connection', i)
      expect(s).toHaveLength(1)
      expect(s[0]?.is_expired).toBe(0)
      expect(s[0]?.port).toBe(9181)
      expect(keepers.has(s[0]?.host)).toBe(true)
      used.add(s[0]?.host)
    }
    // Sessions spread over the quorum instead of piling on one node.
    expect(used.size).toBe(3)
  })
})

describe('znode tree', () => {
  test('numChildren matches the children listed under each path', () => {
    const all = rows('SELECT name, path, numChildren FROM system.zookeeper')
    const count = new Map<string, number>()
    for (const n of all) count.set(String(n.path), (count.get(String(n.path)) ?? 0) + 1)
    for (const n of all) {
      const full = n.path === '/' ? `/${n.name}` : `${n.path}/${n.name}`
      expect([full, n.numChildren]).toEqual([full, count.get(full) ?? 0])
    }
  })

  test('every replica path in system.replicas exists in Keeper', () => {
    for (let i = 0; i < 6; i++) {
      for (const r of rows('SELECT replica_path FROM system.replicas', i)) {
        const p = String(r.replica_path)
        const parent = p.slice(0, p.lastIndexOf('/'))
        const name = p.slice(p.lastIndexOf('/') + 1)
        expect(rows(`SELECT name FROM system.zookeeper WHERE path = '${parent}' AND name = '${name}'`, i)).toHaveLength(1)
      }
    }
  })
})

describe('demo topology', () => {
  test('six instances form three shards of two replicas with readable names', () => {
    const c = rows("SELECT shard_num, replica_num, host_name FROM system.clusters WHERE cluster = 'default' ORDER BY shard_num, replica_num")
    expect(c.map((x) => [x.shard_num, x.replica_num])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
      [3, 1],
      [3, 2],
    ])
    const names = c.map((x) => String(x.host_name))
    expect(new Set(names).size).toBe(6)
    // chmonitor labels a node with its first DNS label, cut at 13 characters.
    for (const n of names) expect(n.split('.')[0]?.length).toBeLessThanOrEqual(13)
  })

  test('scalar subqueries in a fan-out read each server, not the first one', () => {
    // chmonitor's live topology reads per-node CPU this way; one cached value made every node look the same.
    const r = rows(
      "SELECT hostname, cpu FROM clusterAllReplicas('default', view(SELECT hostName() AS hostname, (SELECT value FROM system.asynchronous_metrics WHERE metric = 'OSUserTimeNormalized') AS cpu))"
    )
    expect(r).toHaveLength(6)
    expect(new Set(r.map((x) => x.cpu)).size).toBeGreaterThan(1)
  })

  test('the logical clusters span every instance and accept fan-out', () => {
    for (const name of ['default', 'all-replicated', 'all-sharded']) {
      expect(rows(`SELECT count() AS n FROM system.clusters WHERE cluster = '${name}'`)[0]?.n).toBe(6)
      expect(rows(`SELECT count() AS n FROM clusterAllReplicas('${name}', view(SELECT hostName()))`)[0]?.n).toBe(6)
    }
  })
})
