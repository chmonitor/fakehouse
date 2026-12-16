/**
 * Deterministic fixture rows for every system table.
 *
 * Specialised generators fill the columns that make dashboard pages look
 * real; every other column (and every table without a generator) is filled
 * by type and column-name heuristics. Rows are keyed by column name and then
 * projected onto the version's recorded schema, so a column only appears on
 * versions that have it. Times are relative to the query's `now`.
 */

import { hash64 } from '../engine/functions'
import { DAY, hashString, rng } from '../engine/values'
import { CHError } from '../errors'
import { bare, type CHType, inner, isDate, isDateTime, isDateTime64, isFloat, isInt, parseType, tupleElements } from '../types'
import { parseVersion } from '../versions'
import { keeperCluster, zookeeper, zookeeperConnection, zookeeperInfo } from './keeper'
import { DATABASES, ERROR_SAMPLES, isMergeTree, SAMPLE_QUERIES, USER_TABLES, USERS, type UserTable } from './model'
import type { SchemaProfile } from './schema'

export interface InstanceInfo {
  index: number
  hostName: string
  shard: number
  replica: number
  /** Seconds since start at query time. */
  uptime: number
  version: string
}

export interface FixtureCtx {
  inst: InstanceInfo
  cluster: { name: string; instances: InstanceInfo[] }
  now: number
  profile: SchemaProfile
}

type Row = Record<string, unknown>

const PROFILE_EVENTS = [
  'Query',
  'SelectQuery',
  'InsertQuery',
  'FileOpen',
  'ReadBufferFromFileDescriptorReadBytes',
  'SelectedParts',
  'SelectedRanges',
  'SelectedMarks',
  'SelectedRows',
  'SelectedBytes',
  'RealTimeMicroseconds',
  'UserTimeMicroseconds',
  'SystemTimeMicroseconds',
  'OSCPUVirtualTimeMicroseconds',
  'OSCPUWaitMicroseconds',
  'OSReadBytes',
  'OSWriteBytes',
  'NetworkReceiveBytes',
  'NetworkSendBytes',
  'Merge',
  'MergedRows',
  'MarkCacheHits',
  'MarkCacheMisses',
  'DiskReadElapsedMicroseconds',
  'QueryProfilerRuns',
]

const METRICS = [
  'Query',
  'Merge',
  'MergeParts',
  'Move',
  'PartMutation',
  'ReplicatedFetch',
  'ReplicatedSend',
  'ReplicatedChecks',
  'BackgroundMergesAndMutationsPoolTask',
  'BackgroundFetchesPoolTask',
  'BackgroundCommonPoolTask',
  'BackgroundMovePoolTask',
  'BackgroundSchedulePoolTask',
  'DiskSpaceReservedForMerge',
  'DistributedSend',
  'QueryPreempted',
  'TCPConnection',
  'MySQLConnection',
  'HTTPConnection',
  'InterserverConnection',
  'PostgreSQLConnection',
  'OpenFileForRead',
  'OpenFileForWrite',
  'Read',
  'Write',
  'NetworkReceive',
  'NetworkSend',
  'SendScalars',
  'SendExternalTables',
  'QueryThread',
  'ReadonlyReplica',
  'MemoryTracking',
  'EphemeralNode',
  'ZooKeeperSession',
  'ZooKeeperWatch',
  'ZooKeeperRequest',
  'DelayedInserts',
  'ContextLockWait',
  'StorageBufferRows',
  'StorageBufferBytes',
  'DictCacheRequests',
  'Revision',
  'VersionInteger',
  'RWLockWaitingReaders',
  'RWLockActiveReaders',
  'GlobalThread',
  'GlobalThreadActive',
  'LocalThread',
  'LocalThreadActive',
  'PartsActive',
  'PartsOutdated',
  'PartsTemporary',
  'PartsPreActive',
  'PartsCompact',
  'PartsWide',
  'MaxPushedDDLEntryID',
  'KafkaConsumers',
  'AsyncInsertCacheSize',
  'MMappedFiles',
  'CacheDetachedFileSegments',
  'FilesystemCacheSize',
]

const ASYNC_METRICS: [string, (r: () => number, ctx: FixtureCtx) => number][] = [
  ['OSMemoryTotal', () => 68_719_476_736],
  ['OSMemoryAvailable', (r) => 41_000_000_000 + Math.floor(r() * 4e9)],
  ['OSMemoryFreeWithoutCached', (r) => 12_000_000_000 + Math.floor(r() * 2e9)],
  ['MemoryResident', (r) => 9_800_000_000 + Math.floor(r() * 1e9)],
  ['MemoryResidentMax', () => 14_200_000_000],
  ['CGroupMemoryTotal', () => 68_719_476_736],
  ['CGroupMaxCPU', () => 16],
  ['NumberOfPhysicalCPUCores', () => 8],
  ['NumberOfCPUCores', () => 16],
  ['LoadAverage1', (r) => 2 + r() * 3],
  ['LoadAverage5', (r) => 2 + r() * 2],
  ['LoadAverage15', (r) => 2 + r()],
  ['OSUserTimeNormalized', (r) => 0.2 + r() * 0.3],
  ['OSSystemTimeNormalized', (r) => 0.03 + r() * 0.05],
  ['OSIdleTimeNormalized', (r) => 0.5 + r() * 0.2],
  ['OSIOWaitTimeNormalized', (r) => r() * 0.03],
  ['OSUserTime', (r) => 4 + r() * 3],
  ['OSSystemTime', (r) => 0.5 + r()],
  ['Uptime', (_r, c) => c.inst.uptime],
  ['NumberOfDatabases', () => DATABASES.length + 3],
  ['NumberOfTables', () => USER_TABLES.length + 120],
  ['TotalPartsOfMergeTreeTables', () => 1834],
  ['TotalRowsOfMergeTreeTables', () => USER_TABLES.reduce((s, t) => s + t.totalRows, 0)],
  ['TotalBytesOfMergeTreeTables', () => USER_TABLES.reduce((s, t) => s + t.totalBytes, 0)],
  ['MaxPartCountForPartition', (r) => 18 + Math.floor(r() * 12)],
  ['ReplicasMaxAbsoluteDelay', (r) => Math.floor(r() * 3)],
  ['ReplicasMaxQueueSize', (r) => Math.floor(r() * 8)],
  ['ReplicasSumQueueSize', (r) => Math.floor(r() * 12)],
  ['ReplicasMaxInsertsInQueue', () => 0],
  ['ReplicasMaxMergesInQueue', (r) => Math.floor(r() * 3)],
  ['MarkCacheBytes', () => 2_147_483_648],
  ['MarkCacheFiles', () => 18_220],
  ['UncompressedCacheBytes', () => 0],
  ['PrimaryKeyBytesInMemory', () => 391_102_812],
  ['jemalloc.allocated', (r) => 8_300_000_000 + Math.floor(r() * 1e9)],
  ['jemalloc.resident', (r) => 9_100_000_000 + Math.floor(r() * 1e9)],
  ['FilesystemMainPathTotalBytes', () => 4_398_046_511_104],
  ['FilesystemMainPathAvailableBytes', () => 2_901_000_000_000],
  ['FilesystemMainPathUsedBytes', () => 1_497_046_511_104],
  ['FilesystemLogsPathTotalBytes', () => 107_374_182_400],
  ['FilesystemLogsPathAvailableBytes', () => 88_000_000_000],
  ['TCPThreads', (r) => 8 + Math.floor(r() * 10)],
  ['HTTPThreads', (r) => 4 + Math.floor(r() * 6)],
  ['InterserverThreads', () => 2],
  ['NetworkReceiveBytes_eth0', (r) => 1_200_000 + Math.floor(r() * 2e6)],
  ['NetworkSendBytes_eth0', (r) => 900_000 + Math.floor(r() * 2e6)],
  ['BlockReadBytes_nvme0n1', (r) => 8_000_000 + Math.floor(r() * 2e7)],
  ['BlockWriteBytes_nvme0n1', (r) => 5_000_000 + Math.floor(r() * 2e7)],
  ['OSOpenFiles', () => 4211],
  ['OSThreadsTotal', () => 812],
  ['OSProcessesRunning', () => 3],
]

