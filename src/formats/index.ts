/** Render a result set in a ClickHouse output format, byte for byte where verified. */

import type { Col } from '../engine/compile'
import { CHError } from '../errors'
import { bare, type CHType, tupleElements, typeToString } from '../types'
import { native, rowBinary } from './binary'
import type { FormatProfile } from './profile'
import { alignRight, csvFields, escapeTsv, type JsonOpts, jsonString, jsonWriter, NULL_GLYPH, plainValue, sqlValue, tsvValue } from './values'

export interface Output {
  cols: Col[]
  rows: unknown[][]
  /** Seconds spent, rows and bytes "read" (JSON statistics, X-ClickHouse-Summary). */
  stats: { elapsed: number; rowsRead: number; bytesRead: number }
  /** The query had a LIMIT: JSON prints rows_before_limit_at_least. */
  limited: boolean
  rowsBeforeLimit: number
  tz: string
}

export interface Rendered {
  body: string | Uint8Array
  contentType: string
  /** Download name for Content-Disposition, when the version sends one. */
  filename?: string
}

const JSON_CT = 'application/json; charset=UTF-8'
const NDJSON_CT = 'application/x-ndjson; charset=UTF-8'
const TEXT_CT = 'text/plain; charset=UTF-8'
const TSV_CT = 'text/tab-separated-values; charset=UTF-8'
const BINARY_CT = 'application/octet-stream'

type Writer = (o: Output, p: FormatProfile) => string | Uint8Array
interface FormatDef {
  write: Writer
  contentType: string | ((p: FormatProfile) => string)
  binary?: boolean
}

/** Names accepted case-insensitively, like ClickHouse. */
const FORMATS: Record<string, FormatDef> = {}
const ALIASES: Record<string, string> = {
  TSV: 'TabSeparated',
  TSVRaw: 'TabSeparatedRaw',
  TSVWithNames: 'TabSeparatedWithNames',
  TSVWithNamesAndTypes: 'TabSeparatedWithNamesAndTypes',
  JSONLines: 'JSONEachRow',
  NDJSON: 'JSONEachRow',
}

export function resolveFormat(name: string): string | null {
  const exact = ALIASES[name] ?? name
  if (FORMATS[exact]) return exact
  const lower = name.toLowerCase()
  for (const k of [...Object.keys(FORMATS), ...Object.keys(ALIASES)]) if (k.toLowerCase() === lower) return ALIASES[k] ?? k
  return null
}

/** Binary formats ClickHouse has but fakehouse does not render (known gap). */
const BINARY = /^(Parquet|Arrow\w*|ORC|Avro|MsgPack|Protobuf\w*|CapnProto|BSONEachRow|Npy|RawBLOB)$/i

export function render(format: string, o: Output, p: FormatProfile): Rendered {
  const name = resolveFormat(format)
  if (!name) {
    if (BINARY.test(format)) throw new CHError(1, `fakehouse does not implement the binary format ${format}`)
    throw new CHError(73, `Unknown format ${format}`)
  }
  const def = FORMATS[name] as FormatDef
  return {
    body: def.write(o, p),
    contentType: typeof def.contentType === 'function' ? def.contentType(p) : def.contentType,
    filename: def.binary && p.binaryAttachment ? `result.${name}` : undefined,
  }
}

// ---------------------------------------------------------------- JSON family

const metaBlock = (cols: Col[]) =>
  `\t"meta":\n\t[\n${cols.map((c) => `\t\t{\n\t\t\t"name": ${jsonString(c.name)},\n\t\t\t"type": ${jsonString(typeToString(c.type))}\n\t\t}`).join(',\n')}\n\t],\n\n`

function tail(o: Output): string {
  let s = `\t"rows": ${o.rows.length},\n\n`
  if (o.limited) s += `\t"rows_before_limit_at_least": ${o.rowsBeforeLimit},\n\n`
  s += `\t"statistics":\n\t{\n\t\t"elapsed": ${elapsedText(o.stats.elapsed)},\n\t\t"rows_read": ${o.stats.rowsRead},\n\t\t"bytes_read": ${o.stats.bytesRead}\n\t}\n}\n`
  return s
}

