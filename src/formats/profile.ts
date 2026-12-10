/** Output details that changed between ClickHouse versions (see corpus/oracle formatSamples). */

import { type ClickHouseVersion, compareVersions, parseVersion } from '../versions'

export interface FormatProfile {
  /** client_protocol_version URL parameter: Native adds block info and serialization flags for TCP-style clients (clickhouse-go). */
  nativeRevision: number
  /** output_format_json_quote_64bit_integers default: on before 25.8. */
  quote64: boolean
  /** Multi-line JSON values in JSON/JSONCompact/JSONStrings: none (≤24.8), all (25.8), composite-only (26.x keeps scalar arrays inline). */
  jsonPretty: 'none' | 'all' | 'composite'
  /** Pretty headers in ANSI bold (23.3 over HTTP). */
  prettyAnsi: boolean
  /** Row numbers in Pretty formats (24.x+). */
  prettyRowNumbers: boolean
  /** Wide Pretty tables with few rows print as Vertical (25.x+). */
  prettyVerticalFallback: boolean
  /** CSV/TSV headers name tuple elements separately (26.x). */
  flattenTupleHeaders: boolean
  /** Binary formats are sent with Content-Disposition: attachment (26.x). */
  binaryAttachment: boolean
}

const at = (v: ClickHouseVersion, s: string) => compareVersions(v, parseVersion(s)) >= 0

export function formatProfile(v: ClickHouseVersion, settings: Record<string, string> = {}, clientProtocolVersion: string | null = null): FormatProfile {
  const flag = (name: string, dflt: boolean) => {
    const x = settings[name]
    return x === undefined ? dflt : x === '1' || x === 'true'
  }
  return {
    quote64: flag('output_format_json_quote_64bit_integers', !at(v, '25.8')),
    jsonPretty: !flag('output_format_json_pretty_print', at(v, '25.8')) ? 'none' : at(v, '26.1') ? 'composite' : 'all',
    prettyAnsi: !at(v, '24.1'),
    prettyRowNumbers: flag('output_format_pretty_row_numbers', at(v, '24.1')),
    prettyVerticalFallback: flag('output_format_pretty_fallback_to_vertical', at(v, '25.8')),
    flattenTupleHeaders: at(v, '26.1'),
    binaryAttachment: at(v, '26.1'),
    nativeRevision: Number(clientProtocolVersion) || 0,
  }
}
