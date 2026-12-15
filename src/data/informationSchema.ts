/**
 * The INFORMATION_SCHEMA database: MySQL-style views over the fake deployment.
 *
 * Column lists follow what each recorded ClickHouse version exposes (the same
 * version profile the rest of the fixtures use). Rows are derived from the
 * model and the version profile, never from a query.
 */

import { meetsMinVersion, parseVersion } from '../versions'
import { DATABASES, USER_TABLES } from './model'
import type { SchemaProfile } from './schema'

type Cols = [string, string][]

export interface InformationSchemaTable {
  cols: Cols
  rows: unknown[][]
}

/** Upper-case alias columns every MySQL-compatible view repeats after the lower-case ones. */
function upper(lower: Cols, overrides: Record<string, string> = {}): Cols {
  return lower.map(([name, type]) => [name.toUpperCase(), overrides[name] ?? type])
}

function mirror(lower: Cols, overrides: Record<string, string> = {}): Cols {
  return [...lower, ...upper(lower, overrides)]
}

// Column lists recorded per version. Lower-case halves are listed once and the
// upper-case aliases are derived, except where a version's shape is not a
// simple mirror (23.3 predates the aliases).

const COLUMNS_23_3: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['TABLE_SCHEMA', 'String'],
  ['TABLE_NAME', 'String'],
  ['column_name', 'String'],
  ['ordinal_position', 'UInt64'],
  ['column_default', 'String'],
  ['is_nullable', 'String'],
  ['data_type', 'String'],
  ['character_maximum_length', 'Nullable(UInt64)'],
  ['character_octet_length', 'Nullable(UInt64)'],
  ['numeric_precision', 'Nullable(UInt64)'],
  ['numeric_precision_radix', 'Nullable(UInt64)'],
  ['numeric_scale', 'Nullable(UInt64)'],
  ['datetime_precision', 'Nullable(UInt64)'],
  ['character_set_catalog', 'Nullable(String)'],
  ['character_set_schema', 'Nullable(String)'],
  ['character_set_name', 'Nullable(String)'],
  ['collation_catalog', 'Nullable(String)'],
  ['collation_schema', 'Nullable(String)'],
  ['collation_name', 'Nullable(String)'],
  ['domain_catalog', 'Nullable(String)'],
  ['domain_schema', 'Nullable(String)'],
  ['domain_name', 'Nullable(String)'],
  ['column_comment', 'String'],
  ['column_type', 'String'],
]

const COLUMNS_LOWER_24_8: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['column_name', 'String'],
  ['ordinal_position', 'UInt64'],
  ['column_default', 'String'],
  ['is_nullable', 'String'],
  ['data_type', 'String'],
  ['character_maximum_length', 'Nullable(UInt64)'],
  ['character_octet_length', 'Nullable(UInt64)'],
  ['numeric_precision', 'Nullable(UInt64)'],
  ['numeric_precision_radix', 'Nullable(UInt64)'],
  ['numeric_scale', 'Nullable(UInt64)'],
  ['datetime_precision', 'Nullable(UInt64)'],
  ['character_set_catalog', 'Nullable(String)'],
  ['character_set_schema', 'Nullable(String)'],
  ['character_set_name', 'Nullable(String)'],
  ['collation_catalog', 'Nullable(String)'],
  ['collation_schema', 'Nullable(String)'],
  ['collation_name', 'Nullable(String)'],
  ['domain_catalog', 'Nullable(String)'],
  ['domain_schema', 'Nullable(String)'],
  ['domain_name', 'Nullable(String)'],
  ['extra', 'Nullable(String)'],
  ['column_comment', 'String'],
  ['column_type', 'String'],
]
const COLUMNS_24_8 = mirror(COLUMNS_LOWER_24_8)

const SCHEMATA_23_3: Cols = [
  ['catalog_name', 'String'],
  ['schema_name', 'String'],
  ['schema_owner', 'String'],
  ['default_character_set_catalog', 'Nullable(String)'],
  ['default_character_set_schema', 'Nullable(String)'],
  ['default_character_set_name', 'Nullable(String)'],
  ['sql_path', 'Nullable(String)'],
]

