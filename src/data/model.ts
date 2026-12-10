/**
 * The fake deployment every instance serves: databases, user tables and their
 * parts. Shared by system.databases / tables / columns / parts and by queries
 * against the user tables themselves.
 */

export interface UserTable {
  database: string
  name: string
  engine: string
  columns: [string, string][]
  partitionKey: string
  sortingKey: string
  totalRows: number
  totalBytes: number
  ttl?: string
  /** Daily partitions (YYYYMMDD) instead of monthly (YYYYMM). */
  daily?: boolean
  comment?: string
}

export const DATABASES: { name: string; engine: string }[] = [
  { name: 'analytics', engine: 'Atomic' },
  { name: 'default', engine: 'Atomic' },
  { name: 'logs', engine: 'Atomic' },
  { name: 'metrics', engine: 'Replicated' },
]

const EVENT_COLS: [string, string][] = [
  ['event_date', 'Date'],
  ['event_time', 'DateTime'],
  ['user_id', 'UInt64'],
  ['session_id', 'String'],
  ['event_type', 'LowCardinality(String)'],
  ['country', 'LowCardinality(String)'],
  ['properties', 'Map(String, String)'],
]

export const USER_TABLES: UserTable[] = [
  {
    database: 'analytics',
    name: 'events',
    engine: 'ReplicatedMergeTree',
    columns: EVENT_COLS,
    partitionKey: 'toYYYYMM(event_date)',
    sortingKey: 'event_type, event_time',
    totalRows: 1_284_550_012,
    totalBytes: 96_513_221_107,
  },
  {
    database: 'analytics',
    name: 'page_views',
    engine: 'ReplicatedMergeTree',
    columns: [
      ['event_time', 'DateTime'],
      ['url', 'String'],
      ['referrer', 'String'],
      ['user_id', 'UInt64'],
      ['duration_ms', 'UInt32'],
    ],
    partitionKey: 'toYYYYMMDD(event_time)',
    sortingKey: 'url, event_time',
    totalRows: 412_998_120,
    totalBytes: 31_204_877_514,
    daily: true,
    ttl: 'event_time + toIntervalDay(90)',
  },
  {
    database: 'analytics',
    name: 'sessions',
    engine: 'ReplicatedReplacingMergeTree',
    columns: [
      ['session_id', 'String'],
      ['user_id', 'UInt64'],
      ['started_at', 'DateTime'],
      ['ended_at', 'DateTime'],
      ['pages', 'UInt16'],
    ],
    partitionKey: 'toYYYYMM(started_at)',
    sortingKey: 'session_id',
    totalRows: 58_120_431,
    totalBytes: 4_812_559_201,
  },
  {
    database: 'analytics',
    name: 'daily_stats',
    engine: 'ReplicatedSummingMergeTree',
    columns: [
      ['day', 'Date'],
      ['event_type', 'LowCardinality(String)'],
      ['events', 'UInt64'],
      ['users', 'UInt64'],
    ],
    partitionKey: 'toYYYYMM(day)',
    sortingKey: 'day, event_type',
    totalRows: 18_220,
    totalBytes: 512_331,
  },
  {
    database: 'analytics',
    name: 'events_daily_mv',
    engine: 'MaterializedView',
    columns: [
      ['day', 'Date'],
      ['event_type', 'LowCardinality(String)'],
      ['events', 'UInt64'],
      ['users', 'UInt64'],
    ],
    partitionKey: '',
    sortingKey: '',
    totalRows: 0,
    totalBytes: 0,
  },
  {
    database: 'logs',
    name: 'app_logs',
    engine: 'MergeTree',
    columns: [
      ['timestamp', 'DateTime64(3)'],
      ['level', 'LowCardinality(String)'],
      ['service', 'LowCardinality(String)'],
      ['message', 'String'],
      ['trace_id', 'String'],
    ],
    partitionKey: 'toDate(timestamp)',
    sortingKey: 'service, timestamp',
    totalRows: 2_412_119_877,
    totalBytes: 188_004_551_920,
    daily: true,
    ttl: 'toDateTime(timestamp) + toIntervalDay(30)',
  },
  {
    database: 'logs',
    name: 'access_logs',
    engine: 'MergeTree',
    columns: [
      ['timestamp', 'DateTime'],
      ['method', 'LowCardinality(String)'],
      ['path', 'String'],
      ['status', 'UInt16'],
      ['latency_ms', 'Float32'],
    ],
    partitionKey: 'toYYYYMMDD(timestamp)',
    sortingKey: 'timestamp',
    totalRows: 821_330_051,
    totalBytes: 40_112_879_003,
    daily: true,
    ttl: 'timestamp + toIntervalDay(14)',
  },
  {
    database: 'metrics',
    name: 'cpu',
    engine: 'ReplicatedMergeTree',
    columns: [
      ['ts', 'DateTime'],
      ['host', 'LowCardinality(String)'],
      ['usage', 'Float64'],
    ],
    partitionKey: 'toYYYYMM(ts)',
    sortingKey: 'host, ts',
    totalRows: 98_221_004,
    totalBytes: 1_102_448_771,
  },
  {
    database: 'default',
    name: 'orders',
    engine: 'MergeTree',
    columns: [
      ['order_id', 'UInt64'],
      ['customer_id', 'UInt64'],
      ['amount', 'Decimal(18, 2)'],
      ['status', 'LowCardinality(String)'],
      ['created_at', 'DateTime'],
    ],
    partitionKey: 'toYYYYMM(created_at)',
    sortingKey: 'order_id',
    totalRows: 3_120_455,
    totalBytes: 98_122_014,
  },
  {
    database: 'default',
    name: 'customers',
    engine: 'ReplacingMergeTree',
    columns: [
      ['customer_id', 'UInt64'],
      ['name', 'String'],
      ['email', 'String'],
      ['created_at', 'DateTime'],
    ],
    partitionKey: '',
    sortingKey: 'customer_id',
    totalRows: 120_441,
    totalBytes: 8_201_334,
  },
  {
    database: 'default',
    name: 'orders_dist',
    engine: 'Distributed',
    columns: [
      ['order_id', 'UInt64'],
      ['customer_id', 'UInt64'],
      ['amount', 'Decimal(18, 2)'],
      ['status', 'LowCardinality(String)'],
      ['created_at', 'DateTime'],
    ],
    partitionKey: '',
    sortingKey: '',
    totalRows: 0,
    totalBytes: 0,
  },
]