const EVENTS: [string, number][] = [
  ['Query', 1_284_331],
  ['SelectQuery', 1_102_920],
  ['InsertQuery', 181_411],
  ['FailedQuery', 1_822],
  ['FailedSelectQuery', 1_510],
  ['FailedInsertQuery', 312],
  ['QueryTimeMicroseconds', 912_337_120_331],
  ['SelectQueryTimeMicroseconds', 801_220_771_019],
  ['InsertQueryTimeMicroseconds', 111_116_349_312],
  ['InsertedRows', 98_331_200_771],
  ['InsertedBytes', 7_801_110_334_221],
  ['MergedRows', 412_009_331_221],
  ['MergedUncompressedBytes', 33_120_997_221_001],
  ['Merge', 88_412],
  ['SelectedRows', 3_412_009_331_221],
  ['SelectedBytes', 211_009_331_221_312],
  ['ReplicatedPartFetches', 4_120],
  ['ReplicatedPartFailedFetches', 3],
  ['DelayedInserts', 12],
  ['RejectedInserts', 0],
  ['ZooKeeperTransactions', 1_220_331],
  ['ZooKeeperWatchResponse', 41_201],
  ['MarkCacheHits', 88_120_331],
  ['MarkCacheMisses', 1_203_311],
  ['QueryMemoryLimitExceeded', 4],
  ['DistributedConnectionFailTry', 2],
  ['ContextLock', 18_331_201],
  ['NetworkReceiveBytes', 91_220_331_120],
  ['NetworkSendBytes', 211_330_221_008],
  ['OSCPUVirtualTimeMicroseconds', 7_112_009_331_221],
]

/**
 * Hours of history the generated logs span: three years, so every dashboard
 * preset (24h through 12M+) has rows. One constant, so a range change is one edit.
 */
const HISTORY_HOURS = 3 * 365 * 24

/** Hours of history each log table holds, and its row count. */
const LOG_SPAN: Record<string, [number, number]> = {
  query_log: [HISTORY_HOURS, 160],
  query_thread_log: [HISTORY_HOURS, 80],
  part_log: [HISTORY_HOURS, 120],
  text_log: [HISTORY_HOURS, 80],
  metric_log: [HISTORY_HOURS, 144],
  asynchronous_metric_log: [HISTORY_HOURS, 96],
  trace_log: [HISTORY_HOURS, 60],
  session_log: [HISTORY_HOURS, 60],
  processors_profile_log: [HISTORY_HOURS, 60],
  query_views_log: [HISTORY_HOURS, 30],
  zookeeper_log: [HISTORY_HOURS, 40],
  zookeeper_connection_log: [HISTORY_HOURS, 10],
  crash_log: [HISTORY_HOURS, 2],
  backup_log: [HISTORY_HOURS, 8],
  error_log: [HISTORY_HOURS, 48],
  query_metric_log: [HISTORY_HOURS, 60],
  latency_log: [HISTORY_HOURS, 48],
  asynchronous_insert_log: [HISTORY_HOURS, 40],
  blob_storage_log: [HISTORY_HOURS, 20],
  opentelemetry_span_log: [HISTORY_HOURS, 30],
  background_schedule_pool_log: [HISTORY_HOURS, 30],
  filesystem_cache_log: [HISTORY_HOURS, 20],
  s3queue_log: [HISTORY_HOURS, 10],
}

/** [hours, rows] for a log table; other tables keep a day of rows. */
function logSpan(table: string): [number, number] {
  return LOG_SPAN[table] ?? (table.endsWith('_log') ? [HISTORY_HOURS, 30] : [24, 6])
}

const userTableName = (t: UserTable) => `${t.database}.${t.name}`
const mergeTreeTables = USER_TABLES.filter(isMergeTree)

const uuids = new Map<string, string>()

/** Deterministic UUID for a seed; memoized because tables rebuild every minute with the same seeds. */
function uuid(seed: string): string {
  const hit = uuids.get(seed)
  if (hit) return hit
  const h = (n: number) => hashString(`${seed}:${n}`).toString(16).padStart(8, '0')
  const s = h(1) + h(2) + h(3) + h(4)
  const id = `${s.slice(0, 8)}-${s.slice(8, 12)}-4${s.slice(13, 16)}-a${s.slice(17, 20)}-${s.slice(20, 32)}`
  if (uuids.size >= 20_000) uuids.clear()
  uuids.set(seed, id)
  return id
}

/** Age in seconds of row i of n on the history curve, reaching `span` at the oldest row. */
function ageAt(i: number, n: number, span: number): number {
  return n > 1 ? span * (i / (n - 1)) ** 3 : 0
}

/**
 * Event time of row i of n spread over `hours` before now (newest first).
 * Cubic spacing keeps the last day dense enough for 24h charts while the
 * oldest row still fills the whole window.
 */
function spread(ctx: FixtureCtx, i: number, n: number, hours: number, r: () => number): number {
  const span = hours * 3600
  const age = ageAt(i, n, span)
  const gap = i < n - 1 ? ageAt(i + 1, n, span) - age : age - ageAt(Math.max(0, i - 1), n, span)
  return Math.floor(ctx.now - age - Math.floor(r() * Math.min(60, gap / 2)))
}

function partsFor(t: UserTable, ctx: FixtureCtx): Row[] {
  if (!isMergeTree(t)) return []
  const r = rng(hashString(`parts:${userTableName(t)}:${ctx.inst.index}`))
  const today = Math.floor(ctx.now / DAY)
  const partitions = t.daily ? 7 : 3
  const out: Row[] = []
  let total = 0
  const perPartition: number[] = []
  for (let p = 0; p < partitions; p++) {
    const n = 2 + Math.floor(r() * 4)
    perPartition.push(n)
    total += n
  }
  let k = 0
  for (let p = 0; p < partitions; p++) {
    // Daily tables keep a week (their TTLs are short); the rest span the history window.
    const day = t.daily ? today - p : today - Math.round((p * HISTORY_HOURS) / 24 / (partitions - 1))
    const date = new Date(day * DAY * 1000)
    const ym = date.getUTCFullYear() * 100 + date.getUTCMonth() + 1
    const partition = t.daily ? String(ym * 100 + date.getUTCDate()) : String(ym)
    for (let j = 0; j < (perPartition[p] as number); j++) {
      const share = (0.5 + r()) / total
      const rows = Math.max(1, Math.floor(t.totalRows * share))
      const bytes = Math.max(512, Math.floor(t.totalBytes * share))
      const level = j === 0 ? 3 + Math.floor(r() * 4) : Math.floor(r() * 2)
      const minBlock = k * 100 + 1
      const maxBlock = minBlock + (level ? 40 + Math.floor(r() * 60) : 0)
      const modified = Math.floor(ctx.now) - Math.floor(r() * (t.daily ? 6 : 72) * 3600) - p * DAY
      out.push({
        partition,
        partition_id: partition,
        name: `${partition}_${minBlock}_${maxBlock}_${level}`,
        part_type: rows > 1_000_000 ? 'Wide' : 'Compact',
        active: 1,
        marks: Math.ceil(rows / 8192),
        rows,
        bytes_on_disk: bytes,
        data_compressed_bytes: Math.floor(bytes * 0.97),
        data_uncompressed_bytes: Math.floor(bytes * (4 + r() * 6)),
        primary_key_bytes_in_memory: Math.floor(rows / 8192) * 16,
        primary_key_bytes_in_memory_allocated: Math.floor(rows / 8192) * 24,
        marks_bytes: Math.ceil(rows / 8192) * 48,
        modification_time: modified,
        remove_time: 0,
        refcount: 1,
        min_date: day,
        max_date: day,
        min_time: day * DAY,
        max_time: day * DAY + DAY - 1,
        min_block_number: minBlock,
        max_block_number: maxBlock,
        level,
        data_version: maxBlock,
        database: t.database,
        table: t.name,
        engine: t.engine,
        disk_name: 'default',
        path: `/var/lib/clickhouse/store/${uuid(userTableName(t)).slice(0, 3)}/${uuid(userTableName(t))}/${partition}_${minBlock}_${maxBlock}_${level}/`,
        is_frozen: 0,
        hash_of_all_files: uuid(`${t.name}${k}`).replace(/-/g, ''),
        uuid: '00000000-0000-0000-0000-000000000000',
      })
      k++
    }
  }
  return out
}