const SCHEMATA_LOWER_24_8: Cols = [
  ['catalog_name', 'String'],
  ['schema_name', 'String'],
  ['schema_owner', 'String'],
  ['default_character_set_catalog', 'Nullable(String)'],
  ['default_character_set_schema', 'Nullable(String)'],
  ['default_character_set_name', 'Nullable(String)'],
  ['sql_path', 'Nullable(String)'],
]
const SCHEMATA_24_8 = mirror(SCHEMATA_LOWER_24_8)

const SCHEMATA_EXTRA_26_10: Cols = [
  ['default_collation_name', 'String'],
  ['default_encryption', 'String'],
]
const SCHEMATA_26_10 = [...SCHEMATA_24_8, ...mirror(SCHEMATA_EXTRA_26_10)]

const TABLES_23_3: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['table_type', "Enum8('BASE TABLE' = 1, 'VIEW' = 2, 'FOREIGN TABLE' = 3, 'LOCAL TEMPORARY' = 4, 'SYSTEM VIEW' = 5)"],
]

const TABLES_LOWER_24_8: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['table_type', 'String'],
  ['table_rows', 'Nullable(UInt64)'],
  ['data_length', 'Nullable(UInt64)'],
  ['table_collation', 'Nullable(String)'],
  ['table_comment', 'Nullable(String)'],
]
const TABLES_24_8 = mirror(TABLES_LOWER_24_8)

// 25.8 adds index_length between data_length and table_collation, in the lower-case half only.
const TABLES_25_8: Cols = [...TABLES_LOWER_24_8.slice(0, 6), ['index_length', 'Nullable(UInt64)'], ...TABLES_LOWER_24_8.slice(6), ...upper(TABLES_LOWER_24_8)]

const TABLES_LOWER_26_10_A: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['table_type', 'String'],
  ['table_rows', 'Nullable(UInt64)'],
  ['data_length', 'Nullable(UInt64)'],
  ['index_length', 'Nullable(UInt64)'],
  ['table_collation', 'Nullable(String)'],
  ['table_comment', 'Nullable(String)'],
]

const TABLES_LOWER_26_10_B: Cols = [
  ['engine', 'Nullable(String)'],
  ['version', 'Nullable(UInt64)'],
  ['row_format', 'Nullable(String)'],
  ['avg_row_length', 'Nullable(UInt64)'],
  ['max_data_length', 'Nullable(UInt64)'],
  ['data_free', 'Nullable(UInt64)'],
  ['auto_increment', 'Nullable(UInt64)'],
  ['create_time', 'Nullable(DateTime)'],
  ['update_time', 'Nullable(DateTime)'],
  ['check_time', 'Nullable(DateTime)'],
  ['checksum', 'Nullable(Int64)'],
  ['create_options', 'Nullable(String)'],
]
const TABLES_26_10 = [...mirror(TABLES_LOWER_26_10_A), ...mirror(TABLES_LOWER_26_10_B)]

const VIEWS_23_3: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['view_definition', 'String'],
  ['check_option', 'String'],
  ['is_updatable', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_insertable_into', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_trigger_updatable', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_trigger_deletable', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_trigger_insertable_into', "Enum8('NO' = 0, 'YES' = 1)"],
]