const elapsedText = (s: number) => (s === 0 ? '0' : String(Number(s.toFixed(9))))

function jsonOpts(o: Output, p: FormatProfile, indent: number) {
  return { quote64: p.quote64, tz: o.tz, indent: p.jsonPretty === 'none' ? undefined : indent, inlineScalarArrays: p.jsonPretty === 'composite' }
}

const stringCell = (v: unknown, t: CHType, tz: string) => jsonString(plainValue(v, t, tz))

/** One writer per column, resolved before the row loop. */
function cellWriters(o: Output, strings: boolean, opts: JsonOpts): ((v: unknown) => string)[] {
  return o.cols.map((c) => (strings ? (v: unknown) => stringCell(v, c.type, o.tz) : jsonWriter(c.type, opts)))
}

function jsonDocument(o: Output, p: FormatProfile, compact: boolean, strings: boolean): string {
  // JSONCompact keeps composite values on one line in every version.
  const write = cellWriters(o, strings, compact ? { quote64: p.quote64, tz: o.tz } : jsonOpts(o, p, 3))
  const keys = o.cols.map((c) => `\t\t\t${jsonString(c.name)}: `)
  const rows = o.rows.map((r) => {
    if (compact) return `\t\t[${write.map((w, i) => w(r[i])).join(', ')}]`
    return `\t\t{\n${write.map((w, i) => keys[i] + w(r[i])).join(',\n')}\n\t\t}`
  })
  return `{\n${metaBlock(o.cols)}\t"data":\n\t[\n${rows.join(',\n')}\n\t],\n\n${tail(o)}`
}

function eachRow(o: Output, p: FormatProfile, strings: boolean): string {
  const write = cellWriters(o, strings, { quote64: p.quote64, tz: o.tz })
  const keys = o.cols.map((c) => `${jsonString(c.name)}:`)
  let s = ''
  for (const r of o.rows) s += `{${write.map((w, i) => keys[i] + w(r[i])).join(',')}}\n`
  return s
}

function compactEachRow(o: Output, p: FormatProfile, strings: boolean, names: boolean, types: boolean): string {
  const write = cellWriters(o, strings, { quote64: p.quote64, tz: o.tz })
  let s = ''
  if (names) s += `[${o.cols.map((c) => jsonString(c.name)).join(', ')}]\n`
  if (types) s += `[${o.cols.map((c) => jsonString(typeToString(c.type))).join(', ')}]\n`
  for (const r of o.rows) s += `[${write.map((w, i) => w(r[i])).join(', ')}]\n`
  return s
}

function jsonColumns(o: Output, p: FormatProfile): string {
  const write = cellWriters(o, false, { quote64: p.quote64, tz: o.tz })
  const body = o.cols.map((c, i) => `\t${jsonString(c.name)}: [${o.rows.map((r) => (write[i] as (v: unknown) => string)(r[i])).join(', ')}]`).join(',\n')
  return `{\n${body}\n}\n`
}

Object.assign(FORMATS, {
  JSON: { write: (o, p) => jsonDocument(o, p, false, false), contentType: JSON_CT },
  JSONCompact: { write: (o, p) => jsonDocument(o, p, true, false), contentType: JSON_CT },
  JSONStrings: { write: (o, p) => jsonDocument(o, p, false, true), contentType: JSON_CT },
  JSONCompactStrings: { write: (o, p) => jsonDocument(o, p, true, true), contentType: JSON_CT },
  JSONEachRow: { write: (o, p) => eachRow(o, p, false), contentType: NDJSON_CT },
  JSONStringsEachRow: { write: (o, p) => eachRow(o, p, true), contentType: NDJSON_CT },
  JSONCompactEachRow: { write: (o, p) => compactEachRow(o, p, false, false, false), contentType: TEXT_CT },
  JSONCompactEachRowWithNames: { write: (o, p) => compactEachRow(o, p, false, true, false), contentType: TEXT_CT },
  JSONCompactEachRowWithNamesAndTypes: { write: (o, p) => compactEachRow(o, p, false, true, true), contentType: TEXT_CT },
  JSONCompactStringsEachRow: { write: (o, p) => compactEachRow(o, p, true, false, false), contentType: TEXT_CT },
  JSONCompactStringsEachRowWithNames: { write: (o, p) => compactEachRow(o, p, true, true, false), contentType: TEXT_CT },
  JSONCompactStringsEachRowWithNamesAndTypes: { write: (o, p) => compactEachRow(o, p, true, true, true), contentType: TEXT_CT },
  JSONColumns: { write: jsonColumns, contentType: (p: FormatProfile) => (p.quote64 ? TEXT_CT : JSON_CT) },
} satisfies Record<string, FormatDef>)