type CellGen = (i: number, r: () => number) => unknown

/** generic() for one row; prefer genericColumn when filling a whole column. */
function generic(col: string, type: CHType, i: number, r: () => number, ctx: FixtureCtx, table: string): unknown {
  return genericColumn(col, type, ctx, table)(i, r)
}

/**
 * Plausible values for a column no generator fills, chosen from its name and
 * type. The name and type checks run once per column; the returned function
 * runs once per row.
 */
function genericColumn(col: string, type: CHType, ctx: FixtureCtx, table: string): CellGen {
  const t = type.base === 'LowCardinality' ? inner(type) : type
  if (t.base === 'Nullable') return genericColumn(col, inner(t), ctx, table)
  const lc = col.toLowerCase()
  const [hours, n] = logSpan(table)
  const userTable = (i: number) => mergeTreeTables[i % mergeTreeTables.length] as UserTable
  const constant = (v: unknown) => () => v
  switch (t.base) {
    case 'String':
    case 'FixedString': {
      if (/^(hostname|host_name|host|server|replica_name)$/.test(lc)) return constant(ctx.inst.hostName)
      if (lc === 'database' || lc === 'current_database') return (i) => userTable(i).database
      if (lc === 'table') return (i) => userTable(i).name
      if (/(^|_)user$|^initial_user$|^user_name$/.test(lc)) return (i) => USERS[i % USERS.length]
      if (/query_id$/.test(lc)) return (i) => uuid(`${table}:${ctx.inst.index}:${i}`)
      if (lc === 'query' || lc === 'formatted_query') return (i) => (SAMPLE_QUERIES[i % SAMPLE_QUERIES.length] as { query: string }).query
      if (lc === 'cluster') return constant(ctx.cluster.name)
      if (lc === 'version' || lc === 'revision') return constant(ctx.inst.version)
      if (/exception|stack_trace|error$/.test(lc)) return constant('')
      if (lc === 'engine') return constant('MergeTree')
      if (lc === 'policy_name' || lc === 'storage_policy') return constant('default')
      if (/disk/.test(lc)) return constant('default')
      if (/path$/.test(lc)) return constant('/var/lib/clickhouse/')
      if (lc === 'name') return (i) => `${table}_${i + 1}`
      if (lc === 'description' || lc === 'comment') return constant('')
      if (/interface|client_name/.test(lc)) return constant('ClickHouse client')
      if (/address/.test(lc)) return (i) => `10.0.0.${10 + (i % 20)}`
      return constant('')
    }
    case 'UUID':
      return (i) => uuid(`${table}:${col}:${i}`)
    case 'IPv4':
      return (i) => `10.0.0.${10 + (i % 20)}`
    case 'IPv6':
      return (i) => `::ffff:10.0.0.${10 + (i % 20)}`
    case 'Bool':
      return (i) => i % 3 !== 0
    case 'Date':
    case 'Date32':
      return (i, r) => Math.floor(spread(ctx, i, n, hours, r) / DAY)
    case 'DateTime':
      if (/remove_time|_end$|finish/.test(lc)) return constant(0)
      return (i, r) => spread(ctx, i, n, hours, r)
    case 'DateTime64':
      return (i, r) => spread(ctx, i, n, hours, r) + Math.floor(r() * 1e6) / 1e6
    case 'Enum8':
    case 'Enum16': {
      const values = t.args.map((a) => /^'((?:[^'\\]|\\.)*)'/.exec((a as { lit: string }).lit)?.[1] ?? '')
      return (i) => values[Math.min(values.length - 1, i % Math.min(values.length, 2))] ?? ''
    }
    case 'Array': {
      if (/databases/.test(lc)) return (i) => [userTable(i).database]
      if (/tables/.test(lc)) return (i) => [userTableName(userTable(i))]
      if (/thread_ids/.test(lc)) return (i) => [100 + i, 200 + i]
      if (/trace/.test(lc)) return (i) => [140737488355328 + i * 4096, 140737488359424 + i * 4096]
      return () => []
    }
    case 'Map': {
      if (/profileevents/.test(lc))
        return (_i, r) => {
          const m = new Map<string, unknown>()
          for (const [k, name] of PROFILE_EVENTS.entries()) m.set(name, Math.floor(r() * 10 ** (3 + (k % 6))))
          return m
        }
      if (/settings/.test(lc))
        return () =>
          new Map<string, unknown>([
            ['max_threads', '8'],
            ['max_memory_usage', '10000000000'],
          ])
      return () => new Map<string, unknown>()
    }
    case 'Tuple': {
      const parts = tupleElements(t).map((e) => genericColumn(e.name ?? '', e.type, ctx, table))
      return (i, r) => parts.map((g) => g(i, r))
    }
    default:
      break
  }
  if (isFloat(t) || /^Decimal/.test(t.base)) {
    if (/elapsed|duration|seconds/.test(lc)) return (_i, r) => Math.round((0.05 + r() * 4) * 1e6) / 1e6
    if (/ratio|progress|percent|pct/.test(lc)) return (_i, r) => Math.round(r() * 1e4) / 1e4
    return (_i, r) => Math.round(r() * 1e6) / 100
  }
  if (isInt(t)) {
    if (/^(is_|has_|active$)/.test(lc)) return constant(1)
    if (/port/.test(lc)) return constant(9000)
    if (/shard_num|replica_num|shard_weight/.test(lc)) return constant(1)
    if (/bytes|memory|size/.test(lc)) return (_i, r) => Math.floor(r() * 2e9)
    if (/rows|marks/.test(lc)) return (_i, r) => Math.floor(r() * 5e6)
    if (/duration_ms|_ms$/.test(lc)) return (_i, r) => Math.floor(5 + r() * 3000)
    if (/microseconds|_us$/.test(lc)) return (_i, r) => Math.floor(r() * 5e6)
    if (/count|num|total|number/.test(lc)) return (_i, r) => Math.floor(r() * 200)
    if (/code$/.test(lc)) return constant(0)
    if (/^CurrentMetric_|^ProfileEvent_/i.test(col)) return (_i, r) => Math.floor(r() * 1000)
    return (_i, r) => Math.floor(r() * 100)
  }
  return constant(null)
}

