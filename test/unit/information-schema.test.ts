import { describe, expect, test } from 'bun:test'
import { parseClusterConfig } from '../../src/cluster'
import { informationSchemaTable, informationSchemaTableNames } from '../../src/data/informationSchema'
import { DATABASES } from '../../src/data/model'
import { profileFor } from '../../src/data/schema'
import { runSql } from '../../src/engine/run'
import { CHError } from '../../src/errors'

const runOpts = (version: string) => ({
  cluster: parseClusterConfig({ MOCK_CLICKHOUSE_VERSION: version, INSTANCES: '1' }, version),
  instance: 0,
  now: 1_765_000_000,
})

const index = (cols: [string, string][], name: string) => cols.findIndex(([n]) => n === name)

describe('INFORMATION_SCHEMA', () => {
  test('exposes only the tables its version has', () => {
    expect(informationSchemaTableNames('23.3').sort()).toEqual(['COLUMNS', 'SCHEMATA', 'TABLES', 'VIEWS'])
    expect(informationSchemaTableNames('24.8')).toContain('STATISTICS')
    expect(informationSchemaTableNames('24.8')).not.toContain('ENGINES')
    expect(informationSchemaTableNames('25.8').length).toBe(10)
    expect(informationSchemaTable('INFORMATION_SCHEMA', 'KEY_COLUMN_USAGE', profileFor('23.3'))).toBeNull()
    expect(informationSchemaTable('INFORMATION_SCHEMA', 'KEY_COLUMN_USAGE', profileFor('24.8'))).not.toBeNull()
  })

  test('23.3 matches table names case-sensitively; 24.8+ does not', () => {
    const errorOf = (version: string, sql: string) => {
      try {
        runSql(sql, runOpts(version))
      } catch (e) {
        return (e as CHError).code
      }
      return null
    }
    // 23.3 has INFORMATION_SCHEMA.TABLES and information_schema.tables, but not mixed case.
    expect(errorOf('23.3', 'SELECT * FROM `INFORMATION_SCHEMA`.`TABLES` LIMIT 0')).toBeNull()
    expect(errorOf('23.3', 'SELECT * FROM `information_schema`.`tables` LIMIT 0')).toBeNull()
    expect(errorOf('23.3', 'SELECT * FROM `INFORMATION_SCHEMA`.`tables` LIMIT 0')).toBe(60)
    expect(errorOf('23.3', 'SELECT * FROM `information_schema`.`TABLES` LIMIT 0')).toBe(60)
    // From 24.8 the lookup is case-insensitive.
    expect(errorOf('24.8', 'SELECT * FROM `INFORMATION_SCHEMA`.`tables` LIMIT 0')).toBeNull()
  })

  test('an unknown table is UNKNOWN_TABLE, not an unknown database', () => {
    expect(() => runSql('SELECT * FROM INFORMATION_SCHEMA.NOPE LIMIT 0', runOpts('25.8'))).toThrow(CHError)
    try {
      runSql('SELECT * FROM INFORMATION_SCHEMA.NOPE LIMIT 0', runOpts('25.8'))
    } catch (e) {
      expect((e as CHError).code).toBe(60)
    }
  })

  test('SCHEMATA lists every database the deployment has', () => {
    const t = informationSchemaTable('INFORMATION_SCHEMA', 'SCHEMATA', profileFor('25.8'))
    expect(t).not.toBeNull()
    const cols = (t as NonNullable<typeof t>).cols
    const schema = index(cols, 'schema_name')
    const names = (t as NonNullable<typeof t>).rows.map((r) => r[schema])
    expect(new Set(names)).toEqual(new Set([...DATABASES.map((d) => d.name), 'system', 'INFORMATION_SCHEMA', 'information_schema']))
  })

  test('TABLES and COLUMNS come from the deployment, not a hardcoded list', () => {
    const tables = informationSchemaTable('INFORMATION_SCHEMA', 'TABLES', profileFor('25.8'))
    const tCols = (tables as NonNullable<typeof tables>).cols
    const tRows = (tables as NonNullable<typeof tables>).rows
    const schema = index(tCols, 'table_schema')
    const name = index(tCols, 'table_name')
    const has = (db: string, table: string) => tRows.some((r) => r[schema] === db && r[name] === table)
    expect(has('analytics', 'events')).toBe(true)
    expect(has('system', 'query_log')).toBe(true)

    const columns = informationSchemaTable('INFORMATION_SCHEMA', 'COLUMNS', profileFor('25.8'))
    const cCols = (columns as NonNullable<typeof columns>).cols
    const cRows = (columns as NonNullable<typeof columns>).rows
    const cSchema = index(cCols, 'table_schema')
    const cTable = index(cCols, 'table_name')
    const cName = index(cCols, 'column_name')
    expect(cRows.some((r) => r[cSchema] === 'analytics' && r[cTable] === 'events' && r[cName] === 'event_type')).toBe(true)
    expect(cRows.some((r) => r[cSchema] === 'system' && r[cTable] === 'query_log')).toBe(true)
  })

  test('VIEWS has no rows because the deployment has no ordinary views', () => {
    const t = informationSchemaTable('INFORMATION_SCHEMA', 'VIEWS', profileFor('25.8'))
    expect((t as NonNullable<typeof t>).rows).toEqual([])
  })

  test('LIMIT 0 keeps the meta and skips the rows', () => {
    const t = informationSchemaTable('INFORMATION_SCHEMA', 'TABLES', profileFor('25.8'), 0)
    expect((t as NonNullable<typeof t>).cols.length).toBe(17)
    expect((t as NonNullable<typeof t>).rows).toEqual([])
  })
})