// ---------------------------------------------------------------- text formats

/** Header names; 26.x names tuple elements `t.1`, `t.2` in CSV/TSV headers. */
function headerCols(o: Output, p: FormatProfile, flatten: boolean): { name: string; type: CHType }[] {
  return o.cols.flatMap((c) => {
    const b = bare(c.type)
    if (flatten && p.flattenTupleHeaders && b.base === 'Tuple') return tupleElements(b).map((e, i) => ({ name: `${c.name}.${e.name ?? i + 1}`, type: e.type }))
    return [{ name: c.name, type: c.type }]
  })
}

function tsv(o: Output, names: boolean, types: boolean, raw: boolean): string {
  let s = ''
  if (names) s += `${o.cols.map((c) => escapeTsv(c.name)).join('\t')}\n`
  if (types) s += `${o.cols.map((c) => escapeTsv(typeToString(c.type))).join('\t')}\n`
  for (const r of o.rows) s += `${o.cols.map((c, i) => tsvValue(r[i], c.type, o.tz, raw)).join('\t')}\n`
  return s
}

function csv(o: Output, p: FormatProfile, names: boolean, types: boolean): string {
  const head = headerCols(o, p, true)
  const q = (x: string) => `"${x.replace(/"/g, '""')}"`
  let s = ''
  if (names) s += `${head.map((h) => q(h.name)).join(',')}\n`
  if (types) s += `${head.map((h) => q(typeToString(h.type))).join(',')}\n`
  for (const r of o.rows) s += `${o.cols.flatMap((c, i) => csvFields(r[i], c.type, o.tz)).join(',')}\n`
  return s
}

const values = (o: Output) => o.rows.map((r) => `(${o.cols.map((c, i) => sqlValue(r[i], c.type, o.tz)).join(',')})`).join(',')

function markdown(o: Output): string {
  let s = `| ${o.cols.map((c) => c.name).join(' | ')} |\n`
  s += `|${o.cols.map((c) => (alignRight(c.type) ? '-:' : ':-')).join('|')}|\n`
  for (const r of o.rows) s += `| ${o.cols.map((c, i) => tsvValue(r[i], c.type, o.tz)).join(' | ')} |\n`
  return s
}

function vertical(o: Output): string {
  const w = Math.max(0, ...o.cols.map((c) => displayWidth(c.name)))
  return o.rows
    .map((r, n) => {
      const title = `Row ${n + 1}:`
      const lines = o.cols.map((c, i) => `${c.name}:${' '.repeat(w - displayWidth(c.name) + 1)}${plainValue(r[i], c.type, o.tz)}`)
      return `${n ? '\n' : ''}${title}\n${'─'.repeat(title.length)}\n${lines.join('\n')}\n`
    })
    .join('')
}

const xmlEscape = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string)

function xmlValue(v: unknown, t: CHType, tz: string): string {
  if (v === null || v === undefined) return '\\N'
  const b = bare(t)
  if (b.base === 'Array') return `<array>${(v as unknown[]).map((x) => `<elem>${xmlValue(x, b.args[0] as CHType, tz)}</elem>`).join('')}</array>`
  if (b.base === 'Tuple')
    return `<tuple>${tupleElements(b)
      .map((e, i) => `<elem>${xmlValue((v as unknown[])[i], e.type, tz)}</elem>`)
      .join('')}</tuple>`
  if (b.base === 'Map') {
    const [kt, vt] = b.args as CHType[]
    return `<map>${[...(v as Map<unknown, unknown>)].map(([k, x]) => `<elem><key>${xmlValue(k, kt as CHType, tz)}</key><value>${xmlValue(x, vt as CHType, tz)}</value></elem>`).join('')}</map>`
  }
  return xmlEscape(plainValue(v, t, tz))
}

