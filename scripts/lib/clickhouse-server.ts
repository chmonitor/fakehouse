/**
 * Boot a throwaway ClickHouse server from an official binary.
 *
 * Adapted from chmonitor's scripts/audit-query-configs.ts: a real server (not
 * `clickhouse local`, which never creates the *_log tables) with an embedded
 * Keeper and every system log the dashboard reads, flushed every 500 ms.
 * Memory is capped so it fits next to other work on a shared host.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LOG_TABLES = [
  'opentelemetry_span_log',
  'query_log',
  'query_thread_log',
  'query_views_log',
  'part_log',
  'text_log',
  'trace_log',
  'metric_log',
  'asynchronous_metric_log',
  'crash_log',
  'session_log',
  'processors_profile_log',
  'zookeeper_log',
  'zookeeper_connection_log',
  'asynchronous_insert_log',
  'backup_log',
  'blob_storage_log',
  'error_log',
  'query_metric_log',
  'latency_log',
  'background_schedule_pool_log',
]

export interface HttpResult {
  status: number
  headers: Record<string, string>
  text: string
}

export class ClickHouseServer {
  private constructor(
    readonly url: string,
    private readonly proc: ReturnType<typeof spawn> | null,
    private readonly dir: string | null,
    private readonly auth = { user: 'default', password: '' }
  ) {}

  /** Connect to an already running server (e.g. a CI service container). */
  static attach(url: string, auth = { user: 'default', password: '' }): ClickHouseServer {
    return new ClickHouseServer(url.endsWith('/') ? url : `${url}/`, null, null, auth)
  }

  static async start(bin: string, port: number): Promise<ClickHouseServer> {
    const dir = mkdtempSync(join(tmpdir(), 'fakehouse-ch-'))
    const logs = LOG_TABLES.map((t) => {
      const partition = t === 'opentelemetry_span_log' ? '<partition_by>toYYYYMM(finish_date)</partition_by>' : ''
      return `<${t}><database>system</database><table>${t}</table>${partition}<flush_interval_milliseconds>500</flush_interval_milliseconds></${t}>`
    }).join('\n')
    writeFileSync(
      join(dir, 'config.xml'),
      `<clickhouse>
  <path>${dir}/data/</path><tmp_path>${dir}/tmp/</tmp_path><user_files_path>${dir}/uf/</user_files_path>
  <listen_host>127.0.0.1</listen_host>
  <http_port>${port}</http_port><tcp_port>${port + 1}</tcp_port>
  <timezone>UTC</timezone>
  <display_name>fakehouse-oracle</display_name>
  <max_server_memory_usage>1500000000</max_server_memory_usage>
  <mark_cache_size>67108864</mark_cache_size>
  <index_mark_cache_size>0</index_mark_cache_size>
  <uncompressed_cache_size>0</uncompressed_cache_size>
  <logger><level>error</level><log>${dir}/server.log</log><errorlog>${dir}/err.log</errorlog></logger>
  <keeper_server><tcp_port>${port + 2}</tcp_port><server_id>1</server_id>
    <log_storage_path>${dir}/keeper/log</log_storage_path><snapshot_storage_path>${dir}/keeper/snap</snapshot_storage_path>
    <raft_configuration><server><id>1</id><hostname>127.0.0.1</hostname><port>${port + 3}</port></server></raft_configuration>
  </keeper_server>
  <zookeeper><node><host>127.0.0.1</host><port>${port + 2}</port></node></zookeeper>
  <remote_servers><default><shard><replica><host>127.0.0.1</host><port>${port + 1}</port></replica></shard></default></remote_servers>
  <users><default><password></password><networks><ip>127.0.0.1</ip></networks><profile>default</profile><quota>default</quota><access_management>1</access_management></default></users>
  <distributed_ddl><path>/clickhouse/task_queue/ddl</path></distributed_ddl>
  <profiles><default/></profiles><quotas><default/></quotas>
${logs}
</clickhouse>
`
    )
    const proc = spawn(bin, ['server', '--config-file', join(dir, 'config.xml')], {
      // Without this the watchdog parent survives a kill of the child.
      env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: '0' },
      stdio: 'ignore',
    })
    const server = new ClickHouseServer(`http://127.0.0.1:${port}/`, proc, dir)
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) break
      try {
        if ((await fetch(`${server.url}ping`, { headers: { Connection: 'close' } })).ok) return server
      } catch {}
      await Bun.sleep(250)
    }
    server.stop()
    throw new Error(`${bin} server did not start; see ${dir}/err.log`)
  }

  /** POST a query; `search` holds settings, `param_*` and other URL params. */
  async request(sql: string, search: Record<string, string> = {}, headers: Record<string, string> = {}): Promise<HttpResult> {
    const url = new URL(this.url)
    // Password-less users go in the URL; a server started without users.xml
    // rejects an empty X-ClickHouse-Key header.
    const auth: Record<string, string> = this.auth.password ? { 'X-ClickHouse-User': this.auth.user, 'X-ClickHouse-Key': this.auth.password } : {}
    if (!this.auth.password) url.searchParams.set('user', this.auth.user)
    for (const [k, v] of Object.entries(search)) url.searchParams.set(k, v)
    // A fresh connection per request: some versions close the socket after an
    // exception and Bun would reuse it for the next query.
    const res = await fetch(url, {
      method: 'POST',
      headers: { Connection: 'close', ...auth, ...headers },
      body: sql,
      signal: AbortSignal.timeout(60_000),
    })
    const out: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
    return { status: res.status, headers: out, text: await res.text() }
  }

  async text(sql: string): Promise<string> {
    const r = await this.request(sql)
    if (r.status !== 200) throw new Error(`${sql}: ${r.text}`)
    return r.text
  }

  /**
   * Create the log tables and seed them with a few rows of real activity.
   * Writes (a default.events table) only to servers this script started, or
   * when FAKEHOUSE_SEED=1: an attached server may hold real data.
   */
  async warmUp(): Promise<void> {
    await this.request('SELECT 1 FORMAT Null')
    if (!this.proc && process.env.FAKEHOUSE_SEED !== '1') return
    await this.request('CREATE TABLE IF NOT EXISTS default.events (id UInt64, ts DateTime) ENGINE = MergeTree ORDER BY id')
    await this.request('INSERT INTO default.events SELECT number, now() FROM numbers(100)')
    await this.request('INSERT INTO default.events SELECT number, now() FROM numbers(100)')
    await this.request('SYSTEM FLUSH LOGS').catch(() => undefined)
  }

  stop(): void {
    this.proc?.kill('SIGKILL')
    if (this.dir) rmSync(this.dir, { recursive: true, force: true })
  }
}