function queryLog(ctx: FixtureCtx): Row[] {
  const [hours, n] = LOG_SPAN.query_log as [number, number]
  const r = rng(hashString(`query_log:${ctx.inst.index}`))
  const rows: Row[] = []
  for (let i = 0; i < n; i++) {
    const sample = SAMPLE_QUERIES[i % SAMPLE_QUERIES.length] as (typeof SAMPLE_QUERIES)[number]
    const failed = i % 23 === 7
    const err = ERROR_SAMPLES[i % ERROR_SAMPLES.length] as (typeof ERROR_SAMPLES)[number]
    const t = spread(ctx, i, n, hours, r)
    const dur = Math.floor(sample.kind === 'Insert' ? 20 + r() * 400 : 5 + r() ** 3 * 9000)
    const readRows = sample.kind === 'Select' ? Math.floor(r() * 5e8) : 0
    const id = uuid(`q:${ctx.inst.index}:${i}`)
    const pe = new Map<string, number>()
    pe.set('Query', 1)
    pe.set('SelectedRows', readRows)
    pe.set('SelectedBytes', readRows * 64)
    pe.set('RealTimeMicroseconds', dur * 1000 * 4)
    pe.set('UserTimeMicroseconds', dur * 900)
    pe.set('SystemTimeMicroseconds', dur * 80)
    pe.set('OSCPUVirtualTimeMicroseconds', dur * 980)
    pe.set('NetworkSendBytes', Math.floor(r() * 1e6))
    pe.set('MarkCacheHits', Math.floor(r() * 4000))
    pe.set('MarkCacheMisses', Math.floor(r() * 40))
    pe.set('Merge', 0)
    rows.push({
      type: failed ? 'ExceptionWhileProcessing' : 'QueryFinish',
      event_date: Math.floor(t / DAY),
      event_time: t,
      event_time_microseconds: t + 0.123456,
      query_start_time: t - Math.floor(dur / 1000),
      query_start_time_microseconds: t - dur / 1000,
      query_duration_ms: dur,
      read_rows: readRows,
      read_bytes: readRows * 64,
      written_rows: sample.kind === 'Insert' ? Math.floor(r() * 2e6) : 0,
      written_bytes: sample.kind === 'Insert' ? Math.floor(r() * 2e8) : 0,
      result_rows: sample.kind === 'Select' ? Math.floor(r() * 1000) : 0,
      result_bytes: sample.kind === 'Select' ? Math.floor(r() * 64000) : 0,
      memory_usage: Math.floor(4e6 + r() ** 2 * 6e9),
      peak_threads_usage: 1 + Math.floor(r() * 16),
      current_database: sample.databases[0],
      query: sample.query,
      formatted_query: '',
      normalized_query_hash: hash64(sample.query),
      query_kind: sample.kind,
      databases: sample.databases,
      tables: sample.tables,
      columns: [],
      exception_code: failed ? err.code : 0,
      exception: failed ? `Code: ${err.code}. DB::Exception: ${err.message}. (${err.name}) (version ${ctx.inst.version} (official build))` : '',
      stack_trace: '',
      is_initial_query: 1,
      user: USERS[i % USERS.length],
      query_id: id,
      initial_user: USERS[i % USERS.length],
      initial_query_id: id,
      initial_address: '::ffff:10.0.1.20',
      address: '::ffff:10.0.1.20',
      interface: i % 3 === 0 ? 1 : 2,
      http_user_agent: i % 3 === 0 ? '' : 'clickhouse-js/1.0',
      client_name: i % 3 === 0 ? 'ClickHouse client' : '',
      ProfileEvents: pe,
      log_comment: '',
      thread_ids: [100 + i, 101 + i],
      peak_memory_usage: Math.floor(4e6 + r() ** 2 * 6e9),
      query_cache_usage: 'None',
    })
  }
  return rows
}

function processes(ctx: FixtureCtx): Row[] {
  const r = rng(hashString(`processes:${ctx.inst.index}`))
  // A busy instance: a mix of short and long-running queries from several users.
  return Array.from({ length: 48 }, (_, i) => {
    const sample = SAMPLE_QUERIES[(i * 3 + ctx.inst.index) % SAMPLE_QUERIES.length] as (typeof SAMPLE_QUERIES)[number]
    const elapsed = Math.round((0.05 + r() * (i % 7 === 0 ? 240 : 20)) * 1e6) / 1e6
    const read = Math.floor(r() * 3e8)
    const user = USERS[i % USERS.length]
    return {
      is_initial_query: 1,
      user,
      query_id: uuid(`p:${ctx.inst.index}:${i}`),
      address: `::ffff:10.0.${ctx.inst.shard}.${20 + (i % 12)}`,
      port: 50000 + i,
      initial_user: user,
      initial_query_id: uuid(`p:${ctx.inst.index}:${i}`),
      interface: 1 + (i % 2),
      elapsed,
      is_cancelled: 0,
      read_rows: read,
      read_bytes: read * 48,
      total_rows_approx: read * 2,
      written_rows: 0,
      written_bytes: 0,
      memory_usage: Math.floor(1e8 + r() * 3e9),
      peak_memory_usage: Math.floor(2e8 + r() * 4e9),
      query: sample.query,
      query_kind: sample.kind,
      current_database: sample.databases[0],
      thread_ids: [10 + i, 20 + i, 30 + i],
      client_name: i % 3 === 0 ? 'ClickHouse client' : i % 3 === 1 ? 'chmonitor' : 'Grafana',
      client_hostname: `app-${(i % 9) + 1}`,
      os_user: 'app',
      distributed_depth: 0,
    }
  })
}

function tables(ctx: FixtureCtx): Row[] {
  const sys = ctx.profile.systemTables.map((full) => ({
    database: 'system',
    name: full.slice('system.'.length),
    engine: /_log$/.test(full) ? 'MergeTree' : `System${full.slice(7).replace(/(^|_)(\w)/g, (_m, _a, c: string) => c.toUpperCase())}`,
    is_temporary: 0,
    metadata_modification_time: Math.floor(ctx.now) - ctx.inst.uptime,
    total_rows: null,
    total_bytes: null,
    data_paths: [],
    create_table_query: '',
    storage_policy: '',
    partition_key: '',
    sorting_key: '',
    primary_key: '',
    comment: '',
    uuid: uuid(full),
    dependencies_database: [],
    dependencies_table: [],
    has_own_data: 1,
  }))
  const user = USER_TABLES.map((t) => {
    const parts = partsFor(t, ctx)
    const cols = t.columns.map(([n, ty]) => `${n} ${ty}`).join(', ')
    const engineClause = isMergeTree(t)
      ? `ENGINE = ${t.engine}${t.engine.startsWith('Replicated') ? `('/clickhouse/tables/{shard}/${t.database}/${t.name}', '{replica}')` : ''}${t.partitionKey ? ` PARTITION BY ${t.partitionKey}` : ''} ORDER BY (${t.sortingKey})${t.ttl ? ` TTL ${t.ttl}` : ''} SETTINGS index_granularity = 8192`
      : t.engine === 'Distributed'
        ? `ENGINE = Distributed('${ctx.cluster.name}', 'default', 'orders', rand())`
        : ''
    const create =
      t.engine === 'MaterializedView'
        ? `CREATE MATERIALIZED VIEW ${t.database}.${t.name} TO analytics.daily_stats (${cols}) AS SELECT toDate(event_time) AS day, event_type, count() AS events, uniq(user_id) AS users FROM analytics.events GROUP BY day, event_type`
        : `CREATE TABLE ${t.database}.${t.name} (${cols}) ${engineClause}`
    return {
      database: t.database,
      name: t.name,
      engine: t.engine,
      is_temporary: 0,
      uuid: uuid(userTableName(t)),
      data_paths: isMergeTree(t) ? [`/var/lib/clickhouse/store/${uuid(userTableName(t)).slice(0, 3)}/${uuid(userTableName(t))}/`] : [],
      metadata_path: `/var/lib/clickhouse/metadata/${t.database}/${t.name}.sql`,
      metadata_modification_time: Math.floor(ctx.now) - 40 * DAY,
      create_table_query: create,
      engine_full: engineClause.replace(/^ENGINE = /, ''),
      partition_key: t.partitionKey,
      sorting_key: t.sortingKey,
      primary_key: t.sortingKey,
      sampling_key: '',
      storage_policy: isMergeTree(t) ? 'default' : '',
      total_rows: isMergeTree(t) ? parts.reduce((s, p) => s + (p.rows as number), 0) : null,
      total_bytes: isMergeTree(t) ? parts.reduce((s, p) => s + (p.bytes_on_disk as number), 0) : null,
      total_bytes_uncompressed: isMergeTree(t) ? parts.reduce((s, p) => s + (p.data_uncompressed_bytes as number), 0) : null,
      parts: isMergeTree(t) ? parts.length : null,
      active_parts: isMergeTree(t) ? parts.length : null,
      total_marks: isMergeTree(t) ? parts.reduce((s, p) => s + (p.marks as number), 0) : null,
      lifetime_rows: null,
      lifetime_bytes: null,
      comment: t.comment ?? '',
      has_own_data: isMergeTree(t) ? 1 : 0,
      loading_dependencies_database: [],
      loading_dependencies_table: [],
      loading_dependent_database: [],
      loading_dependent_table: [],
      dependencies_database: t.name === 'events' ? ['analytics'] : [],
      dependencies_table: t.name === 'events' ? ['events_daily_mv'] : [],
      as_select:
        t.engine === 'MaterializedView'
          ? 'SELECT toDate(event_time) AS day, event_type, count() AS events, uniq(user_id) AS users FROM analytics.events GROUP BY day, event_type'
          : '',
    }
  })
  return [...user, ...sys]
}

