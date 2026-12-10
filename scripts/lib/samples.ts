/**
 * Fixed probes recorded from every real server version and replayed against
 * the mock: one typed row set in every text format, and the common errors.
 * Values are constants so real and mock output must match byte for byte
 * (apart from timing statistics and query ids).
 */

export const TYPED_SELECT = [
  'SELECT',
  '  number AS n,',
  '  toUInt8(number + 1) AS u8,',
  '  toUInt64(18446744073709551615 - number) AS u64,',
  '  toInt64(-42) AS i64,',
  '  toFloat64(number + 0.5) AS f64,',
  '  toFloat32(0.25) AS f32,',
  '  nan AS fnan,',
  '  -inf AS finf,',
  "  concat('he said \"hi\"', char(9), 'tab', char(10), 'nl', char(92)) AS s,",
  "  toDateTime('2024-01-02 03:04:05', 'UTC') AS dt,",
  "  toDate('2024-01-02') AS d,",
  "  toDateTime64('2024-01-02 03:04:05.123', 3, 'UTC') AS dt64,",
  '  number = 0 AS b,',
  '  toDecimal64(12.345, 2) AS dec,',
  '  [1, 2, 3] AS arr,',
  "  ['a', 'b'] AS sarr,",
  "  tuple('x', 1) AS tup,",
  "  map('k', 1) AS m,",
  "  if(number = 0, NULL, 'v') AS ns,",
  "  toLowCardinality('lc') AS lc,",
  "  toUUID('00000000-0000-0000-0000-000000000001') AS uuid",
  'FROM system.numbers LIMIT 2',
].join('\n')

export const EMPTY_SELECT = 'SELECT 1 AS x, \'a\' AS y WHERE 0'

/** Text output formats the mock implements, compared byte for byte. */
export const TEXT_FORMATS = [
  'JSON',
  'JSONCompact',
  'JSONEachRow',
  'JSONCompactEachRow',
  'JSONCompactEachRowWithNames',
  'JSONCompactEachRowWithNamesAndTypes',
  'JSONStrings',
  'JSONCompactStrings',
  'JSONStringsEachRow',
  'JSONCompactStringsEachRow',
  'JSONColumns',
  'JSONLines',
  'NDJSON',
  'TabSeparated',
  'TSV',
  'TabSeparatedRaw',
  'TabSeparatedWithNames',
  'TabSeparatedWithNamesAndTypes',
  'TSVWithNames',
  'TSVWithNamesAndTypes',
  'CSV',
  'CSVWithNames',
  'CSVWithNamesAndTypes',
  'Values',
  'Vertical',
  'Pretty',
  'PrettyCompact',
  'PrettyCompactMonoBlock',
  'PrettySpace',
  'PrettyNoEscapes',
  'PrettyCompactNoEscapes',
  'Markdown',
  'XML',
  'Null',
  'RowBinary',
  'RowBinaryWithNames',
  'RowBinaryWithNamesAndTypes',
] as const

export interface ErrorProbe {
  id: string
  sql: string
  search?: Record<string, string>
}

export const ERROR_PROBES: ErrorProbe[] = [
  { id: 'unknown-table', sql: 'SELECT * FROM system.does_not_exist' },
  { id: 'unknown-database', sql: 'SELECT * FROM no_such_db.t' },
  { id: 'unknown-identifier', sql: 'SELECT no_such_column FROM system.one' },
  { id: 'unknown-function', sql: 'SELECT no_such_function(1)' },
  { id: 'syntax', sql: 'SELEC 1' },
  { id: 'unknown-format', sql: 'SELECT 1 FORMAT NoSuchFormat' },
  { id: 'missing-param', sql: 'SELECT {p:String} AS p' },
  { id: 'unknown-setting', sql: 'SELECT 1', search: { no_such_setting: '1' } },
]