const xmlTag = (name: string) => (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) ? name : 'field')

function xml(o: Output): string {
  let s = "<?xml version='1.0' encoding='UTF-8' ?>\n<result>\n\t<meta>\n\t\t<columns>\n"
  for (const c of o.cols)
    s += `\t\t\t<column>\n\t\t\t\t<name>${xmlEscape(c.name)}</name>\n\t\t\t\t<type>${xmlEscape(typeToString(c.type))}</type>\n\t\t\t</column>\n`
  s += '\t\t</columns>\n\t</meta>\n\t<data>\n'
  for (const r of o.rows) {
    s += '\t\t<row>\n'
    o.cols.forEach((c, i) => {
      const tag = xmlTag(c.name)
      const field = tag === 'field' ? ` name="${xmlEscape(c.name)}"` : ''
      s += `\t\t\t<${tag}${field}>${xmlValue(r[i], c.type, o.tz)}</${tag}>\n`
    })
    s += '\t\t</row>\n'
  }
  s += `\t</data>\n\t<rows>${o.rows.length}</rows>\n`
  if (o.limited) s += `\t<rows_before_limit_at_least>${o.rowsBeforeLimit}</rows_before_limit_at_least>\n`
  s += `\t<statistics>\n\t\t<elapsed>${elapsedText(o.stats.elapsed)}</elapsed>\n\t\t<rows_read>${o.stats.rowsRead}</rows_read>\n\t\t<bytes_read>${o.stats.bytesRead}</bytes_read>\n\t</statistics>\n</result>\n`
  return s
}

Object.assign(FORMATS, {
  TabSeparated: { write: (o) => tsv(o, false, false, false), contentType: TSV_CT },
  TabSeparatedRaw: { write: (o) => tsv(o, false, false, true), contentType: TSV_CT },
  TabSeparatedWithNames: { write: (o) => tsv(o, true, false, false), contentType: TSV_CT },
  TabSeparatedWithNamesAndTypes: { write: (o) => tsv(o, true, true, false), contentType: TSV_CT },
  TabSeparatedRawWithNames: { write: (o) => tsv(o, true, false, true), contentType: TSV_CT },
  TabSeparatedRawWithNamesAndTypes: { write: (o) => tsv(o, true, true, true), contentType: TSV_CT },
  CSV: { write: (o, p) => csv(o, p, false, false), contentType: 'text/csv; charset=UTF-8; header=absent' },
  CSVWithNames: { write: (o, p) => csv(o, p, true, false), contentType: 'text/csv; charset=UTF-8; header=present' },
  CSVWithNamesAndTypes: { write: (o, p) => csv(o, p, true, true), contentType: 'text/csv; charset=UTF-8; header=present' },
  Values: { write: values, contentType: TEXT_CT },
  Vertical: { write: vertical, contentType: TEXT_CT },
  Markdown: { write: markdown, contentType: TEXT_CT },
  XML: { write: xml, contentType: 'application/xml; charset=UTF-8' },
  Null: { write: () => '', contentType: TEXT_CT },
} satisfies Record<string, FormatDef>)

Object.assign(FORMATS, {
  RowBinary: { write: (o) => rowBinary(o, false, false), contentType: BINARY_CT, binary: true },
  RowBinaryWithNames: { write: (o) => rowBinary(o, true, false), contentType: BINARY_CT, binary: true },
  RowBinaryWithNamesAndTypes: { write: (o) => rowBinary(o, true, true), contentType: BINARY_CT, binary: true },
  Native: { write: native, contentType: BINARY_CT, binary: true },
} satisfies Record<string, FormatDef>)

// ---------------------------------------------------------------- Pretty family

/** Terminal width: tabs advance to the next multiple of 8, the widest line counts. */
export function displayWidth(s: string): number {
  let max = 0
  for (const line of s.split('\n')) {
    let w = 0
    for (const ch of line) w = ch === '\t' ? (Math.floor(w / 8) + 1) * 8 : w + 1
    max = Math.max(max, w)
  }
  return max
}