function columns(ctx: FixtureCtx): Row[] {
  const out: Row[] = []
  for (const t of USER_TABLES) {
    t.columns.forEach(([name, type], i) => {
      const r = rng(hashString(`col:${t.name}:${name}`))
      const comp = isMergeTree(t) ? Math.floor((t.totalBytes / t.columns.length) * (0.5 + r())) : 0
      out.push({
        database: t.database,
        table: t.name,
        name,
        type,
        position: i + 1,
        default_kind: '',
        default_expression: '',
        data_compressed_bytes: comp,
        data_uncompressed_bytes: comp * (3 + Math.floor(r() * 6)),
        marks_bytes: Math.floor(comp / 1000),
        comment: '',
        is_in_partition_key: t.partitionKey.includes(name) ? 1 : 0,
        is_in_sorting_key: t.sortingKey.includes(name) ? 1 : 0,
        is_in_primary_key: t.sortingKey.includes(name) ? 1 : 0,
        is_in_sampling_key: 0,
        compression_codec: '',
      })
    })
  }
  for (const [full, cols] of Object.entries(ctx.profile.columns)) {
    cols.forEach(([name, type], i) => {
      out.push({
        database: 'system',
        table: full.slice(7),
        name,
        type,
        position: i + 1,
        default_kind: '',
        default_expression: '',
        data_compressed_bytes: 0,
        data_uncompressed_bytes: 0,
        marks_bytes: 0,
        comment: '',
      })
    })
  }
  return out
}

function settingsRows(list: [string, string, string][], tableKey: string): Row[] {
  const changed: Record<string, string> = {
    max_threads: '16',
    max_memory_usage: '10000000000',
    max_execution_time: '300',
    parts_to_throw_insert: '600',
    parts_to_delay_insert: '300',
  }
  return list.map(([name, value, type]) => ({
    name,
    value: changed[name] ?? value,
    changed: changed[name] ? 1 : 0,
    description: `${tableKey} setting ${name}`,
    min: null,
    max: null,
    readonly: 0,
    type,
    default: value,
    alias_for: '',
    is_obsolete: 0,
    tier: 'Production',
  }))
}

function clusters(ctx: FixtureCtx): Row[] {
  // [cluster, shard, replica] of each instance: the physical layout, then the operator's logical clusters.
  const layouts: [string, (i: InstanceInfo) => [number, number]][] = [
    [ctx.cluster.name, (i) => [i.shard, i.replica]],
    ['all-replicated', (i) => [1, i.index + 1]],
    ['all-sharded', (i) => [i.index + 1, 1]],
  ]
  return layouts.flatMap(([cluster, at]) => ctx.cluster.instances.map((inst) => clusterRow(ctx, inst, cluster, ...at(inst))))
}

function clusterRow(ctx: FixtureCtx, inst: InstanceInfo, cluster: string, shard: number, replica: number): Row {
  return {
    cluster,
    shard_num: shard,
    shard_weight: 1,
    internal_replication: 1,
    replica_num: replica,
    host_name: inst.hostName,
    host_address: `10.0.0.${10 + inst.index}`,
    port: 9000,
    is_local: inst.index === ctx.inst.index ? 1 : 0,
    user: 'default',
    default_database: '',
    errors_count: 0,
    slowdowns_count: 0,
    estimated_recovery_time: 0,
    database_shard_name: '',
    database_replica_name: '',
    is_active: null,
    replication_lag: null,
    recovery_time: null,
    shard_name: String(shard),
  }
}

function replicas(ctx: FixtureCtx): Row[] {
  return USER_TABLES.filter((t) => t.engine.startsWith('Replicated')).map((t, i) => {
    const r = rng(hashString(`rep:${t.name}:${ctx.inst.index}`))
    const peers = ctx.cluster.instances.filter((x) => x.shard === ctx.inst.shard)
    return {
      database: t.database,
      table: t.name,
      engine: t.engine,
      is_leader: ctx.inst.replica === 1 ? 1 : 0,
      can_become_leader: 1,
      is_readonly: 0,
      is_session_expired: 0,
      future_parts: Math.floor(r() * 2),
      parts_to_check: 0,
      zookeeper_name: 'default',
      zookeeper_path: `/clickhouse/tables/${ctx.inst.shard}/${t.database}/${t.name}`,
      replica_name: ctx.inst.hostName,
      replica_path: `/clickhouse/tables/${ctx.inst.shard}/${t.database}/${t.name}/replicas/${ctx.inst.hostName}`,
      columns_version: -1,
      queue_size: Math.floor(r() * 4),
      inserts_in_queue: Math.floor(r() * 2),
      merges_in_queue: Math.floor(r() * 3),
      part_mutations_in_queue: 0,
      queue_oldest_time: Math.floor(ctx.now) - Math.floor(r() * 120),
      inserts_oldest_time: 0,
      merges_oldest_time: 0,
      part_mutations_oldest_time: 0,
      log_max_index: 120_331 + i,
      log_pointer: 120_332 + i,
      last_queue_update: Math.floor(ctx.now) - 2,
      absolute_delay: Math.floor(r() * 3),
      total_replicas: peers.length,
      active_replicas: peers.length,
      lost_part_count: 0,
      last_queue_update_exception: '',
      zookeeper_exception: '',
      replica_is_active: new Map(peers.map((p) => [p.hostName, 1])),
    }
  })
}

function merges(ctx: FixtureCtx): Row[] {
  const r = rng(hashString(`merges:${ctx.inst.index}`))
  return mergeTreeTables.slice(0, 3).map((t, i) => {
    const parts = partsFor(t, ctx)
    const total = 2e6 + Math.floor(r() * 5e7)
    const progress = Math.round(r() * 1e4) / 1e4
    return {
      database: t.database,
      table: t.name,
      elapsed: Math.round((1 + r() * 60) * 1e6) / 1e6,
      progress,
      num_parts: 3 + i,
      source_part_names: parts.slice(0, 3).map((p) => p.name),
      result_part_name: `${parts[0]?.partition}_1_${200 + i}_${4 + i}`,
      partition_id: parts[0]?.partition,
      partition: parts[0]?.partition,
      is_mutation: 0,
      total_size_bytes_compressed: total * 12,
      total_size_bytes_uncompressed: total * 64,
      total_size_marks: Math.ceil(total / 8192),
      bytes_read_uncompressed: Math.floor(total * 64 * progress),
      rows_read: Math.floor(total * progress),
      bytes_written_uncompressed: Math.floor(total * 60 * progress),
      rows_written: Math.floor(total * progress),
      columns_written: 0,
      memory_usage: Math.floor(5e7 + r() * 4e8),
      thread_id: 3000 + i,
      merge_type: 'Regular',
      merge_algorithm: i % 2 ? 'Vertical' : 'Horizontal',
    }
  })
}

function mutations(ctx: FixtureCtx): Row[] {
  return [
    {
      database: 'analytics',
      table: 'sessions',
      mutation_id: '0000000012',
      command: 'DELETE WHERE ended_at < (now() - toIntervalDay(400))',
      create_time: Math.floor(ctx.now) - 3600,
      block_numbers: new Map(),
      parts_to_do_names: ['202412_1_120_5'],
      parts_to_do: 1,
      is_done: 0,
      latest_failed_part: '',
      latest_fail_time: 0,
      latest_fail_reason: '',
      is_killed: 0,
      parts_in_progress_names: ['202412_1_120_5'],
    },
    {
      database: 'default',
      table: 'orders',
      mutation_id: 'mutation_41.txt',
      command: "UPDATE status = 'archived' WHERE created_at < '2024-01-01'",
      create_time: Math.floor(ctx.now) - 86400,
      block_numbers: new Map(),
      parts_to_do_names: [],
      parts_to_do: 0,
      is_done: 1,
      latest_failed_part: '',
      latest_fail_time: 0,
      latest_fail_reason: '',
      is_killed: 0,
      parts_in_progress_names: [],
    },
  ]
}