export const isMergeTree = (t: UserTable) => /MergeTree$/.test(t.engine)

export const USERS = ['default', 'analyst', 'etl', 'dashboard_ro']

export const SAMPLE_QUERIES: { query: string; kind: string; tables: string[]; databases: string[] }[] = [
  {
    query: 'SELECT event_type, count() FROM analytics.events WHERE event_date = today() GROUP BY event_type ORDER BY count() DESC',
    kind: 'Select',
    tables: ['analytics.events'],
    databases: ['analytics'],
  },
  {
    query:
      'SELECT url, uniq(user_id) AS visitors FROM analytics.page_views WHERE event_time > now() - INTERVAL 1 HOUR GROUP BY url ORDER BY visitors DESC LIMIT 20',
    kind: 'Select',
    tables: ['analytics.page_views'],
    databases: ['analytics'],
  },
  { query: 'INSERT INTO analytics.events FORMAT JSONEachRow', kind: 'Insert', tables: ['analytics.events'], databases: ['analytics'] },
  { query: 'INSERT INTO logs.app_logs FORMAT Native', kind: 'Insert', tables: ['logs.app_logs'], databases: ['logs'] },
  {
    query: "SELECT level, count() FROM logs.app_logs WHERE timestamp > now() - INTERVAL 15 MINUTE AND level = 'ERROR' GROUP BY level",
    kind: 'Select',
    tables: ['logs.app_logs'],
    databases: ['logs'],
  },
  {
    query: 'SELECT customer_id, sum(amount) FROM default.orders GROUP BY customer_id ORDER BY 2 DESC LIMIT 100',
    kind: 'Select',
    tables: ['default.orders'],
    databases: ['default'],
  },
  {
    query: 'SELECT host, avg(usage) FROM metrics.cpu WHERE ts > now() - INTERVAL 5 MINUTE GROUP BY host',
    kind: 'Select',
    tables: ['metrics.cpu'],
    databases: ['metrics'],
  },
  {
    query: 'SELECT status, quantile(0.99)(latency_ms) FROM logs.access_logs WHERE timestamp > now() - INTERVAL 1 HOUR GROUP BY status',
    kind: 'Select',
    tables: ['logs.access_logs'],
    databases: ['logs'],
  },
  {
    query: 'ALTER TABLE analytics.sessions DELETE WHERE ended_at < now() - INTERVAL 400 DAY',
    kind: 'Alter',
    tables: ['analytics.sessions'],
    databases: ['analytics'],
  },
  {
    query: 'SELECT * FROM analytics.daily_stats WHERE day >= today() - 30 ORDER BY day',
    kind: 'Select',
    tables: ['analytics.daily_stats'],
    databases: ['analytics'],
  },
]

export const ERROR_SAMPLES: { code: number; name: string; message: string }[] = [
  {
    code: 241,
    name: 'MEMORY_LIMIT_EXCEEDED',
    message: 'Memory limit (for query) exceeded: would use 9.31 GiB (attempt to allocate chunk of 4194304 bytes), maximum: 9.31 GiB',
  },
  { code: 159, name: 'TIMEOUT_EXCEEDED', message: 'Timeout exceeded: elapsed 300.00 seconds, maximum: 300' },
  { code: 60, name: 'UNKNOWN_TABLE', message: "Table analytics.event doesn't exist" },
  { code: 62, name: 'SYNTAX_ERROR', message: "Syntax error: failed at position 8 ('FORM')" },
]