type PrettyKind = 'Pretty' | 'PrettyCompact' | 'PrettySpace'

function pretty(kind: PrettyKind, escapes: boolean) {
  return (o: Output, p: FormatProfile): string => {
    if (!o.rows.length) return ''
    const cells = o.rows.map((r) => o.cols.map((c, i) => plainValue(r[i], c.type, o.tz)))
    const widths = o.cols.map((c, i) => Math.max(displayWidth(c.name), ...cells.map((row) => displayWidth(row[i] as string))))
    const right = o.cols.map((c) => alignRight(c.type))
    const tableWidth = widths.reduce((a, w) => a + w + 3, 1)
    if (p.prettyVerticalFallback && o.rows.length <= 10 && o.cols.length >= 5 && tableWidth >= 250) return vertical(o)
    const bold = (s: string) => (p.prettyAnsi && escapes ? `\x1b[1m${s}\x1b[0m` : s)
    const pad = (s: string, w: number, r: boolean) => (r ? ' '.repeat(w - displayWidth(s)) + s : s + ' '.repeat(w - displayWidth(s)))
    const numW = p.prettyRowNumbers ? String(o.rows.length).length + 2 : 0
    const num = (n: number | null) => (numW ? (n === null ? ' '.repeat(numW) : `${n}.`.padEnd(numW)) : '')
    const line = (l: string, mid: string, r: string, fill: string) => `${num(null)}${l}${widths.map((w) => fill.repeat(w + 2)).join(mid)}${r}\n`
    let s = ''
    if (kind === 'Pretty') {
      s += line('┏', '┳', '┓', '━')
      s += `${num(null)}┃ ${o.cols.map((c, i) => bold(pad(c.name, widths[i] as number, right[i] as boolean))).join(' ┃ ')} ┃\n`
      s += line('┡', '╇', '┩', '━')
      cells.forEach((row, n) => {
        if (n) s += line('├', '┼', '┤', '─')
        s += `${num(n + 1)}│ ${row.map((x, i) => pad(x, widths[i] as number, right[i] as boolean)).join(' │ ')} │\n`
      })
      s += line('└', '┴', '┘', '─')
    } else if (kind === 'PrettyCompact') {
      const head = o.cols.map((c, i) => {
        const w = widths[i] as number
        const name = bold(c.name)
        const fill = w - displayWidth(c.name)
        return right[i] ? `${'─'.repeat(fill + 1)}${name}─` : `─${name}${'─'.repeat(fill + 1)}`
      })
      s += `${num(null)}┌${head.join('┬')}┐\n`
      cells.forEach((row, n) => {
        s += `${num(n + 1)}│ ${row.map((x, i) => pad(x, widths[i] as number, right[i] as boolean)).join(' │ ')} │\n`
      })
      s += line('└', '┴', '┘', '─')
    } else {
      const head = o.cols.map((c, i) => {
        const fill = ' '.repeat((widths[i] as number) - displayWidth(c.name))
        return right[i] ? fill + bold(c.name) : bold(c.name) + fill
      })
      s += `${num(null)} ${head.join('   ')}\n\n`
      cells.forEach((row, n) => {
        s += `${num(n + 1)} ${row.map((x, i) => pad(x, widths[i] as number, right[i] as boolean)).join('   ')} \n`
      })
    }
    return s
  }
}

Object.assign(FORMATS, {
  Pretty: { write: pretty('Pretty', true), contentType: TEXT_CT },
  PrettyNoEscapes: { write: pretty('Pretty', false), contentType: TEXT_CT },
  PrettyCompact: { write: pretty('PrettyCompact', true), contentType: TEXT_CT },
  PrettyCompactNoEscapes: { write: pretty('PrettyCompact', false), contentType: TEXT_CT },
  PrettyCompactMonoBlock: { write: pretty('PrettyCompact', true), contentType: TEXT_CT },
  PrettySpace: { write: pretty('PrettySpace', true), contentType: TEXT_CT },
  PrettySpaceNoEscapes: { write: pretty('PrettySpace', false), contentType: TEXT_CT },
} satisfies Record<string, FormatDef>)

export { NULL_GLYPH }