const VIEWS_LOWER_24_8: Cols = [
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['view_definition', 'String'],
  ['check_option', 'String'],
  ['is_updatable', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_insertable_into', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_trigger_updatable', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_trigger_deletable', "Enum8('NO' = 0, 'YES' = 1)"],
  ['is_trigger_insertable_into', "Enum8('NO' = 0, 'YES' = 1)"],
]
const VIEWS_24_8 = mirror(VIEWS_LOWER_24_8)

const COLLATIONS_LOWER_25_8: Cols = [['collation_name', 'String']]
const COLLATIONS_25_8 = mirror(COLLATIONS_LOWER_25_8)

const COLLATIONS_LOWER_26_10: Cols = [
  ['character_set_name', 'Nullable(String)'],
  ['id', 'Nullable(UInt64)'],
  ['is_default', 'Nullable(String)'],
  ['is_compiled', 'Nullable(String)'],
  ['sortlen', 'Nullable(UInt64)'],
  ['pad_attribute', 'Nullable(String)'],
]
const COLLATIONS_26_10 = [...COLLATIONS_25_8, ...mirror(COLLATIONS_LOWER_26_10)]

const CHARACTER_SETS = mirror([['character_set_name', 'String']])
const ENGINES = mirror([
  ['engine', 'String'],
  ['support', 'String'],
])
const KEY_COLUMN_USAGE = mirror(
  [
    ['constraint_catalog', 'String'],
    ['constraint_schema', 'String'],
    ['constraint_name', 'Nullable(String)'],
    ['table_catalog', 'String'],
    ['table_schema', 'String'],
    ['table_name', 'String'],
    ['column_name', 'Nullable(String)'],
    ['ordinal_position', 'UInt32'],
    ['position_in_unique_constraint', 'Nullable(UInt32)'],
    ['referenced_table_schema', 'Nullable(String)'],
    ['referenced_table_name', 'Nullable(String)'],
    ['referenced_column_name', 'Nullable(String)'],
  ],
  // The real server declares these two aliases Nullable even though the lower-case ones are not.
  { constraint_catalog: 'Nullable(String)', constraint_schema: 'Nullable(String)' }
)
const REFERENTIAL_CONSTRAINTS = mirror([
  ['constraint_catalog', 'String'],
  ['constraint_schema', 'String'],
  ['constraint_name', 'Nullable(String)'],
  ['unique_constraint_catalog', 'String'],
  ['unique_constraint_schema', 'String'],
  ['unique_constraint_name', 'Nullable(String)'],
  ['match_option', 'String'],
  ['update_rule', 'String'],
  ['delete_rule', 'String'],
  ['table_name', 'String'],
  ['referenced_table_name', 'String'],
])
const STATISTICS = mirror([
  ['table_catalog', 'String'],
  ['table_schema', 'String'],
  ['table_name', 'String'],
  ['non_unique', 'Int32'],
  ['index_schema', 'String'],
  ['index_name', 'Nullable(String)'],
  ['seq_in_index', 'UInt32'],
  ['column_name', 'Nullable(String)'],
  ['collation', 'Nullable(String)'],
  ['cardinality', 'Nullable(Int64)'],
  ['sub_part', 'Nullable(Int64)'],
  ['packed', 'Nullable(String)'],
  ['nullable', 'String'],
  ['index_type', 'String'],
  ['comment', 'String'],
  ['index_comment', 'String'],
  ['is_visible', 'String'],
  ['expression', 'Nullable(String)'],
])

/**
 * Columns for each table, per version, or null when that version does not have
 * the table (the server then answers UNKNOWN_TABLE). `COLUMNS` exists on every
 * version even where the shipped corpus has no case for it.
 */
const TABLE_COLUMNS: Record<string, (v: ReturnType<typeof parseVersion>) => Cols | null> = {
  CHARACTER_SETS: (v) => (meetsMinVersion(v, 25, 8) ? CHARACTER_SETS : null),
  COLLATIONS: (v) => (meetsMinVersion(v, 25, 8) ? (meetsMinVersion(v, 26, 10) ? COLLATIONS_26_10 : COLLATIONS_25_8) : null),
  COLUMNS: (v) => (meetsMinVersion(v, 24, 8) ? COLUMNS_24_8 : COLUMNS_23_3),
  ENGINES: (v) => (meetsMinVersion(v, 25, 8) ? ENGINES : null),
  KEY_COLUMN_USAGE: (v) => (meetsMinVersion(v, 24, 8) ? KEY_COLUMN_USAGE : null),
  REFERENTIAL_CONSTRAINTS: (v) => (meetsMinVersion(v, 24, 8) ? REFERENTIAL_CONSTRAINTS : null),
  SCHEMATA: (v) => (meetsMinVersion(v, 26, 10) ? SCHEMATA_26_10 : meetsMinVersion(v, 24, 8) ? SCHEMATA_24_8 : SCHEMATA_23_3),
  STATISTICS: (v) => (meetsMinVersion(v, 24, 8) ? STATISTICS : null),
  TABLES: (v) => (meetsMinVersion(v, 26, 10) ? TABLES_26_10 : meetsMinVersion(v, 25, 8) ? TABLES_25_8 : meetsMinVersion(v, 24, 8) ? TABLES_24_8 : TABLES_23_3),
  VIEWS: (v) => (meetsMinVersion(v, 24, 8) ? VIEWS_24_8 : VIEWS_23_3),
}

/**
 * Table names INFORMATION_SCHEMA exposes on a version, in the case the
 * database uses. Before 24.8 the lookup is case-sensitive and the two
 * databases (`INFORMATION_SCHEMA` and `information_schema`) each hold tables
 * spelled their own way.
 */
export function informationSchemaTableNames(version: string, database = 'INFORMATION_SCHEMA'): string[] {
  const v = parseVersion(version)
  const names = Object.keys(TABLE_COLUMNS).filter((name) => TABLE_COLUMNS[name]?.(v))
  if (meetsMinVersion(v, 24, 8)) return names
  return database === database.toUpperCase() ? names : names.map((name) => name.toLowerCase())
}

const SCHEMA_NAMES = [...DATABASES.map((d) => d.name), 'system', 'INFORMATION_SCHEMA', 'information_schema'].sort()

interface TableEntry {
  database: string
  name: string
  engine: string
  type: 'BASE TABLE' | 'VIEW' | 'SYSTEM VIEW'
  rows: number | null
  bytes: number | null
  comment: string
  columns: Cols
}

function tableEntries(profile: SchemaProfile, v: ReturnType<typeof parseVersion>): TableEntry[] {
  const out: TableEntry[] = []
  for (const database of SCHEMA_NAMES) {
    if (database === 'system') {
      for (const full of profile.systemTables) {
        const name = full.slice('system.'.length)
        out.push({ database, name, engine: 'System', type: 'BASE TABLE', rows: null, bytes: null, comment: '', columns: profile.columns[full] ?? [] })
      }
    } else if (/^information_schema$/i.test(database)) {
      for (const name of informationSchemaTableNames(profile.version)) {
        out.push({ database, name, engine: 'Memory', type: 'SYSTEM VIEW', rows: 0, bytes: 0, comment: '', columns: TABLE_COLUMNS[name]?.(v) ?? [] })
      }
    } else {
      for (const t of USER_TABLES.filter((t) => t.database === database)) {
        out.push({
          database,
          name: t.name,
          engine: t.engine,
          type: t.engine === 'MaterializedView' ? 'VIEW' : 'BASE TABLE',
          rows: t.totalRows,
          bytes: t.totalBytes,
          comment: t.comment ?? '',
          columns: t.columns,
        })
      }
    }
  }
  return out
}

/** Sorting-key columns, the closest thing the fake deployment has to a primary key. */
function keyColumns(sortingKey: string): string[] {
  return sortingKey
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
}

function defaultFor(type: string): unknown {
  if (type.startsWith('Nullable(')) return null
  if (/^Enum(8|16)\(/.test(type)) {
    const first = /'((?:[^'\\]|\\.)*)'/.exec(type)
    return first ? first[1] : ''
  }
  if (/^(String|FixedString)/.test(type)) return ''
  if (/^(U?Int|Float|Decimal|Bool|Date|DateTime)/.test(type)) return 0
  return null
}