function partLog(ctx: FixtureCtx): Row[] {
  const [hours, n] = LOG_SPAN.part_log as [number, number]
  const r = rng(hashString(`part_log:${ctx.inst.index}`))
  const types = ['NewPart', 'NewPart', 'MergeParts', 'NewPart', 'RemovePart', 'MutatePart', 'DownloadPart']
  return Array.from({ length: n }, (_, i) => {
    const t = mergeTreeTables[i % mergeTreeTables.length] as UserTable
    const ts = spread(ctx, i, n, hours, r)
    const rows = Math.floor(1e4 + r() * 5e6)
    return {
      query_id: uuid(`pl:${i}`),
      event_type: types[i % types.length],
      merge_reason: i % 7 === 2 ? 'RegularMerge' : 'NotAMerge',
      merge_algorithm: i % 7 === 2 ? 'Horizontal' : 'Undecided',
      event_date: Math.floor(ts / DAY),
      event_time: ts,
      event_time_microseconds: ts + 0.5,
      duration_ms: Math.floor(10 + r() * 4000),
      database: t.database,
      table: t.name,
      part_name: `${Math.floor(ts / DAY)}_${i}_${i}_0`,
      partition_id: String(20240000 + (i % 30)),
      part_type: 'Wide',
      disk_name: 'default',
      path_on_disk: '',
      rows,
      size_in_bytes: rows * 40,
      merged_from: i % 7 === 2 ? ['a_1_1_0', 'a_2_2_0'] : [],
      bytes_uncompressed: rows * 200,
      read_rows: i % 7 === 2 ? rows : 0,
      read_bytes: i % 7 === 2 ? rows * 200 : 0,
      peak_memory_usage: Math.floor(r() * 4e8),
      error: 0,
      exception: '',
    }
  })
}

function metricTable(names: string[], valueFn: (name: string, r: () => number) => number, ctx: FixtureCtx, key: string, nameCol: string): Row[] {
  const r = rng(hashString(`${key}:${ctx.inst.index}`))
  return names.map((name) => ({ [nameCol]: name, value: valueFn(name, r), description: `${name} (fakehouse demo value)`, name }))
}

function asyncMetricLog(ctx: FixtureCtx): Row[] {
  const [hours, pts] = LOG_SPAN.asynchronous_metric_log as [number, number]
  const r = rng(hashString(`aml:${ctx.inst.index}`))
  // One scrape writes every metric, so the timestamps are shared across metrics.
  const times = Array.from({ length: pts }, (_, i) => spread(ctx, i, pts, hours, r))
  const out: Row[] = []
  for (const [metric, fn] of ASYNC_METRICS.slice(0, 20)) {
    for (let i = 0; i < pts; i++) {
      const ts = times[i] as number
      out.push({ event_date: Math.floor(ts / DAY), event_time: ts, metric, value: fn(r, ctx) })
    }
  }
  return out
}

function metricLog(ctx: FixtureCtx): Row[] {
  const [hours, n] = LOG_SPAN.metric_log as [number, number]
  const r = rng(hashString(`ml:${ctx.inst.index}`))
  return Array.from({ length: n }, (_, i) => {
    const ts = spread(ctx, i, n, hours, r)
    return {
      event_date: Math.floor(ts / DAY),
      event_time: ts,
      event_time_microseconds: ts + 0.25,
      milliseconds: 0,
      CurrentMetric_Query: Math.floor(r() * 12),
      CurrentMetric_Merge: Math.floor(r() * 4),
      CurrentMetric_MemoryTracking: Math.floor(6e9 + r() * 3e9),
      CurrentMetric_TCPConnection: Math.floor(5 + r() * 20),
      CurrentMetric_HTTPConnection: Math.floor(2 + r() * 10),
      ProfileEvent_Query: Math.floor(r() * 40),
      ProfileEvent_SelectQuery: Math.floor(r() * 35),
      ProfileEvent_InsertQuery: Math.floor(r() * 8),
      ProfileEvent_FailedQuery: r() < 0.1 ? 1 : 0,
      ProfileEvent_InsertedRows: Math.floor(r() * 5e6),
      ProfileEvent_InsertedBytes: Math.floor(r() * 4e8),
      ProfileEvent_SelectedRows: Math.floor(r() * 5e8),
      ProfileEvent_SelectedBytes: Math.floor(r() * 3e10),
      ProfileEvent_MergedRows: Math.floor(r() * 2e7),
      ProfileEvent_OSCPUVirtualTimeMicroseconds: Math.floor(r() * 6e7),
      ProfileEvent_UserTimeMicroseconds: Math.floor(r() * 5e7),
      ProfileEvent_SystemTimeMicroseconds: Math.floor(r() * 6e6),
      ProfileEvent_NetworkReceiveBytes: Math.floor(r() * 2e8),
      ProfileEvent_NetworkSendBytes: Math.floor(r() * 3e8),
    }
  })
}

function textLog(ctx: FixtureCtx): Row[] {
  const [hours, n] = LOG_SPAN.text_log as [number, number]
  const r = rng(hashString(`tl:${ctx.inst.index}`))
  const msgs: [string, string, string][] = [
    ['Information', 'MergeTreeBackgroundExecutor', 'Merged 4 parts: from 202412_1_120_5 to 202412_124_124_0'],
    ['Warning', 'analytics.events (ReplicatedMergeTreeQueue)', 'Not executing log entry queue-0000120331 because source parts are being merged'],
    ['Error', 'TCPHandler', 'Code: 241. DB::Exception: Memory limit (for query) exceeded: would use 9.31 GiB. (MEMORY_LIMIT_EXCEEDED)'],
    ['Information', 'executeQuery', 'Read 1024000 rows, 61.04 MiB in 0.412 sec., 2485436 rows/sec., 148.15 MiB/sec.'],
    ['Debug', 'DiskLocal', 'Reserved 1.21 GiB on local disk default'],
  ]
  return Array.from({ length: n }, (_, i) => {
    const [level, source, message] = msgs[i % msgs.length] as [string, string, string]
    const ts = spread(ctx, i, n, hours, r)
    return {
      event_date: Math.floor(ts / DAY),
      event_time: ts,
      event_time_microseconds: ts + 0.1,
      level,
      logger_name: source,
      message,
      query_id: i % 3 ? '' : uuid(`tq:${i}`),
      thread_name: 'TCPHandler',
      source_file: 'src/Interpreters/executeQuery.cpp; void DB::logQuery()',
      source_line: 120,
    }
  })
}

function disks(ctx: FixtureCtx): Row[] {
  return [
    {
      name: 'default',
      path: '/var/lib/clickhouse/',
      free_space: 2_901_000_000_000 - ctx.inst.index * 1e10,
      total_space: 4_398_046_511_104,
      unreserved_space: 2_890_000_000_000,
      keep_free_space: 0,
      type: 'Local',
      object_storage_type: 'None',
      metadata_type: 'None',
      is_encrypted: 0,
      is_read_only: 0,
      is_write_once: 0,
      is_remote: 0,
      is_broken: 0,
      cache_path: '',
    },
    {
      name: 's3_cold',
      path: '/var/lib/clickhouse/disks/s3_cold/',
      free_space: 18_446_744_073_709_551_615n,
      total_space: 18_446_744_073_709_551_615n,
      unreserved_space: 18_446_744_073_709_551_615n,
      keep_free_space: 0,
      type: 'ObjectStorage',
      object_storage_type: 'S3',
      metadata_type: 'Local',
      is_encrypted: 0,
      is_read_only: 0,
      is_write_once: 0,
      is_remote: 1,
      is_broken: 0,
      cache_path: '',
    },
  ]
}

