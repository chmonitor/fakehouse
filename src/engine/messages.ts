/**
 * Error texts that differ between ClickHouse versions, as recorded in
 * corpus/oracle/*.json (errorSamples). Three dialects:
 *   legacy   < 24.3 (old analyzer)
 *   quoted   24.3 – 25.x: 'name' quoting until 25.1, then backticks; " in scope"
 *   current  26.x+: backticks; ". In scope"
 */

import { CHError } from '../errors'
import type { ClickHouseVersion } from '../versions'

export interface MessageCtx {
  version: ClickHouseVersion
  analyzer: boolean
  sql: string
}

const at = (v: ClickHouseVersion, major: number, minor = 0) => v.major > major || (v.major === major && v.minor >= minor)
const scopeText = (sql: string) =>
  sql
    .replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '')
    .replace(/\s+FORMAT\s+\w+\s*;?\s*$/i, '')
    .trim()
    .replace(/\s+/g, ' ')
const quote = (m: MessageCtx, name: string) => (at(m.version, 25) ? `\`${name}\`` : `'${name}'`)
const inScope = (m: MessageCtx) => (at(m.version, 26) ? `. In scope ${scopeText(m.sql)}` : ` in scope ${scopeText(m.sql)}`)

/** Syntax errors quote the failing token before 25.8. The "Expected one of" list is not emulated. */
export const syntaxError = (v: ClickHouseVersion, position: number, token: string, near: string) =>
  new CHError(62, `Syntax error: failed at position ${position} (${at(v, 25, 8) || token === 'end of query' ? token : `'${token}'`}): ${near}`)

export const unknownTable = (m: MessageCtx, db: string, table: string) =>
  new CHError(
    60,
    m.analyzer
      ? `Unknown table expression identifier '${db}.${table}'${inScope(m)}`
      : `Table ${db}.${table} doesn't exist`
  )

export const unknownDatabase = (m: MessageCtx, db: string) =>
  new CHError(81, at(m.version, 24) ? `Database ${db} does not exist` : `Database ${db} doesn't exist`)

export const unknownIdentifier = (m: MessageCtx, name: string) =>
  new CHError(
    47,
    m.analyzer
      ? `Unknown expression identifier ${quote(m, name)}${inScope(m)}`
      : `Missing columns: '${name}' while processing query: '${scopeText(m.sql)}', required columns: '${name}'`
  )

export const unknownFunction = (m: MessageCtx, name: string, call: string) =>
  new CHError(
    46,
    m.analyzer
      ? `Function with name ${quote(m, name)} does not exist. In scope ${scopeText(m.sql)}`
      : `Unknown function ${name}: While processing ${call}`
  )

export const missingParam = (m: MessageCtx, name: string) =>
  new CHError(456, at(m.version, 24) ? `Substitution \`${name}\` is not set` : `Query parameter \`${name}\` was not set`)

export const unknownSetting = (m: MessageCtx, name: string) =>
  new CHError(115, at(m.version, 24) ? `Unknown setting '${name}'` : `Unknown setting ${name}`)

export const unknownFormat = (name: string) => new CHError(73, `Unknown format ${name}`)