function project(cols: Cols, row: Record<string, unknown>): unknown[] {
  return cols.map(([name, type]) => {
    const value = row[name.toLowerCase()]
    return value === undefined ? defaultFor(type) : value
  })
}

function rowsFor(table: string, profile: SchemaProfile, v: ReturnType<typeof parseVersion>): Record<string, unknown>[] {
  const entries = tableEntries(profile, v)
  switch (table) {
    case 'SCHEMATA':
      return SCHEMA_NAMES.map((name) => ({
        catalog_name: 'default',
        schema_name: name,
        schema_owner: 'default',
        default_character_set_catalog: null,
        default_character_set_schema: null,
        default_character_set_name: null,
        sql_path: null,
        default_collation_name: 'en_US.UTF-8',
        default_encryption: 'NO',
      }))
    case 'TABLES':
      return entries.map((t) => ({
        table_catalog: 'default',
        table_schema: t.database,
        table_name: t.name,
        table_type: t.type,
        table_rows: t.rows,
        data_length: t.bytes,
        index_length: 0,
        table_collation: null,
        table_comment: t.comment,
        engine: t.engine,
        version: 0,
        row_format: '',
        avg_row_length: 0,
        max_data_length: 0,
        data_free: 0,
        auto_increment: 0,
        create_time: null,
        update_time: null,
        check_time: null,
        checksum: null,
        create_options: '',
      }))
    case 'COLUMNS':
      return entries.flatMap((t) =>
        t.columns.map(([name, type], i) => ({
          table_catalog: 'default',
          table_schema: t.database,
          table_name: t.name,
          column_name: name,
          ordinal_position: i + 1,
          column_default: '',
          is_nullable: type.startsWith('Nullable(') ? 'YES' : 'NO',
          data_type: type,
          character_maximum_length: null,
          character_octet_length: null,
          numeric_precision: null,
          numeric_precision_radix: null,
          numeric_scale: null,
          datetime_precision: null,
          character_set_catalog: null,
          character_set_schema: null,
          character_set_name: null,
          collation_catalog: null,
          collation_schema: null,
          collation_name: null,
          domain_catalog: null,
          domain_schema: null,
          domain_name: null,
          extra: '',
          column_comment: '',
          column_type: type,
        }))
      )
    case 'VIEWS':
      // The fake deployment has materialized views, but INFORMATION_SCHEMA.VIEWS
      // lists only ordinary views and there are none.
      return []
    case 'KEY_COLUMN_USAGE':
      return USER_TABLES.flatMap((t) =>
        keyColumns(t.sortingKey).map((column, i) => ({
          constraint_catalog: 'default',
          constraint_schema: t.database,
          constraint_name: 'PRIMARY',
          table_catalog: 'default',
          table_schema: t.database,
          table_name: t.name,
          column_name: column,
          ordinal_position: i + 1,
          position_in_unique_constraint: null,
          referenced_table_schema: null,
          referenced_table_name: null,
          referenced_column_name: null,
        }))
      )
    case 'REFERENTIAL_CONSTRAINTS':
      return []
    case 'STATISTICS':
      return USER_TABLES.flatMap((t) =>
        keyColumns(t.sortingKey).map((column, i) => ({
          table_catalog: 'default',
          table_schema: t.database,
          table_name: t.name,
          non_unique: 0,
          index_schema: t.database,
          index_name: 'PRIMARY',
          seq_in_index: i + 1,
          column_name: column,
          collation: 'A',
          cardinality: t.totalRows,
          sub_part: null,
          packed: null,
          nullable: '',
          index_type: 'PRIMARY',
          comment: '',
          index_comment: '',
          is_visible: 'YES',
          expression: null,
        }))
      )
    case 'ENGINES':
      return [...new Set([...USER_TABLES.map((t) => t.engine), 'Memory'])].sort().map((engine) => ({ engine, support: 'YES' }))
    case 'CHARACTER_SETS':
      return [{ character_set_name: 'UTF-8' }]
    case 'COLLATIONS':
      return [
        { collation_name: 'en_US.UTF-8', character_set_name: 'UTF-8', id: 0, is_default: 'Yes', is_compiled: 'Yes', sortlen: 0, pad_attribute: 'PAD SPACE' },
      ]
    default:
      return []
  }
}

/**
 * A table of INFORMATION_SCHEMA, or null when this version does not have it.
 * `limitHint` of 0 (LIMIT 0) skips building rows nothing can read.
 */
export function informationSchemaTable(database: string, name: string, profile: SchemaProfile, limitHint?: number): InformationSchemaTable | null {
  const v = parseVersion(profile.version)
  const table = name.toUpperCase()
  const cols = TABLE_COLUMNS[table]?.(v)
  if (!cols) return null
  // 23.3 matches names exactly: INFORMATION_SCHEMA.TABLES and information_schema.tables
  // work, mixed case does not. Later versions match case-insensitively.
  if (!meetsMinVersion(v, 24, 8) && name !== (database === database.toUpperCase() ? table : table.toLowerCase())) return null
  const rows = limitHint === 0 ? [] : rowsFor(table, profile, v).map((row) => project(cols, row))
  return { cols, rows }
}