function errors(ctx: FixtureCtx): Row[] {
  return ERROR_SAMPLES.map((e, i) => ({
    name: e.name,
    code: e.code,
    value: 3 + i * 7,
    last_error_time: Math.floor(ctx.now) - (i + 1) * 1800,
    last_error_message: e.message,
    last_error_trace: [140737488355328 + i],
    remote: 0,
    last_error_query_id: uuid(`err:${i}`),
    last_error_format_string: '',
  }))
}

function users(): Row[] {
  return USERS.map((name, i) => ({
    name,
    id: uuid(`user:${name}`),
    storage: i === 0 ? 'users_xml' : 'local_directory',
    auth_type: i === 0 ? 'no_password' : 'sha256_password',
    host_ip: ['::/0'],
    host_names: [],
    host_names_regexp: [],
    host_names_like: [],
    default_roles_all: 1,
    default_roles_list: [],
    default_roles_except: [],
    grantees_any: 1,
    grantees_list: [],
    grantees_except: [],
    default_database: '',
  }))
}

const GENERATORS: Record<string, (ctx: FixtureCtx) => Row[]> = {
  one: () => [{ dummy: 0 }],
  databases: (ctx) =>
    [...DATABASES, { name: 'system', engine: 'Atomic' }, { name: 'INFORMATION_SCHEMA', engine: 'Memory' }, { name: 'information_schema', engine: 'Memory' }]
      .map((d) => ({
        name: d.name,
        engine: d.engine,
        data_path: `/var/lib/clickhouse/store/`,
        metadata_path: `/var/lib/clickhouse/store/${uuid(d.name).slice(0, 3)}/${uuid(d.name)}/`,
        uuid: uuid(d.name),
        engine_full: d.engine === 'Replicated' ? `Replicated('/clickhouse/databases/${d.name}', '{shard}', '{replica}')` : d.engine,
        comment: '',
        is_external: 0,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((x) => ({ ...x, hostName: ctx.inst.hostName })),
  tables,
  columns,
  parts: (ctx) => USER_TABLES.flatMap((t) => partsFor(t, ctx)),
  parts_columns: (ctx) =>
    USER_TABLES.flatMap((t) =>
      partsFor(t, ctx).flatMap((p) =>
        t.columns.map(([column, type], i) => ({
          ...p,
          column,
          type,
          column_position: i + 1,
          column_bytes_on_disk: Math.floor((p.bytes_on_disk as number) / t.columns.length),
          column_data_compressed_bytes: Math.floor((p.data_compressed_bytes as number) / t.columns.length),
          column_data_uncompressed_bytes: Math.floor((p.data_uncompressed_bytes as number) / t.columns.length),
        }))
      )
    ),
  detached_parts: () => [
    {
      database: 'analytics',
      table: 'events',
      partition_id: '202411',
      name: 'broken_202411_7_7_0',
      disk: 'default',
      reason: 'broken',
      min_block_number: 7,
      max_block_number: 7,
      level: 0,
      path: '/var/lib/clickhouse/store/abc/detached/broken_202411_7_7_0/',
      bytes_on_disk: 18_221_004,
      modification_time: 1_733_000_000,
    },
  ],
  query_log: queryLog,
  processes,
  merges,
  mutations,
  part_log: partLog,
  metric_log: metricLog,
  text_log: textLog,
  asynchronous_metric_log: asyncMetricLog,
  metrics: (ctx) =>
    metricTable(
      METRICS,
      (name, r) =>
        name === 'MemoryTracking'
          ? Math.floor(6e9 + r() * 3e9)
          : name === 'Revision'
            ? 54486
            : name.startsWith('Parts')
              ? Math.floor(r() * 400)
              : Math.floor(r() * 12),
      ctx,
      'metrics',
      'metric'
    ),
  asynchronous_metrics: (ctx) => {
    const r = rng(hashString(`am:${ctx.inst.index}`))
    return ASYNC_METRICS.map(([metric, fn]) => ({ metric, value: fn(r, ctx), description: `${metric} (fakehouse demo value)`, name: metric }))
  },
  events: (ctx) =>
    EVENTS.map(([event, value]) => ({ event, value: value + ctx.inst.index * 1000, description: `${event} (fakehouse demo value)`, name: event })),
  settings: (ctx) => settingsRows(ctx.profile.settings, 'Session'),
  merge_tree_settings: (ctx) => settingsRows(ctx.profile.mergeTreeSettings, 'MergeTree'),
  clusters,
  replicas,
  zookeeper,
  zookeeper_info: zookeeperInfo,
  zookeeper_connection: zookeeperConnection,
  keeper_cluster: keeperCluster,
  disks,
  errors,
  users,
  storage_policies: () => [
    {
      policy_name: 'default',
      volume_name: 'default',
      volume_priority: 1,
      disks: ['default'],
      volume_type: 'JBOD',
      max_data_part_size: 0,
      move_factor: 0,
      prefer_not_to_merge: 0,
      perform_ttl_move_on_insert: 1,
      load_balancing: 'ROUND_ROBIN',
    },
    {
      policy_name: 'tiered',
      volume_name: 'hot',
      volume_priority: 1,
      disks: ['default'],
      volume_type: 'JBOD',
      max_data_part_size: 0,
      move_factor: 0.1,
      prefer_not_to_merge: 0,
      perform_ttl_move_on_insert: 1,
      load_balancing: 'ROUND_ROBIN',
    },
    {
      policy_name: 'tiered',
      volume_name: 'cold',
      volume_priority: 2,
      disks: ['s3_cold'],
      volume_type: 'JBOD',
      max_data_part_size: 0,
      move_factor: 0,
      prefer_not_to_merge: 1,
      perform_ttl_move_on_insert: 0,
      load_balancing: 'ROUND_ROBIN',
    },
  ],
  roles: () => [
    { name: 'readonly_role', id: uuid('role:ro'), storage: 'local_directory' },
    { name: 'etl_role', id: uuid('role:etl'), storage: 'local_directory' },
  ],
  grants: () => [
    { user_name: 'analyst', role_name: null, access_type: 'SELECT', database: 'analytics', table: null, column: null, is_partial_revoke: 0, grant_option: 0 },
    { user_name: 'etl', role_name: null, access_type: 'INSERT', database: 'analytics', table: null, column: null, is_partial_revoke: 0, grant_option: 0 },
    { user_name: null, role_name: 'readonly_role', access_type: 'SELECT', database: null, table: null, column: null, is_partial_revoke: 0, grant_option: 0 },
  ],
  role_grants: () => [
    {
      user_name: 'dashboard_ro',
      role_name: null,
      granted_role_name: 'readonly_role',
      granted_role_id: uuid('role:ro'),
      granted_role_is_default: 1,
      with_admin_option: 0,
    },
  ],
  dictionaries: (ctx) => [
    {
      database: 'analytics',
      name: 'countries',
      uuid: uuid('dict:countries'),
      status: 'LOADED',
      origin: 'analytics.countries',
      type: 'Hashed',
      key: 'UInt64',
      key_names: ['id'],
      key_types: ['UInt64'],
      attribute_names: ['name'],
      attribute_types: ['String'],
      bytes_allocated: 1_212_441,
      hierarchical_index_bytes_allocated: 0,
      query_count: 120_331,
      hit_rate: 1,
      found_rate: 0.99,
      element_count: 249,
      load_factor: 0.48,
      source: 'ClickHouse: analytics.countries_src',
      lifetime_min: 300,
      lifetime_max: 600,
      loading_start_time: Math.floor(ctx.now) - 300,
      last_successful_update_time: Math.floor(ctx.now) - 300,
      loading_duration: 0.042,
      last_exception: '',
      comment: '',
    },
  ],
}

/**
 * Generated tables, cached per instance, version and minute: rows are
 * relative to `now`, so a new minute regenerates them. Columns are built on
 * first use, so a query that reads 3 of metric_log's 1400+ columns pays for 3.
 */
interface LazyTable {
  cols: [string, string][]
  types: CHType[]
  objs: Row[]
  columns: (unknown[] | undefined)[]
  views: Map<string, { cols: [string, string][]; rows: unknown[][] }>
}

const cache = new Map<string, LazyTable>()
const CACHE_LIMIT = 400

const versionKey = (v: string) => {
  const p = parseVersion(v)
  return p.major * 100 + p.minor
}

/**
 * Tables a recorded server answers with an error rather than rows, because
 * the log or feature behind them is off in that server's configuration.
 * `from` limits the error to the versions the SQL oracle recorded it on, so a
 * version that runs the feature keeps serving rows.
 */
const TABLE_ERRORS: Record<string, { code: number; message: string; from?: string }> = {
  symbols: { from: '24', code: 446, message: "Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0" },
  jemalloc_arena_bins: { from: '26', code: 164, message: 'The jemalloc profiler is not enabled on this server' },
  jemalloc_bins: { from: '26', code: 164, message: 'The jemalloc profiler is not enabled on this server' },
  jemalloc_profile_text: { from: '26', code: 164, message: 'The jemalloc profiler is not enabled on this server' },
  jemalloc_sampled_allocations: { from: '26', code: 164, message: 'The jemalloc profiler is not enabled on this server' },
  jemalloc_stats: { from: '26', code: 164, message: 'The jemalloc profiler is not enabled on this server' },
}

/** The error a recorded server reports for system.<table>, or null when it serves rows. */
export function systemTableError(name: string, profile: SchemaProfile): CHError | null {
  const e = TABLE_ERRORS[name]
  if (!e || (e.from && versionKey(profile.version) < versionKey(e.from))) return null
  return new CHError(e.code, e.message)
}

/**
 * Columns SELECT * leaves out: system.zookeeper's Keeper stat columns are
 * MATERIALIZED. zookeeperName became a visible column in 26.1, as the
 * recorded oracle shows.
 */
export function hiddenSystemColumns(name: string, profile: SchemaProfile): string[] {
  if (name !== 'zookeeper') return []
  const visible = new Set(['name', 'value', 'path'])
  if (parseVersion(profile.version).major >= 26) visible.add('zookeeperName')
  return (profile.columns['system.zookeeper'] ?? []).map(([c]) => c).filter((c) => !visible.has(c))
}

/** Before 24.1 system.zookeeper reports BAD_ARGUMENTS unless the query filters on path. */
export const zookeeperRequiresPath = (profile: SchemaProfile) => versionKey(profile.version) < versionKey('24.1')

/**
 * Rows for system.<table> projected onto the version schema. `demand` holds
 * the lowercased column names a statement mentions; only those columns are
 * built and returned. Omit it (or pass null) for every column.
 */
export function systemTable(name: string, ctx: FixtureCtx, demand?: ReadonlySet<string> | null): { cols: [string, string][]; rows: unknown[][] } {
  const key = `${name}|${ctx.inst.index}|${ctx.inst.hostName}|${ctx.profile.version}|${ctx.cluster.instances.length}|${Math.floor(ctx.now / 60)}`
  let t = cache.get(key)
  if (!t) {
    t = lazySystemTable(name, ctx)
    if (cache.size >= CACHE_LIMIT) cache.clear()
    cache.set(key, t)
  }
  const picked: number[] = []
  for (let j = 0; j < t.cols.length; j++) {
    if (!demand || demand.has((t.cols[j] as [string, string])[0].toLowerCase())) picked.push(j)
  }
  const viewKey = picked.length === t.cols.length ? '*' : picked.join(',')
  const hit = t.views.get(viewKey)
  if (hit) return hit
  const data = picked.map((j) => columnData(t, j, name, ctx))
  const rows = t.objs.map((_, i) => data.map((d) => d[i]))
  const view = { cols: picked.map((j) => t.cols[j] as [string, string]), rows }
  t.views.set(viewKey, view)
  return view
}

function lazySystemTable(name: string, ctx: FixtureCtx): LazyTable {
  const cols = ctx.profile.columns[`system.${name}`]
  if (!cols) throw new CHError(60, '')
  const types = cols.map(([, t]) => parseType(t))
  const gen = GENERATORS[name]
  let objs: Row[]
  if (gen) objs = gen(ctx)
  else if (name === 'numbers' || name === 'zeros') objs = []
  else {
    const [, n] = logSpan(name)
    objs = Array.from({ length: n }, () => ({}))
  }
  return { cols, types, objs, columns: [], views: new Map() }
}

/** One column of a lazy table; generic values use a per-column seed so build order never changes them. */
function columnData(t: LazyTable, j: number, name: string, ctx: FixtureCtx): unknown[] {
  const done = t.columns[j]
  if (done) return done
  const [c] = t.cols[j] as [string, string]
  const type = t.types[j] as CHType
  const r = rng(hashString(`generic:${name}:${ctx.inst.index}:${c}`))
  const gen = genericColumn(c, type, ctx, name)
  const out = t.objs.map((o, i) => (c in o ? normalize(o[c], type) : gen(i, r)))
  t.columns[j] = out
  return out
}

/** Fit a generator value to the column type (e.g. ms → DateTime64 seconds). */
function normalize(v: unknown, t: CHType): unknown {
  if (v === null || v === undefined) return t.base === 'Nullable' || (t.base === 'LowCardinality' && inner(t).base === 'Nullable') ? null : v
  const b = bare(t)
  if (isDate(b) && typeof v === 'number' && v > 100_000) return Math.floor(v / DAY)
  if ((isDateTime(b) || isDateTime64(b)) && typeof v === 'number' && v < 100_000) return v * DAY
  if (b.base === 'Bool') return Boolean(v)
  if (b.base === 'Array' && !Array.isArray(v)) return [normalize(v, inner(b))]
  if (b.base === 'String' && typeof v !== 'string') return String(v)
  if (isInt(b) && typeof v === 'boolean') return v ? 1 : 0
  return v
}

/** Rows of a user table (SELECT from analytics.events, ...). */
export function userTable(db: string, name: string, ctx: FixtureCtx): { cols: [string, string][]; rows: unknown[][] } | null {
  const t = USER_TABLES.find((x) => x.database === db && x.name === name)
  if (!t) return null
  const types = t.columns.map(([, ty]) => parseType(ty))
  const r = rng(hashString(`user:${db}.${name}:${ctx.inst.index}`))
  const n = t.engine === 'MaterializedView' || t.engine === 'Distributed' ? 20 : 50
  const rows = Array.from({ length: n }, (_, i) => t.columns.map(([c], j) => sampleUserValue(c, types[j] as CHType, i, r, ctx)))
  return { cols: t.columns, rows }
}

function sampleUserValue(col: string, t: CHType, i: number, r: () => number, ctx: FixtureCtx): unknown {
  const b = bare(t)
  const pick = <T>(xs: T[]) => xs[i % xs.length] as T
  if (col === 'event_type') return pick(['page_view', 'click', 'signup', 'purchase', 'logout'])
  if (col === 'country') return pick(['US', 'DE', 'VN', 'JP', 'BR', 'IN'])
  if (col === 'level') return pick(['INFO', 'INFO', 'WARN', 'ERROR', 'DEBUG'])
  if (col === 'service') return pick(['api', 'worker', 'billing', 'auth'])
  if (col === 'method') return pick(['GET', 'GET', 'POST', 'PUT'])
  if (col === 'status' && isInt(b)) return pick([200, 200, 200, 201, 404, 500])
  if (col === 'status') return pick(['paid', 'pending', 'shipped', 'refunded'])
  if (col === 'url' || col === 'path') return pick(['/', '/pricing', '/docs', '/blog/clickhouse-tips', '/signup'])
  if (col === 'host') return pick(['web-1', 'web-2', 'db-1'])
  if (col === 'email') return `user${i}@example.com`
  if (col === 'name') return pick(['Ada', 'Linus', 'Grace', 'Ken', 'Barbara'])
  if (col === 'message') return pick(['request served', 'cache miss', 'retrying upstream', 'payment accepted'])
  return generic(col, t, i, r, ctx, 'user')
}
