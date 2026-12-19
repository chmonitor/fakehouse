// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { jsonValue } from '../../formats/values'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  dt64Precision,
  enumValues,
  hasNullable,
  INT_BITS,
  inner,
  intType,
  isArray,
  isDate,
  isDateTime,
  isDateTime64,
  isDecimal,
  isFloat,
  isInt,
  isLowCardinality,
  isMap,
  isNothing,
  isNumber,
  isStringType,
  isTimeLike,
  isTuple,
  isUnsigned,
  makeNullable,
  stripLC,
  supertype,
  T,
  time64Scale,
  tupleElements,
  typeTimezone,
  typeToString,
  VariantValue,
  variantAlternatives,
  variantMatch,
} from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { bytesString } from '../text'
import {
  civil,
  DAY,
  DateTime64Value,
  DecimalValue,
  formatDate,
  parseDate,
  parseDateTime,
  rescaleBig,
  timeTicks,
  toEpochSeconds,
  toNumber,
  tzOffset,
  valueKey,
} from '../values'
import { swapGroups } from './convert'
import { DATES_FUNCTIONS, weekOf } from './dates'
import { H3_CORE } from './h3'
import {
  H3_AREA_KM2_V3,
  H3_AREA_KM2_V4,
  H3_AREA_M2_V3,
  H3_AREA_M2_V4,
  H3_EDGE_ANGLE_V3,
  H3_EDGE_ANGLE_V4,
  H3_EDGE_KM_V3,
  H3_EDGE_KM_V4,
  H3_EDGE_M_V3,
  H3_EDGE_M_V4,
} from './h3-tables'
import { highlightQueryString, TOKEN_TYPES, tokenizeQueryString } from './queryTokens'
import { AS, F64, MONTHS, narrow, S, U32, U64 } from './util'

const utcDay = (y: number, m = 0, d = 1) => Date.UTC(y, m, d) / 1000 / DAY

const KINDS: Record<string, (t: CHType) => boolean> = {
  s: isStringType,
  n: isNumber,
  a: isArray,
  v: (t) => isArray(t) || isTuple(t),
  t: isTimeLike,
  T: (t) => isTimeLike(t) || isStringType(t),
}

/** Wrong argument count is error 42; `kinds` has a letter per position (see KINDS, else any type), a wrong kind is error 43. */
function def(
  name: string,
  kinds: string,
  ret: CHType | ((a: Arg[], env?: Env) => CHType),
  run: ScalarDef['run'],
  lo = kinds.length,
  hi = kinds.length
): ScalarDef {
  return {
    args: [lo, hi],
    ret: (a, env) => {
      if (a.length < lo || a.length > hi) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      a.forEach((x, i) => {
        const ok = KINDS[kinds[i] as string]
        if (ok && !isNothing(x.type) && !ok(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function ${name}`)
      })
      return typeof ret === 'function' ? ret(a, env) : ret
    },
    run,
  }
}

/** Calendar parts of a time value; a Date has no zone, a time zone argument wins over the type's. */
function cal(v: unknown, t: CHType, env: Env, tz?: unknown) {
  const z = isDate(t) ? 'UTC' : ((tz as string) ?? typeTimezone(t) ?? env.tz)
  return civil(toEpochSeconds(v, t, z), z)
}
const dayNum = (v: unknown, a: Arg[], env: Env, tz?: unknown) => Math.floor(cal(v, (a[0] as Arg).type, env, tz).local / DAY)

const uuidText = (s: unknown) =>
  /^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i.test(String(s))
    ? String(s)
        .replace(/-/g, '')
        .toLowerCase()
        .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
    : undefined
const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

const side = (name: string, left: boolean) =>
  def(name, 'sn', S, (v, a, _t, env) => {
    const c = [...(v[0] as string)]
    const n = toNumber(v[1])
    // Before 25.8, right() with a const negative offset on a materialized string returned the whole string.
    if (!left && n < 0 && !a[0]!.konst && a[1]!.konst && Number.parseInt(env.version, 10) < 25) return v[0] as string
    return (left ? (n >= 0 ? c.slice(0, n) : c.slice(0, n)) : n >= 0 ? c.slice(Math.max(0, c.length - n)) : c.slice(-n)).join('')
  })

const overlay = (name: string, utf8: boolean) =>
  def(
    name,
    'ssnn',
    (a: Arg[], env?: Env) => {
      // A zero-argument call: unknown before 25, an arity error in 25, a syntax error in 26.
      if (!a.length) {
        const major = Number.parseInt(env?.version ?? '', 10)
        throw new CHError(major < 25 ? 46 : major === 25 ? 42 : 62, `Number of arguments for function ${name} doesn't match: passed 0`)
      }
      if (a.length < 3) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      return S
    },
    (v) => {
      const c = utf8 ? [...(v[0] as string)] : (v[0] as string).split('')
      const r = utf8 ? [...(v[1] as string)] : (v[1] as string).split('')
      const off = toNumber(v[2])
      // Position 0 wraps the 0-based offset to SIZE_MAX, so the server clamps it to the end.
      const at = off > 0 ? off - 1 : off < 0 ? c.length + off : c.length
      const len = v[3] === undefined ? r.length : toNumber(v[3])
      // A negative length wraps to SIZE_MAX too, so it removes the rest of the string.
      c.splice(Math.max(0, at), len < 0 ? c.length : len, ...r)
      return c.join('')
    },
    0,
    4
  )

const splitter = (name: string, sep: RegExp) =>
  def(
    name,
    'sn',
    AS,
    (v) =>
      (v[0] as string)
        .split(sep)
        .filter(Boolean)
        .slice(0, v[1] === undefined || toNumber(v[1]) <= 0 ? undefined : toNumber(v[1])),
    1,
    2
  )

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  lscr: '\u{1d4c1}',
  iscr: '\u{1d4be}',
  cscr: '\u{1d4b8}',
  kscr: '\u{1d4c0}',
  uscr: '\u{1d4ca}',
  sscr: '\u{1d4c8}',
  nGt: '≫⃒',
  nLt: '≪⃒',
}
const decodeHtml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? m
    const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))
    // A code outside Unicode (or a surrogate) stays literal.
    return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : m
  })

/**
 * extractTextFromHTML: a port of ClickHouse's tokenizer (src/Functions/extractTextFromHTML.cpp).
 * Comments and script/style elements are dropped, CDATA is copied verbatim, other tags are
 * skipped, and text whitespace is collapsed, with a space inserted between adjacent text runs.
 */
const htmlWs = ' \t\n\r\f\v'
const isHtmlWs = (c: string) => htmlWs.includes(c)

interface HtmlState {
  i: number
  out: string
}
/** The server requires the prefix to fit strictly inside the input (one byte of slack). */
const htmlHas = (s: string, i: number, end: number, prefix: string) => i + prefix.length < end && s.startsWith(prefix, i)

function htmlComment(s: string, st: HtmlState, end: number): boolean {
  if (!htmlHas(s, st.i, end, '<!--')) return false
  st.i += 4
  while (true) {
    const gt = s.indexOf('>', st.i)
    if (gt < 0 || gt >= end) break
    if (gt > st.i + 2 && s[gt - 1] === '-' && s[gt - 2] === '-') {
      st.i = gt + 1
      break
    }
    st.i = gt + 1
  }
  return true
}

function htmlCdata(s: string, st: HtmlState, end: number, copy: boolean): boolean {
  if (!htmlHas(s, st.i, end, '<![CDATA[')) return false
  st.i += 9
  let gt = st.i
  while (true) {
    gt = s.indexOf('>', gt)
    if (gt < 0 || gt >= end) break
    if (s[gt - 1] === ']' && s[gt - 2] === ']') {
      if (copy) st.out += s.slice(st.i, gt - 2)
      st.i = gt + 1
      break
    }
    gt++
  }
  return true
}

/** Skip a script/style element with its content; CDATA inside it hides closing tags. */
function htmlSkipElement(s: string, st: HtmlState, end: number, tag: string): boolean {
  const old = st.i
  if (!(st.i < end && s[st.i] === '<')) return false
  st.i++
  if (!htmlHas(s, st.i, end, tag)) {
    st.i = old
    return false
  }
  st.i += tag.length
  if (st.i >= end) return false
  if (!(isHtmlWs(s[st.i] as string) || s[st.i] === '>')) {
    st.i = old
    return false
  }
  const gt = s.indexOf('>', st.i)
  if (gt < 0 || gt >= end) return false
  st.i = gt + 1
  while (true) {
    const lt = s.indexOf('<', st.i)
    st.i = lt < 0 ? end : lt
    if (st.i + 1 >= end) break
    st.i++
    if (s[st.i] === '!') {
      st.i--
      if (htmlCdata(s, st, end, false)) continue
      st.i++
    }
    if (s[st.i] !== '/') continue
    st.i++
    if (htmlHas(s, st.i, end, tag)) {
      st.i += tag.length
      while (st.i < end && isHtmlWs(s[st.i] as string)) st.i++
      if (st.i >= end) break
      if (s[st.i] === '>') {
        st.i++
        break
      }
    }
  }
  return true
}

function htmlSkipTag(s: string, st: HtmlState, end: number): boolean {
  if (st.i < end && s[st.i] === '<') {
    const gt = s.indexOf('>', st.i)
    st.i = gt < 0 ? end : gt
    if (st.i < end) st.i++
    return true
  }
  return false
}

function htmlCopyText(s: string, st: HtmlState, end: number, needsWhitespace: boolean): void {
  while (st.i < end && isHtmlWs(s[st.i] as string)) st.i++
  const found = s.indexOf('<', st.i)
  const lt = found < 0 ? end : found
  if (needsWhitespace && st.i < lt) st.out += ' '
  while (true) {
    let ws = st.i
    while (ws < lt && !isHtmlWs(s[ws] as string)) ws++
    st.out += s.slice(st.i, ws)
    st.i = ws
    while (st.i < lt && isHtmlWs(s[st.i] as string)) st.i++
    if (st.i < lt) st.out += ' '
    else break
  }
  st.i = lt
}

function extractHtml(s: string): string {
  const end = s.length
  const st: HtmlState = { i: 0, out: '' }
  while (st.i < end) {
    const needsWhitespace = st.out.length > 0 && st.out[st.out.length - 1] !== ' '
    htmlCopyText(s, st, end, needsWhitespace)
    htmlComment(s, st, end) ||
      htmlCdata(s, st, end, true) ||
      htmlSkipElement(s, st, end, 'script') ||
      htmlSkipElement(s, st, end, 'style') ||
      htmlSkipTag(s, st, end)
  }
  return st.out
}

const elem = (x: Arg) => inner(bare(x.type))
const illegal = (name: string, i: number, t: CHType) => new CHError(43, `Illegal type ${typeToString(t)} of argument #${i + 1} of function ${name}`)

type Ring = [number, number][]
const ringOf = (r: unknown): Ring => (r as unknown[][]).map((p) => [toNumber(p[0]), toNumber(p[1])])
/** 0 outside, 1 inside, 2 on the edge: ray casting with an edge test first. */
function locate(x: number, y: number, r: Ring): number {
  let inside = false
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i] as [number, number]
    const [xj, yj] = r[j] as [number, number]
    if ((xj - xi) * (y - yi) === (yj - yi) * (x - xi) && x >= Math.min(xi, xj) && x <= Math.max(xi, xj) && y >= Math.min(yi, yj) && y <= Math.max(yi, yj))
      return 2
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside ? 1 : 0
}

/** Nesting of a polygon argument by its values: 1 ring, 2 polygon, 3 multipolygon. */
const polyDepth = (x: unknown): number => {
  let d = 0
  let v = x
  while (Array.isArray(v) && v.length) {
    d++
    v = v[0]
  }
  return Math.max(d - 1, 0)
}

/** The server rejects self-intersecting rings with BAD_ARGUMENTS. */
function assertSimple(r: Ring): void {
  const n = r.length
  const orient = (a: [number, number], b: [number, number], c: [number, number]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
  const edge = (i: number) => [r[i] as [number, number], r[(i + 1) % n] as [number, number]] as const
  const crosses = (a: [number, number], b: [number, number], c: [number, number], d: [number, number]) => {
    const d1 = orient(c, d, a)
    const d2 = orient(c, d, b)
    const d3 = orient(a, b, c)
    const d4 = orient(a, b, d)
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  }
  for (let i = 0; i < n; i++) {
    const [a, b] = edge(i)
    if (a[0] === b[0] && a[1] === b[1]) continue
    for (let j = i + 1; j < n; j++) {
      if (j === (i + 1) % n || (j + 1) % n === i) continue
      const [c, d] = edge(j)
      if (crosses(a, b, c, d)) throw new CHError(36, 'Polygon is not simple')
    }
  }
}

/** LineString and Ring are named aliases of a point array; keeping base Array keeps values arrays. */
const POINT_TYPE = T('Tuple(Float64, Float64)')
const RING_TYPE: CHType = { base: 'Array', args: [POINT_TYPE], name: 'Ring' }
const LINESTRING_TYPE: CHType = { base: 'Array', args: [POINT_TYPE], name: 'LineString' }

/** The text between the outer parentheses of `KIND(...)`. */
function wktBody(s: string, kind: string): string {
  const m = new RegExp(`^\\s*${kind}\\s*\\(([\\s\\S]*)\\)\\s*$`, 'i').exec(s)
  if (!m) throw new CHError(36, `Cannot parse WKT: ${s}`)
  return m[1] as string
}

/** `1 1, 2 2` → [[1, 1], [2, 2]]. */
const wktPoints = (body: string): [number, number][] =>
  body
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const n = p.split(/\s+/).map(Number)
      if (n.length < 2 || n.some(Number.isNaN)) throw new CHError(36, `Cannot parse WKT point: ${p}`)
      return [n[0] as number, n[1] as number]
    })

const parseWktLineString = (s: string) => wktPoints(wktBody(s, 'LINESTRING'))

/** The first ring of a POLYGON (or of a MULTIPOLYGON's first polygon). */
function parseWktRing(s: string): [number, number][] {
  let body = wktBody(s, 'POLYGON').trim()
  while (body.startsWith('(')) {
    let depth = 0
    let end = -1
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '(') depth++
      else if (body[i] === ')' && --depth === 0) {
        end = i
        break
      }
    }
    body = body.slice(1, end)
  }
  return wktPoints(body)
}

const wktPair = (p: [number, number]) => `${p[0]} ${p[1]}`

/** wkt: the WKT text of a point, ring, line string, polygon or multipolygon. */
function wktOf(v: unknown, t: CHType): string {
  const b = bare(t)
  const ring = (r: unknown) => `(${(r as [number, number][]).map(wktPair).join(',')})`
  if (b.name === 'LineString') return `LINESTRING(${(v as [number, number][]).map(wktPair).join(',')})`
  if (b.name === 'Ring') return `POLYGON(${ring(v)})`
  if (isTuple(b)) {
    const p = v as [number, number]
    return `POINT(${wktPair(p)})`
  }
  if (isArray(b)) {
    const el = inner(b)
    if (isArray(el)) return `POLYGON(${(v as unknown[][]).map(ring).join(',')})`
    return `POLYGON(${ring(v)})`
  }
  throw new CHError(43, `Illegal type ${typeToString(t)} of argument of function wkt`)
}

/** arrayROCAUC and arrayAUCPR: walk the scores from the highest, ties as one step; ROC sums trapezoids, PR weights precision by the recall gained. */ function auc(
  name: string,
  roc: boolean,
  max?: number
): ScalarDef {
  const at = roc ? 3 : 2
  return def(
    name,
    'aa',
    (a, env) => {
      // The scale argument of arrayAUC arrived in 25.8.
      if (name === 'arrayAUC' && a.length > 2 && env && Number.parseInt(env.version, 10) < 25)
        throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      a.slice(0, 2).forEach((x, i) => {
        const e = elem(x)
        // The server wants native numbers: a Nullable element is rejected.
        if (hasNullable(e) || (!isNumber(e) && !e.base.startsWith('Enum'))) throw illegal(name, i, x.type)
      })
      if (roc && a[2] && (!a[2].konst || bare(a[2].type).base !== 'Bool')) throw illegal(name, 2, a[2].type)
      if (a[at] && (!isArray(a[at].type) || !/^U?Int/.test(elem(a[at]).base))) throw illegal(name, at, a[at].type)
      return F64
    },
    (v, a) => {
      const s = v[0] as number[]
      const l = v[1] as unknown[]
      if (s.length !== l.length) throw new CHError(36, `Sizes of arrays do not match in function ${name}`)
      const off = v[at] as number[] | undefined
      if (off && (off.length !== at + 1 || off.some((x) => x < 0))) throw new CHError(36, `Invalid partial offsets for function ${name}`)
      const en = elem(a[1] as Arg).base.startsWith('Enum') ? enumValues(elem(a[1] as Arg)) : null
      // Enum labels may arrive as their name or as the underlying number.
      const pos = (x: unknown) => (en && typeof x === 'string' ? (en.get(x) as number) : Number(x)) > 0
      const by = s.map((_, i) => i).sort((i, j) => (s[j] as number) - (s[i] as number))
      const P = l.filter(pos).length
      let tp = 0
      let fp = 0
      let area = 0
      for (let k = 0; k < by.length; ) {
        const [ptp, pfp] = [tp, fp]
        const score = s[by[k] as number]
        while (k < by.length && s[by[k] as number] === score) pos(l[by[k++] as number]) ? tp++ : fp++
        area += roc ? ((fp - pfp) * (tp + ptp)) / 2 : ((tp - ptp) / P) * (tp / (tp + fp))
      }
      if (!roc) return P ? area : 0
      return v[2] === false || v[2] === 0 ? area : area / (P * (l.length - P))
    },
    2,
    max ?? at + 1
  )
}

/** Empty value for a type, used to pad arrayResize. */
const zero = (t: CHType): unknown => {
  const b = stripLC(t)
  return b.base === 'Nullable' ? null : isStringType(b) ? '' : isArray(b) ? [] : 0
}

const UNIT: Record<string, string> = Object.fromEntries(
  'year yyyy yy|quarter qq q|month mm m|week wk ww|dayofyear dy y|day dd d|weekday dw w|hour hh|minute mi n|second ss s'.split('|').flatMap((g) => {
    const [c, ...al] = g.split(' ')
    return [c, ...al].map((x) => [x, c])
  })
)
const WEEKDAYS = 'Monday Tuesday Wednesday Thursday Friday Saturday Sunday'.split(' ')

/** toWeek of a time value in a week mode; the date functions own the calendar rules. */
const weekIn = (v: unknown, a: Arg[], mode: number, tz: unknown, env: Env) =>
  DATES_FUNCTIONS.toWeek?.run(
    [v, mode, tz],
    [a[0] as Arg, { type: T('UInt8'), konst: true, value: mode }, { type: S, konst: true, value: tz }],
    T('UInt8'),
    env
  ) as number

/** addMicroseconds and addMilliseconds: a DateTime64 with at least min digits; values are float seconds. */
const addFraction = (name: string, unit: number, min: number) =>
  def(
    name,
    'Tns',
    (a, env) => {
      const t = (a[0] as Arg).type
      // 24.1 added string arguments.
      if (isStringType(t) && Number.parseInt(env?.version ?? '', 10) < 24) throw new CHError(43, `Illegal type String of argument #1 of function ${name}`)
      const tz = (a[2]?.value as string) ?? typeTimezone(t)
      return T(`DateTime64(${Math.max(bare(t).base === 'DateTime64' ? dt64Precision(t) : 0, min)}${tz ? `, '${tz}'` : ''})`)
    },
    (v, a, r, env) => {
      const t = (a[0] as Arg).type
      const p = dt64Precision(r)
      const tz = (v[2] as string) ?? typeTimezone(t) ?? env.tz
      const ticks = timeTicks(v[0], t, p, tz, Number.parseInt(env.version, 10), env.now)
      const n = typeof v[1] === 'bigint' ? v[1] : Math.trunc(toNumber(v[1]))
      return new DateTime64Value(ticks + BigInt(n) * BigInt(Math.round(unit * 10 ** p)), p)
    },
    2,
    3
  )

/** std::tolower in the C locale: only ASCII letters change. */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** A JSON number that remembers its literal text, so a 64-bit integer is not rounded through a JS double. */
class JsonNumber {
  constructor(
    readonly raw: string,
    readonly value: number
  ) {}
}

/** JSON.parse that keeps numbers as JsonNumber (same accepted input). */
function parseJsonExact(text: string): unknown {
  let i = 0
  const ws = () => {
    while (i < text.length && /\s/.test(text[i] as string)) i++
  }
  const parseString = (): string => {
    const start = i
    i++
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    if (i >= text.length) throw new Error('bad JSON')
    i++
    return JSON.parse(text.slice(start, i)) as string
  }
  const parse = (): unknown => {
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const o: Record<string, unknown> = {}
      ws()
      if (text[i] === '}') {
        i++
        return o
      }
      for (;;) {
        ws()
        const k = parseString()
        ws()
        if (text[i] !== ':') throw new Error('bad JSON')
        i++
        o[k] = parse()
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === '}') {
          i++
          return o
        }
        throw new Error('bad JSON')
      }
    }
    if (c === '[') {
      i++
      const out: unknown[] = []
      ws()
      if (text[i] === ']') {
        i++
        return out
      }
      for (;;) {
        out.push(parse())
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === ']') {
          i++
          return out
        }
        throw new Error('bad JSON')
      }
    }
    if (c === '"') return parseString()
    for (const [lit, val] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const)
      if (text.startsWith(lit, i)) {
        i += lit.length
        return val
      }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i))
    if (!m) throw new Error('bad JSON')
    i += m[0].length
    return new JsonNumber(m[0], Number(m[0]))
  }
  const x = parse()
  ws()
  if (i !== text.length) throw new Error('bad JSON')
  return x
}

/** jsonAt over parseJsonExact. */
function jsonAtExact(text: string, path: unknown[], ci = false): unknown {
  let x: unknown
  try {
    x = parseJsonExact(text)
  } catch {
    return undefined
  }
  for (const p of path) {
    if (x instanceof JsonNumber) return undefined
    if (Array.isArray(x) && typeof p === 'number') x = x[p > 0 ? p - 1 : x.length + p]
    else if (x && typeof x === 'object' && typeof p === 'string') {
      const k = ci ? Object.keys(x).find((o) => asciiLower(o) === asciiLower(p)) : p
      x = k === undefined ? undefined : (x as Record<string, unknown>)[k]
    } else return undefined
  }
  return x
}

/** The JSON text of a value read by parseJsonExact: numbers are written as the server writes them. */
function jsonExactText(x: unknown): string {
  if (x instanceof JsonNumber) {
    // Integers beyond the safe range keep their literal; everything else prints its double.
    return /^-?\d+$/.test(x.raw) && !Number.isSafeInteger(x.value) ? x.raw : String(x.value)
  }
  if (Array.isArray(x)) return `[${x.map(jsonExactText).join(',')}]`
  if (x && typeof x === 'object')
    return `{${Object.entries(x)
      .map(([k, v]) => `${JSON.stringify(k)}:${jsonExactText(v)}`)
      .join(',')}}`
  return JSON.stringify(x)
}

/** A JSON path: numbers index arrays from 1 (negative from the end), strings pick object keys (in any case when ci). */
function jsonAt(text: string, path: unknown[], ci = false): unknown {
  let x: unknown
  try {
    x = JSON.parse(text)
  } catch {
    return undefined
  }
  for (const p of path) {
    if (Array.isArray(x) && typeof p === 'number') x = x[p > 0 ? p - 1 : x.length + p]
    else if (x && typeof x === 'object' && typeof p === 'string') {
      const k = ci ? Object.keys(x).find((o) => asciiLower(o) === asciiLower(p)) : p
      x = k === undefined ? undefined : (x as Record<string, unknown>)[k]
    } else return undefined
  }
  return x
}

/** A JSON number, boolean or numeric string as a number; undefined for anything else. */
const jsonNum = (x: unknown): number | undefined =>
  typeof x === 'number'
    ? x
    : typeof x === 'boolean'
      ? Number(x)
      : typeof x === 'string' && /^\s*-?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/.test(x)
        ? Number(x)
        : undefined

/** JSONExtract's conversion of a parsed value (undefined when missing) to a type; undefined when it does not convert (NULL, else the type's empty value). */
function jsonTo(x: unknown, t: CHType): unknown {
  const b = stripLC(t)
  const base = b.base
  if (base === 'Nullable') return x === undefined || x === null ? null : (jsonTo(x, inner(b)) ?? null)
  if (base === 'Variant') {
    const alt = variantMatch(x, b)
    return alt ? jsonTo(x instanceof VariantValue ? x.value : x, alt) : undefined
  }
  if (isNumber(b) || base === 'Bool') {
    const n = jsonNum(x)
    if (base === 'Bool') return n !== undefined && n !== 0
    if (n === undefined) return undefined
    if (base.startsWith('Float')) return base === 'Float32' ? Math.fround(n) : n
    const lim = 2 ** ((INT_BITS[base] as number) - (isUnsigned(b) ? 0 : 1))
    const r = Math.trunc(n)
    return r >= (isUnsigned(b) ? 0 : -lim) && r < lim ? r : undefined
  }
  if (isStringType(b)) {
    const s = typeof x === 'string' ? x : x === undefined || x === null ? '' : jsonExactText(x)
    if (base !== 'FixedString') return s
    const n = Number((b.args[0] as { lit: string }).lit)
    return s.length > n ? '\0'.repeat(n) : s.padEnd(n, '\0')
  }
  const fit = (e: unknown, et: CHType) => jsonTo(e, et) ?? zero(et)
  if (isArray(b)) return Array.isArray(x) ? x.map((e) => fit(e, inner(b))) : []
  if (isTuple(b))
    return tupleElements(b).map((e, i) =>
      fit(Array.isArray(x) ? x[i] : x && typeof x === 'object' ? (x as Record<string, unknown>)[e.name ?? ''] : undefined, e.type)
    )
  if (base === 'Map') return new Map(x && typeof x === 'object' && !Array.isArray(x) ? Object.entries(x).map(([k, e]) => [k, fit(e, inner(b, 1))]) : [])
  if (base === 'Date' || base === 'DateTime') return typeof x === 'string' ? ((base === 'Date' ? parseDate(x) : parseDateTime(x)) ?? undefined) : undefined
  return undefined
}

/** JSONExtractKeysAndValues' conversion: like jsonTo, but an entry is dropped when the value does not fit the target type. */
function kvTo(x: unknown, t: CHType): unknown {
  const b = stripLC(t)
  if (b.base === 'Nullable') return x === null ? null : x === undefined ? undefined : kvTo(x, inner(b))
  if (x === undefined || x === null) return undefined
  if (b.base === 'Bool') return typeof x === 'boolean' ? x : undefined
  if ((isArray(b) || isTuple(b)) && !Array.isArray(x)) return undefined
  if (b.base === 'Map' && (!x || typeof x !== 'object' || Array.isArray(x))) return undefined
  return jsonTo(x, t)
}

/** RFC 7386-style merge of two JSON objects; unlike the RFC, a null patch value is kept, not removed. */
function mergeJson(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const base = target && typeof target === 'object' && !Array.isArray(target) ? (target as Record<string, unknown>) : {}
  const out: Record<string, unknown> = { ...base }
  for (const [k, pv] of Object.entries(patch as Record<string, unknown>))
    out[k] = pv && typeof pv === 'object' && !Array.isArray(pv) ? mergeJson(out[k], pv) : pv
  return out
}

/** JSONMergePatch(target, patch...): every argument must be a JSON object; patches are applied left to right. */
const mergePatch = (name: string): ScalarDef =>
  def(
    name,
    's',
    (a, env) => {
      // No argument is UNSUPPORTED_METHOD before 26, an arity error in 26.
      if (!a.length) {
        if (Number.parseInt(env?.version ?? '', 10) < 26) throw new CHError(35, `Unsupported method for function ${name}`)
        throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0`)
      }
      return S
    },
    (v) => {
      const parse = (text: string) => {
        let x: unknown
        try {
          x = JSON.parse(text)
        } catch {
          x = undefined
        }
        if (!x || typeof x !== 'object' || Array.isArray(x)) throw new CHError(36, 'Wrong JSON string to merge. Expected JSON object')
        return x
      }
      return JSON.stringify((v.map((text) => parse(text as string)) as unknown[]).reduce((acc, x) => mergeJson(acc, x)))
    },
    0,
    99
  )

/** Matches of a SQL/JSON path ($.a, $['a'], $[0], $[*], $.*) in a parsed document. */
function jsonPathMatches(root: unknown, path: string): unknown[] {
  if (!path.startsWith('$')) return []
  let cur: unknown[] = [root]
  let i = 1
  const step = (f: (x: unknown) => unknown[]) => {
    cur = cur.flatMap(f)
  }
  const key = (k: string) => (x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) && Object.hasOwn(x, k) ? [(x as Record<string, unknown>)[k]] : [])
  while (i < path.length) {
    const rest = path.slice(i)
    const m = /^\.([A-Za-z_][A-Za-z0-9_]*)/.exec(rest) ?? /^\[\s*'((?:[^'\\]|\\.)*)'\s*\]/.exec(rest) ?? /^\[\s*"((?:[^"\\]|\\.)*)"\s*\]/.exec(rest)
    if (m) {
      i += m[0].length
      step(key(m[1] as string))
      continue
    }
    const idx = /^\[\s*(-?\d+)\s*\]/.exec(rest)
    if (idx) {
      i += idx[0].length
      const n = Number(idx[1])
      step((x) => (Array.isArray(x) && x[n] !== undefined ? [x[n]] : []))
      continue
    }
    const star = /^\[\s*\*\s*\]/.exec(rest) ?? /^\.\*/.exec(rest)
    if (star) {
      i += star[0].length
      step((x) => (Array.isArray(x) ? x : x && typeof x === 'object' ? Object.values(x) : []))
      continue
    }
    break
  }
  return cur
}

/** SQL/JSON functions: JSON_QUERY returns the matched JSON text as an array, JSON_VALUE the first value, JSON_EXISTS 0/1. */
const sqlJson = (name: string, kind: 'query' | 'value' | 'exists'): ScalarDef =>
  def(
    name,
    's',
    (a, env) => {
      if (!a.length) throw new CHError(35, `Unsupported method for function ${name}`)
      // The PASSING arguments arrived in 24.
      if (a.length > 2 && Number.parseInt(env?.version ?? '', 10) < 24) throw new CHError(36, `PASSING arguments are not supported in function ${name}`)
      return kind === 'exists' ? T('UInt8') : S
    },
    (v) => {
      let root: unknown
      try {
        root = JSON.parse(String(v[0]))
      } catch {
        return kind === 'exists' ? 0 : ''
      }
      const matches = jsonPathMatches(root, String(v[1]))
      if (kind === 'exists') return matches.length ? 1 : 0
      if (kind === 'value') {
        const x = matches[0]
        return x === undefined ? '' : typeof x === 'string' ? x : JSON.stringify(x)
      }
      return matches.length ? `[${matches.map((x) => JSON.stringify(x)).join(',')}]` : ''
    },
    0,
    99
  )

/** JSONExtract(json, path..., 'Type'). */
/** A JSON path argument must be a string or an integer; a Nullable inside LowCardinality is not.
 *  Path arguments are a[from..to) (the last argument of JSONExtract is a type name). */
export const checkPaths = (name: string, a: Arg[], from: number, to: number) => {
  for (let i = from; i < to; i++) {
    const t = (a[i] as Arg).type
    if (isLowCardinality(t) && hasNullable(t))
      throw new CHError(
        43,
        `The argument ${i + 1} of function ${name} should be a string specifying key or an integer specifying index, illegal type: ${typeToString(inner(t))}`
      )
  }
}

/** Whether a type contains a given base anywhere (a named tuple element counts). */
const containsBase = (t: CHType, base: string): boolean =>
  t.base === base || (t.args ?? []).some((x) => containsBase(x && typeof x === 'object' && 'type' in x ? (x as { type: CHType }).type : (x as CHType), base))

const jsonExtract = (name: string, ci: boolean): ScalarDef => {
  const typeOf = (a: Arg[], env?: Env) => {
    const last = a[a.length - 1] as Arg
    if (!last.konst || !isStringType(last.type)) throw illegal(name, a.length - 1, last.type)
    checkPaths(name, a, 1, a.length - 1)
    const t = T(String(last.value))
    // Variant arrived in 24.1: before that the type name is unknown.
    if (env && Number.parseInt(env.version, 10) < 24 && containsBase(t, 'Variant')) throw new CHError(50, 'Unknown data type family: Variant')
    return t
  }
  return {
    ...def(
      name,
      's',
      typeOf,
      (v, a, _r, env) => {
        const t = typeOf(a, env)
        // A string target keeps the exact text of a 64-bit integer, which a JS double would round.
        const x = isStringType(t) ? jsonAtExact(v[0] as string, v.slice(1, -1), ci) : jsonAt(v[0] as string, v.slice(1, -1), ci)
        return jsonTo(x, t) ?? zero(t)
      },
      2,
      99
    ),
    strictNullable: true,
    seesNullable: true,
  }
}

/** The JSONExtract* family: [name suffix, result type, conversion of the extracted value]. */
const JSON_KINDS: [string, CHType, (x: unknown) => unknown][] = [
  ['String', S, (x) => (typeof x === 'string' ? x : x === undefined || x === null ? '' : JSON.stringify(x))],
  ['Int', T('Int64'), (x) => Math.trunc(jsonNum(x) ?? 0)],
  ['UInt', T('UInt64'), (x) => Math.max(0, Math.trunc(jsonNum(x) ?? 0))],
  ['Float', F64, (x) => jsonNum(x) ?? 0],
  ['Bool', T('UInt8'), (x) => (typeof x === 'boolean' ? Number(x) : typeof x === 'number' && Number.isInteger(x) && x !== 0 ? 1 : 0)],
  ['Raw', S, (x) => (x === undefined ? '' : JSON.stringify(x))],
  ['ArrayRaw', AS, (x) => (Array.isArray(x) ? x.map((e) => JSON.stringify(e)) : [])],
  ['Keys', AS, (x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x) : [])],
  [
    'KeysAndValuesRaw',
    T('Array(Tuple(String, String))'),
    (x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.entries(x).map(([k, e]) => [k, JSON.stringify(e)]) : []),
  ],
]
/** The kinds whose plain spelling is defined next to the other JSON functions in functions.ts. */
const JSON_PLAIN = new Set(['String', 'Int', 'UInt', 'Float', 'Bool', 'Raw'])
const jsonFamily = () => ({
  ...Object.fromEntries(
    JSON_KINDS.flatMap(([kind, ret, conv]) =>
      [false, true]
        .filter((ci) => ci || !JSON_PLAIN.has(kind))
        .map((ci) => {
          const name = `JSONExtract${kind}${ci ? 'CaseInsensitive' : ''}`
          const d = def(
            name,
            's',
            (a: Arg[]) => {
              checkPaths(name, a, 1, a.length)
              return ret
            },
            (v) => conv(jsonAt(v[0] as string, v.slice(1), ci)),
            1,
            99
          )
          return [name, { ...d, strictNullable: true, seesNullable: true }]
        })
    )
  ),
  JSONExtractKeysAndValues: {
    args: [1, 99] as [number, number],
    strictNullable: true,
    seesNullable: true,
    ret: (a: Arg[], env?: Env) => {
      const last = a[a.length - 1] as Arg
      if (!last.konst || !isStringType(last.type))
        throw new CHError(44, "The last argument of function JSONExtractKeysAndValues should be a constant string specifying the values' data type")
      checkPaths('JSONExtractKeysAndValues', a, 1, a.length - 1)
      let t: CHType
      try {
        t = T(String(last.value))
      } catch {
        throw new CHError(50, `Unknown data type family: ${String(last.value)}`)
      }
      if (env && Number.parseInt(env.version, 10) < 24 && containsBase(t, 'Variant')) throw new CHError(50, 'Unknown data type family: Variant')
      return T(`Array(Tuple(String, ${typeToString(t)}))`)
    },
    run: (v: unknown[], a: Arg[]) => {
      const obj = jsonAt(v[0] as string, v.slice(1, -1))
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return []
      const t = T(String((a[a.length - 1] as Arg).value))
      return Object.entries(obj)
        .map(([k, x]) => [k, kvTo(x, t)])
        .filter(([, x]) => x !== undefined)
    },
  },
})

const GEOHASH = '0123456789bcdefghjkmnpqrstuvwxyz'
/** Longitude and latitude bit counts of a geohash with p characters (longitude takes the first bit). */
const geoBits = (p: number) => [Math.ceil((5 * p) / 2), Math.floor((5 * p) / 2)] as const
/** The geohash of the cell at integer position (ix, iy) of the p-character grid. */
function geoCell(ix: number, iy: number, p: number): string {
  const [lonBits, latBits] = geoBits(p)
  let s = ''
  for (let c = 0; c < p; c++) {
    let n = 0
    for (let i = c * 5; i < c * 5 + 5; i++)
      n = n * 2 + (i % 2 ? Math.floor(iy / 2 ** (latBits - 1 - (i - 1) / 2)) % 2 : Math.floor(ix / 2 ** (lonBits - 1 - i / 2)) % 2)
    s += GEOHASH[n]
  }
  return s
}
/** Grid position of a coordinate within [-range, range]. */
const geoIndex = (x: number, range: number, bits: number) => Math.min(Math.max(Math.floor(((x + range) / (2 * range)) * 2 ** bits), 0), 2 ** bits - 1)
const geoPrecision = (p: unknown) => (p === undefined || !toNumber(p) || toNumber(p) > 12 ? 12 : toNumber(p))
const needFloat64 = (name: string, a: Arg[], n: number) =>
  a.slice(0, n).forEach((x, i) => {
    if (!isNothing(x.type) && bare(x.type).base !== 'Float64') throw illegal(name, i, x.type)
  })

/** parseDateTime64BestEffort[US][OrNull|OrZero](text, scale = 3, tz): the DateTime version finds the second, the fraction is read here (cut, not rounded). */
const bestEffort64 = (us: boolean, orElse: string): ScalarDef => {
  const name = `parseDateTime64BestEffort${us ? 'US' : ''}${orElse}`
  const best = DATES_FUNCTIONS[`parseDateTimeBestEffort${us ? 'US' : ''}OrNull`] as ScalarDef
  return {
    ret: (a) => {
      if (!a.length || a.length > 3) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      if (!isStringType((a[0] as Arg).type)) throw illegal(name, 0, (a[0] as Arg).type)
      const [, scale, zone] = a
      // The server checks constness of the optional arguments before their types.
      for (const x of [scale, zone]) if (x && !x.konst) throw new CHError(44, `Argument of function ${name} must be constant`)
      if (scale && !isInt(scale.type)) throw illegal(name, 1, scale.type)
      if (zone && !isStringType(zone.type)) throw illegal(name, 2, zone.type)
      try {
        if (zone) tzOffset(0, String(zone.value))
      } catch {
        throw new CHError(36, `Unknown time zone ${zone?.value}`)
      }
      const t = T(`DateTime64(${scale?.value ?? 3}${zone ? `, '${zone.value}'` : ''})`)
      return orElse === 'OrNull' ? T(`Nullable(${typeToString(t)})`) : t
    },
    run: (v, a, r, env) => {
      const text = v[0] as string
      const p = dt64Precision(r)
      const tz = (a[2]?.value as string) ?? env.tz
      const fail = () => {
        if (orElse) return orElse === 'OrNull' ? null : 0
        throw new CHError(6, `Cannot parse DateTime: ${text}`)
      }
      // The fraction is cut, not rounded, to the requested scale.
      const fraction = (frac: string) => Number(frac.slice(0, p).padEnd(p, '0')) / 10 ** p
      // A Unix time with a fractional part: 23.x/24.x reject it, later versions cut it to the scale.
      const dotted = /^(\d{9,10})\.(\d+)$/.exec(text)
      if (dotted) {
        if (Number.parseInt(env.version, 10) < 25 || (dotted[2] as string).length > 19) return fail()
        return Number(dotted[1]) + fraction(dotted[2] as string)
      }
      // A long all-digit value is a Unix time with a fraction.
      const unix = /^(\d{10})(\d+)$/.exec(text)
      const secs = unix
        ? Number(unix[1])
        : (best.run([text, tz], [a[0] as Arg, { type: S, konst: true, value: tz }], T('Nullable(DateTime)'), env) as number | null)
      if (secs === null) {
        if (orElse) return orElse === 'OrNull' ? null : 0
        throw new CHError(41, `Cannot read DateTime: unexpected '${text}'`)
      }
      const frac = unix?.[2] ?? /:\d\d[.,](\d+)/.exec(text)?.[1] ?? ''
      // The fraction is read as a 64-bit integer, so at most 19 digits fit.
      if (frac.length > 19) return fail()
      return secs + fraction(frac)
    },
  }
}

/** colorSRGBToOKLCH and colorOKLCHToSRGB: the Oklab matrices with a plain power-law gamma (default 2.2) on 0..255 channels. */
const OKLCH = T('Tuple(Float64, Float64, Float64)')
const LMS = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
]
const LAB = [
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.45059370996],
  [0.0259040371, 0.7827717662, -0.808675766],
]
const UNLAB = [
  [1, 0.3963377774, 0.2158037573],
  [1, -0.1055613458, -0.0638541728],
  [1, -0.0894841775, -1.291485548],
]
const UNLMS = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.707614701],
]
const mul = (m: number[][], x: number[]) =>
  m.map((r) => (r[0] as number) * (x[0] as number) + (r[1] as number) * (x[1] as number) + (r[2] as number) * (x[2] as number))
const colour = (name: string, toLch: boolean): ScalarDef =>
  def(
    name,
    '..',
    (a) => {
      const t = (a[0] as Arg).type
      if (!isNothing(t) && (!isTuple(t) || tupleElements(bare(t)).length !== 3 || !tupleElements(bare(t)).every((e) => isNumber(e.type))))
        throw illegal(name, 0, t)
      if (a[1] && !isNumber(a[1].type)) throw illegal(name, 1, a[1].type)
      return OKLCH
    },
    (v) => {
      const x = (v[0] as unknown[]).map(toNumber)
      const g = v[1] === undefined ? 2.2 : toNumber(v[1])
      if (!toLch) {
        const [l, c, h] = x as [number, number, number]
        const hue = h * 0.01745329251
        const lms = mul(UNLAB, [l, c * Math.cos(hue), c * Math.sin(hue)]).map((e) => e * e * e)
        // A zero gamma falls back to a tiny one, so 1 / gamma stays finite.
        const gamma = g === 0 ? 1e-6 : g
        return mul(UNLMS, lms).map((e) => Math.min(Math.max(e, 0), 1) ** (1 / gamma) * 255)
      }
      const [L, a, b] = mul(
        LAB,
        mul(
          LMS,
          x.map((e) => (e / 255) ** g)
        ).map(Math.cbrt)
      ) as [number, number, number]
      const c = Math.hypot(a, b)
      // A grey (or NaN) has no chroma and no hue.
      return c > 1e-6 ? [L, c, (Math.atan2(b, a) * 57.2957795131 + 360) % 360] : [L, 0, 0]
    },
    1,
    2
  )

/** getTypeSerializationStreams: the stream names of a type; a constant String argument names the type. */
function streams(t: CHType, path: string[] = [], major = 999): string[] {
  const b = stripLC(t)
  const at = (...p: string[]) => `{${[...path, ...p].join(', ')}}`
  const deeper = (x: CHType, ...p: string[]) => streams(x, [...path, ...p], major)
  // 23.x still prints the tuple delimiter setting in the stream name.
  const el = (name: string) => (major < 24 ? `TupleElement(${name}, escape_tuple_delimiter = true)` : `TupleElement(${name})`)
  if (t.base === 'LowCardinality') return [at(major < 25 ? 'DictionaryKeys, Regular' : 'DictionaryKeys'), at('DictionaryIndexes')]
  if (b.base === 'Nullable') return [at('NullMap'), ...deeper(inner(b), 'NullableElements')]
  if (isArray(b)) return [at('ArraySizes'), ...deeper(inner(b), 'ArrayElements')]
  if (b.base === 'Map') return [at('ArraySizes'), ...deeper(inner(b, 0), 'ArrayElements', el('keys')), ...deeper(inner(b, 1), 'ArrayElements', el('values'))]
  if (isTuple(b)) return tupleElements(b).flatMap((e, i) => deeper(e.type, el(e.name ?? String(i + 1))))
  // 26.x added the InlinedStringSizes stream for String.
  return [...(b.base === 'String' && major >= 26 ? [at('InlinedStringSizes()')] : []), at('Regular')]
}

const M64 = (1n << 64n) - 1n
const rotl64 = (x: bigint, b: bigint) => ((x << b) | (x >> (64n - b))) & M64

/** SipHash-2-4 round on the four 64-bit state words, as ClickHouse's SipHash::round. */
function sipRound(s: bigint[]): void {
  s[0] = (s[0]! + s[1]!) & M64
  s[1] = rotl64(s[1]!, 13n) ^ s[0]!
  s[0] = rotl64(s[0]!, 32n)
  s[2] = (s[2]! + s[3]!) & M64
  s[3] = rotl64(s[3]!, 16n) ^ s[2]!
  s[0] = (s[0]! + s[3]!) & M64
  s[3] = rotl64(s[3]!, 21n) ^ s[0]!
  s[2] = (s[2]! + s[1]!) & M64
  s[1] = rotl64(s[1]!, 17n) ^ s[2]!
  s[2] = rotl64(s[2]!, 32n)
}

/** ClickHouse's SipHash with the default key, 128-bit: lo = v0 ^ v1, hi = v2 ^ v3, each word written little-endian as hex. */
function sipHash128Hex(bytes: number[]): string {
  const s = [0x736f6d6570736575n, 0x646f72616e646f6dn, 0x6c7967656e657261n, 0x7465646279746573n]
  const data = bytes.slice()
  const rem = data.length % 8
  while (data.length % 8) data.push(0)
  if (!rem) data.push(0, 0, 0, 0, 0, 0, 0, 0)
  data[data.length - 1] = bytes.length & 0xff
  for (let i = 0; i < data.length; i += 8) {
    let word = 0n
    for (let j = 7; j >= 0; j--) word = (word << 8n) | BigInt(data[i + j]!)
    s[3] = s[3]! ^ word
    sipRound(s)
    sipRound(s)
    s[0] = s[0]! ^ word
  }
  s[2] = s[2]! ^ 0xffn
  for (let i = 0; i < 4; i++) sipRound(s)
  const word = (x: bigint) => x.toString(16).padStart(16, '0').match(/../g)!.reverse().join('')
  return word(s[0]! ^ s[1]!) + word(s[2]! ^ s[3]!)
}

/** Field::Types::Which tags that LegacyFieldVisitorHash feeds to the hash before each value. */
const TAG = { UInt64: 1, Int64: 2, Float64: 3, UInt128: 4, String: 16, Array: 17, Tuple: 18, Decimal32: 19, Decimal64: 20, Map: 26, IPv4: 30 } as const

const pushU64 = (out: number[], x: bigint) => {
  for (let i = 0; i < 8; i++) out.push(Number((x >> BigInt(8 * i)) & 0xffn))
}

const scaled = (v: unknown, scale: number) =>
  v instanceof DecimalValue ? rescaleBig(v.unscaled, v.scale, scale) : BigInt(Math.round(toNumber(v) * 10 ** scale))

/** LegacyFieldVisitorHash: a type tag, then the value's bytes (a String also hashes its length, a container its size). */
function fieldBytes(out: number[], v: unknown, t: CHType): void {
  const b = bare(t)
  if (isInt(t)) {
    // 128- and 256-bit integers have their own Field types.
    if ((INT_BITS[b.base] as number) > 64) throw new CHError(48, `fakehouse cannot hash a ${typeToString(t)} for partitionId`)
    out.push(isUnsigned(t) ? TAG.UInt64 : TAG.Int64)
    pushU64(out, BigInt.asUintN(64, BigInt(v as number | bigint)))
  } else if (b.base === 'Bool') {
    out.push(TAG.UInt64)
    pushU64(out, v ? 1n : 0n)
  } else if (isDate(t)) {
    // Date is a UInt16 day count, Date32 an Int32 one.
    out.push(b.base === 'Date32' ? TAG.Int64 : TAG.UInt64)
    pushU64(out, BigInt.asUintN(64, BigInt(v as number)))
  } else if (b.base === 'Time') {
    out.push(TAG.Int64)
    pushU64(out, BigInt.asUintN(64, BigInt(Math.trunc(toNumber(v)))))
  } else if (b.base === 'Time64') {
    out.push(TAG.Decimal64)
    pushU64(out, BigInt.asUintN(64, scaled(v, time64Scale(b))))
  } else if (isDateTime(t)) {
    out.push(TAG.UInt64)
    pushU64(out, BigInt(v as number))
  } else if (b.base === 'IPv4') {
    out.push(TAG.IPv4)
    const n = (v as string).split('.').reduce((x, y) => x * 256 + Number(y), 0)
    for (let i = 0; i < 4; i++) out.push((n >> (8 * i)) & 0xff)
  } else if (isStringType(t)) {
    out.push(TAG.String)
    const bytes = [...new TextEncoder().encode(v as string)]
    pushU64(out, BigInt(bytes.length))
    out.push(...bytes)
  } else if (isFloat(t)) {
    out.push(TAG.Float64)
    const buf = new ArrayBuffer(8)
    new DataView(buf).setFloat64(0, toNumber(v), true)
    out.push(...new Uint8Array(buf))
  } else if (isDateTime64(t)) {
    out.push(TAG.Decimal64)
    pushU64(out, BigInt.asUintN(64, scaled(v, dt64Precision(t))))
  } else if (isDecimal(t)) {
    const p = b.base === 'Decimal' ? Number((b.args[0] as { lit: string }).lit) : Number(b.base.replace('Decimal', ''))
    if (p > 18) throw new CHError(48, `fakehouse cannot hash a ${typeToString(t)} for partitionId`)
    out.push(p > 9 ? TAG.Decimal64 : TAG.Decimal32)
    const x = BigInt.asUintN(p > 9 ? 64 : 32, scaled(v, decimalScale(t)))
    for (let i = 0; i < (p > 9 ? 8 : 4); i++) out.push(Number((x >> BigInt(8 * i)) & 0xffn))
  } else if (b.base === 'UUID') {
    out.push(TAG.UInt128)
    const hex = (v as string).replace(/-/g, '')
    for (const half of [hex.slice(0, 16), hex.slice(16)]) for (let i = 14; i >= 0; i -= 2) out.push(Number.parseInt(half.slice(i, i + 2), 16))
  } else if (isArray(t)) {
    const xs = v as unknown[]
    out.push(TAG.Array)
    pushU64(out, BigInt(xs.length))
    for (const x of xs) fieldBytes(out, x, inner(t))
  } else if (isTuple(t)) {
    const xs = v as unknown[]
    const el = tupleElements(b)
    out.push(TAG.Tuple)
    pushU64(out, BigInt(xs.length))
    for (let i = 0; i < xs.length; i++) fieldBytes(out, xs[i], el[i]!.type)
  } else if (isMap(t)) {
    const m = v as Map<unknown, unknown>
    out.push(TAG.Map)
    pushU64(out, BigInt(m.size))
    for (const [k, x] of m) {
      out.push(TAG.Tuple)
      pushU64(out, 2n)
      fieldBytes(out, k, inner(b, 0))
      fieldBytes(out, x, inner(b, 1))
    }
  } else throw new CHError(48, `fakehouse cannot hash a ${typeToString(t)} for partitionId`)
}

/** Field types MergeTreePartition::getID renders as text instead of hashing: UInt64, Int64, IPv4 and the types stored as them. */
const isSimpleField = (t: CHType) => {
  const b = bare(t)
  return (
    (isInt(t) && (INT_BITS[b.base] as number) <= 64) ||
    isDate(t) ||
    isDateTime(t) ||
    b.base === 'Bool' ||
    b.base === 'IPv4' ||
    b.base === 'Time' ||
    /^Enum(8|16)$/.test(b.base)
  )
}

/** One partitionId key part of the text path. */
function partKey(v: unknown, t: CHType): string {
  const b = bare(t)
  if (b.base === 'Bool') return v ? '1' : '0'
  // Date is written YYYYMMDD; Date32 is its Int32 day count.
  if (isDate(b)) return b.base === 'Date32' ? String(v) : formatDate(v as number).replace(/-/g, '')
  if (isInt(b) || isDateTime(b) || b.base === 'Time') return String(v)
  if (b.base === 'IPv4') return String((v as string).split('.').reduce((n, x) => n * 256 + Number(x), 0))
  if (/^Enum(8|16)$/.test(b.base)) return String(enumValues(b).get(String(v)))
  throw new CHError(48, `fakehouse cannot hash a ${typeToString(t)} for partitionId`)
}

/** dumpColumnStructure's column description: each type's column class with its row count (a Date is a UInt16 column, a Decimal(18, 3) a Decimal64). */
function dump(t: CHType, vals: unknown[], old = false): string {
  const b = bare(t)
  const n = vals.length
  const rest = (...parts: string[]) => `${b.base}(size = ${n}, ${parts.join(', ')})`
  // A LowCardinality column is a dictionary index plus the unique dictionary values, the
  // type's default always first (index 0).
  if (isLowCardinality(t)) {
    const el = inner(t)
    const def = defaultValue(el)
    const seen = new Set([valueKey(def)])
    const dict = [def]
    for (const x of vals) {
      const k = valueKey(x)
      if (!seen.has(k)) {
        seen.add(k)
        dict.push(x)
      }
    }
    const [lc, unique] = old ? ['ColumnLowCardinality', 'ColumnUnique'] : ['LowCardinality', 'Unique']
    return `${lc}(size = ${n}, UInt8(size = ${n}), ${unique}(size = ${dict.length}, ${dump(el, dict, old)}))`
  }
  // bare() would strip the Nullable.
  if (stripLC(t).base === 'Nullable') return `Nullable(size = ${n}, ${dump(inner(stripLC(t)), vals, old)}, UInt8(size = ${n}))`
  if (b.base === 'Array') return rest(`UInt64(size = ${n})`, dump(inner(b), vals.flat(), old))
  if (b.base === 'Tuple')
    return rest(
      ...tupleElements(b).map((e, i) =>
        dump(
          e.type,
          vals.map((x) => (x as unknown[])[i]),
          old
        )
      )
    )
  if (b.base === 'Map') {
    const kv = vals.flatMap((m) => [...(m as Map<unknown, unknown>)])
    return rest(
      `Array(size = ${n}, UInt64(size = ${n}), Tuple(size = ${kv.length}, ${dump(
        inner(b, 0),
        kv.map((e) => e[0])
      )}, ${dump(
        inner(b, 1),
        kv.map((e) => e[1])
      )}))`
    )
  }
  const cls = { Date: 'UInt16', Date32: 'Int32', DateTime: 'UInt32', Bool: 'UInt8' }[b.base]
  const p = b.base === 'Decimal' ? Number((b.args[0] as { lit: string }).lit) : 0
  return `${cls ?? (p ? `Decimal${p <= 9 ? 32 : p <= 18 ? 64 : p <= 38 ? 128 : 256}` : b.base)}(size = ${n})`
}

const U8 = T('UInt8')
const I8 = T('Int8')
const DEG = 180 / Math.PI

/** Arguments that must be integers (or Bool), as for factorial and the primality tests. */
function intArg(name: string, ret: CHType, run: (n: bigint) => unknown, since = 0, unsignedOnly = false): ScalarDef {
  return {
    ret: (a, env) => {
      if (env && Number.parseInt(env.version, 10) < since) throw new CHError(46, `Function with name \`${name}\` does not exist`)
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      const t = (a[0] as Arg).type
      if (!isNothing(t) && !(t.base === 'Bool' || (isInt(t) && (isUnsigned(t) || !unsignedOnly)))) throw illegal(name, 1, t)
      return ret
    },
    run: (v) => run(BigInt(v[0] as number)),
  }
}

const powMod = (b: bigint, e: bigint, m: bigint) => {
  let r = 1n
  for (b %= m; e; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m
  return r
}
/** Miller-Rabin with the first twelve primes: exact below 3.3e24, so exact for every UInt64. */
const isPrimeN = (n: bigint) => {
  const ps = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]
  if (n < 2n) return 0
  if (ps.includes(n)) return 1
  if (ps.some((p) => n % p === 0n)) return 0
  let d = n - 1n
  let s = 0
  for (; !(d & 1n); d >>= 1n) s++
  return ps.every((a) => {
    let x = powMod(a, d, n)
    if (x === 1n || x === n - 1n) return true
    for (let i = 1; i < s; i++) {
      x = (x * x) % n
      if (x === n - 1n) return true
    }
    return false
  })
    ? 1
    : 0
}

/** h3HexAreaKm2, h3EdgeLengthKm, ... : a per-resolution lookup, picking the table of the server version. */
const h3Table = (name: string, ret: CHType, f: (res: number, v4: number) => number | bigint): ScalarDef =>
  def(name, 'n', ret, (v, _a, _r, env) => {
    const r = toNumber(v[0])
    if (r < 0 || r > 15) throw new CHError(69, `Argument \`resolution\` of function ${name} must be in the range [0, 15]`)
    return f(r, Number.parseInt(env.version, 10) >= 26 ? 1 : 0)
  })

const vecOf = (x: unknown) => (x as unknown[]).map(toNumber)
const NORMS: Record<string, (x: number[], p: number) => number> = {
  L1: (x) => x.reduce((s, e) => s + Math.abs(e), 0),
  L2: (x) => Math.sqrt(x.reduce((s, e) => s + e * e, 0)),
  L2Squared: (x) => x.reduce((s, e) => s + e * e, 0),
  Linf: (x) => Math.max(...x.map(Math.abs)),
  Lp: (x, p) => x.reduce((s, e) => s + Math.abs(e) ** p, 0) ** (1 / p),
}
const AF = T('Array(Float64)')

/** The value after `"field":` anywhere in the text, found by scanning like the simpleJSON functions (no real parsing). */
function simpleJson(json: string, field: string): string | undefined {
  const m = new RegExp(`"${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:\\s*`).exec(json)
  if (!m) return undefined
  const rest = json.slice(m.index + m[0].length)
  return /^"(?:[^"\\]|\\.)*"/.exec(rest)?.[0] ?? /^[^,}\]\s]*/.exec(rest)?.[0]
}
const simpleJsonDef = (kind: string, ret: CHType, conv: (raw: string | undefined) => unknown) =>
  def(`simpleJSONExtract${kind}`, 'ss', ret, (v) => conv(simpleJson(v[0] as string, v[1] as string)))
const visitParamDef = (kind: string, ret: CHType, conv: (raw: string | undefined) => unknown) =>
  def(`visitParamExtract${kind}`, 'ss', ret, (v) => conv(simpleJson(v[0] as string, v[1] as string)))

/** The raw JSON value after a field, keeping its leading whitespace; scan past strings and nesting. */
function rawJsonValue(json: string, field: string): string {
  const m = new RegExp(`"${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:`).exec(json)
  if (!m) return ''
  const s = json.slice(m.index + m[0].length)
  let i = 0
  while (i < s.length && /\s/.test(s[i] as string)) i++
  if (s[i] === '"') {
    for (i++; i < s.length; ) {
      if (s[i] === '\\') i += 2
      else if (s[i++] === '"') break
    }
    return s.slice(0, i)
  }
  if (s[i] === '{' || s[i] === '[') {
    let depth = 0
    let quote: string | null = null
    for (; i < s.length; i++) {
      const c = s[i] as string
      if (quote) {
        if (c === '\\') i++
        else if (c === quote) quote = null
      } else if (c === '"') quote = c
      else if (c === '{' || c === '[') depth++
      else if ((c === '}' || c === ']') && --depth === 0) return s.slice(0, i + 1)
    }
    return s
  }
  return s.slice(0, i + (/^[^,}\]\s]*/.exec(s.slice(i))?.[0].length ?? 0))
}
const JSON_ENUM = T("Enum8('Null' = 0, 'String' = 34, 'Array' = 91, 'Bool' = 98, 'Double' = 100, 'Int64' = 105, 'UInt64' = 117, 'Object' = 123)")

const ipv4 = (s: string) => /^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/.test(s)
function ipv6(s: string): boolean {
  const t = /\d\.\d+$/.test(s) ? (ipv4(s.slice(s.lastIndexOf(':') + 1)) ? s.replace(/[^:]*$/, '0:0') : '') : s
  const g = t.split('::').map((x) => (x ? x.split(':') : []))
  return (
    !!t &&
    g.length < 3 &&
    g.flat().every((x) => /^[0-9a-f]{1,4}$/i.test(x)) &&
    (g.length === 2 ? (g[0] as string[]).length + (g[1] as string[]).length < 8 : (g[0] as string[]).length === 8)
  )
}

const nibble = (c: string) => (/[0-9a-f]/i.test(c) ? Number.parseInt(c, 16) : 255)
const hexByte = (s: string) => ((nibble(s[0] as string) << 4) | nibble(s[1] as string)) & 255
/** MACStringToNum / MACStringToOUI: bytes read every third character, an invalid hex digit counting as 0xF.. like the server's unhex. */
const macDef = (name: string, oui: boolean) =>
  def(name, 's', T('UInt64'), (v) => {
    const s = v[0] as string
    if (s.length !== (oui ? 8 : 17) && !(oui && s.length > 8)) return 0
    let r = 0n
    for (let i = 0; i < (oui ? 3 : 6); i++) r = (r << 8n) | BigInt(hexByte(s.slice(3 * i, 3 * i + 2)))
    return narrow(r)
  })

/** jumpConsistentHash: Lamping and Veach's jump hash. */
function jump(key: bigint, n: number): number {
  let b = -1
  let j = 0
  while (j < n) {
    b = j
    key = (key * 2862933555777941757n + 1n) & 0xffffffffffffffffn
    j = Math.floor((b + 1) * (2 ** 31 / (Number(key >> 33n) + 1)))
  }
  return b
}

const popcnt = (x: number) => {
  let n = 0
  for (; x; x >>>= 1) n += x & 1
  return n
}
const bsr = (x: number) => 31 - Math.clz32(x >>> 0)

/**
 * kostikConsistentHash: Kostik Oblakov's consistent hash. A 16-bit point derived
 * from the key is resolved against the bucket count, so growing the bucket count
 * only moves the keys that fall in the new bucket.
 */
function kostik(key: bigint, n: number): number {
  key &= 0xffffffffffffffffn
  if (n === 1) return 0
  const keyHi = Number((key >> 32n) & 0xffffffffn)
  const keyMid = Number((key >> 16n) & 0xffffffffn)
  const keyLow = Number(key & 0xffffffffn)
  /** Significant bits of n - 1: the power-of-two block the bucket lives in. */
  const bits = 32 - Math.clz32(n - 1)
  const mask = (1 << bits) - 1
  // The high half of the key picks a point in the block, snapped to its highest bit.
  let probe = keyHi & mask & 0xffff
  if (probe >= 2) {
    const p = 2 ** bsr(probe)
    probe = ((popcnt(probe) & 1 ? keyMid : keyLow) & (p - 1) & 0xffff) + p
  }
  if (probe < n) return probe & 0xffff
  // Otherwise the low bits of the key, scaled into the block, give the offset inside it.
  const k = bits - 1
  let block = 2 ** k
  const shl = (x: bigint, c: number) => (x << BigInt(c & 63)) & 0xffffffffffffffffn
  let merged = shl(BigInt(((keyHi & 0xffff) >>> bits) | (((Number(key >> 48n) & 0xffffffff) << ((16 - bits) & 31)) >>> 0)), 17 - bits)
  merged |= BigInt((keyMid & 0xffff) >>> k)
  merged = shl(merged, 17 - bits)
  const rdx = BigInt(((keyLow & 0xffff) >>> k) >>> 0) | merged
  const divisor = BigInt(probe) * (BigInt(probe) + 1n)
  const rem = (merged | divisor) >> 32n ? rdx % divisor : BigInt((Number(rdx & 0xffffffffn) >>> 0) % (Number(divisor & 0xffffffffn) >>> 0))
  const candidate = (block & 0xffff) + ((Number(rem & 0xffffffffn) >>> bits) >>> 0)
  if (candidate < n) return candidate
  block = (block - 1) >>> 0
  const hi = keyHi & block & 0xffff
  if (hi < 2) return hi
  const p = 2 ** bsr(hi)
  const src = (popcnt(hi) & 1 ? keyMid : keyLow) & (p - 1)
  return ((src & 0xffff) + p) >>> 0
}

/** Vector arguments are arrays or tuples of numbers; a norm and a distance exist for each of the norms above. */
const vecEls = (t: CHType): CHType[] => {
  const b = bare(t)
  if (b.base === 'Tuple') return tupleElements(b).map((e) => e.type)
  if (b.base === 'Array') return [inner(b)]
  return []
}
const vecBits = (t: CHType) => {
  const b = bare(t)
  if (b.base === 'Bool') return 8
  if (isFloat(b)) return b.base === 'Float32' ? 32 : 64
  return INT_BITS[b.base] ?? 64
}
const vecAbsT = (t: CHType) => {
  const b = bare(t)
  return b.base === 'Bool' ? T('UInt8') : isInt(b) ? intType(false, vecBits(b)) : b
}
const vecSqrT = (t: CHType) => {
  const b = bare(t)
  if (isFloat(b)) return F64
  return isInt(b) ? intType(!isUnsigned(b), Math.min(vecBits(b) * 2, Math.max(vecBits(b), 64))) : b
}
const vecPlusT = (x: CHType, y: CHType) => {
  if (isFloat(x) || isFloat(y)) return F64
  const sx = !isUnsigned(x) && bare(x).base !== 'Bool'
  const sy = !isUnsigned(y) && bare(y).base !== 'Bool'
  const n = Math.max(vecBits(x), vecBits(y))
  return intType(sx || sy, n >= 64 ? 64 : n * 2)
}
const vecMinusT = (x: CHType, y: CHType) => {
  if (isFloat(x) || isFloat(y)) return F64
  const n = Math.max(vecBits(x), vecBits(y))
  return intType(true, n >= 64 ? 64 : n * 2)
}
const foldVecT = (els: CHType[], f: (e: CHType) => CHType, g: (x: CHType, y: CHType) => CHType): CHType => {
  const first = els[0]
  return first ? els.slice(1).reduce((acc, e) => g(acc, f(e)), f(first)) : T('UInt8')
}
const vecNothing = (els: CHType[]) => els.some((e) => bare(e).base === 'Nothing')
const vecNullable = (els: CHType[]) => els.some((e) => hasNullable(e) || bare(e).base === 'Nothing')

function vecDef(name: string, arrays: number, run: (v: number[][], p: number) => unknown, extra: boolean): ScalarDef {
  const normalize = /Normalize$/.test(name)
  const wholeNull = name === 'cosineDistance'
  return def(
    name,
    'v'.repeat(arrays) + (extra ? 'n' : ''),
    (a) => {
      const vecs = a.slice(0, arrays)
      const els = vecs.map((x) => vecEls(x.type))
      const flat = els.flat()
      if (extra && a[arrays]) {
        const p = a[arrays] as Arg
        if (!p.konst) throw new CHError(44, `Illegal column ${typeToString(p.type)} of argument #${arrays + 1} of function ${name}`)
        if (isDecimal(p.type)) throw new CHError(43, `Illegal type ${typeToString(p.type)} of argument #${arrays + 1} of function ${name}`)
        const pv = Number(p.value)
        if (!Number.isFinite(pv) || pv < 1) throw new CHError(69, `Argument \`p\` of function ${name} must be at least 1 and finite`)
      }
      if (vecs.some((x) => isTuple(x.type))) {
        if (arrays === 2 && els[0]!.length !== els[1]!.length)
          throw new CHError(43, `Illegal type ${typeToString(vecs[1]!.type)} of argument #2 of function ${name}`)
        const base = /Distance$/.test(name)
          ? name.startsWith('L2Squared')
            ? foldVecT(
                els[0]!.map((x, i) => vecMinusT(x, els[1]![i] as CHType)),
                vecSqrT,
                vecPlusT
              )
            : name.startsWith('L1')
              ? foldVecT(
                  els[0]!.map((x, i) => vecMinusT(x, els[1]![i] as CHType)),
                  vecAbsT,
                  vecPlusT
                )
              : F64
          : name.startsWith('L1')
            ? foldVecT(els[0]!, vecAbsT, vecPlusT)
            : name.startsWith('L2Squared')
              ? foldVecT(els[0]!, vecSqrT, vecPlusT)
              : F64
        if (normalize) return { base: 'Tuple', args: els[0]!.map(() => (vecNothing(flat) ? T('Nullable(Nothing)') : F64)) }
        if (wholeNull) return vecNothing(flat) ? T('Nullable(Nothing)') : vecNullable(flat) ? makeNullable(base) : base
        return vecNothing(flat) ? T('Nullable(Nothing)') : vecNullable(flat) ? makeNullable(base) : base
      }
      return normalize ? AF : F64
    },
    (v, a) => {
      const x = v.slice(0, arrays).map(vecOf)
      // cosineDistance answers NULL for any Nullable argument, even a non-NULL value.
      if (wholeNull && vecNullable(a.slice(0, arrays).flatMap((arg) => vecEls(arg.type)))) return null
      if (a.slice(0, arrays).some((arg) => isTuple(arg.type))) {
        const hasNull = v.slice(0, arrays).some((arg) => (arg as unknown[]).some((e) => e === null || e === undefined))
        if (hasNull) return normalize ? (v[0] as unknown[]).map(() => null) : null
      }
      if (arrays === 2 && x[0]!.length !== x[1]!.length)
        throw new CHError(190, `Arguments of function ${name} have different array sizes: ${x[0]!.length} and ${x[1]!.length}`)
      return run(x, toNumber(v[arrays]))
    }
  )
}
const NORM_FUNCTIONS: Record<string, ScalarDef> = {}
for (const [n, f] of Object.entries(NORMS)) {
  const p = n === 'Lp'
  NORM_FUNCTIONS[`${n}Norm`] = vecDef(`${n}Norm`, 1, ([x], q) => f(x as number[], q), p)
  NORM_FUNCTIONS[`${n}Distance`] = vecDef(
    `${n}Distance`,
    2,
    ([x, y], q) =>
      f(
        (x as number[]).map((e, i) => e - (y as number[])[i]!),
        q
      ),
    p
  )
  if (n !== 'L2Squared') NORM_FUNCTIONS[`${n}Normalize`] = vecDef(`${n}Normalize`, 1, ([x], q) => (x as number[]).map((e) => e / f(x as number[], q)), p)
  // The older lowercase names are aliases of the same function.
  NORM_FUNCTIONS[`norm${n}`] = NORM_FUNCTIONS[`${n}Norm`] as ScalarDef
  NORM_FUNCTIONS[`distance${n}`] = NORM_FUNCTIONS[`${n}Distance`] as ScalarDef
  if (n !== 'L2Squared') NORM_FUNCTIONS[`normalize${n}`] = NORM_FUNCTIONS[`${n}Normalize`] as ScalarDef
}
NORM_FUNCTIONS.cosineDistance = vecDef(
  'cosineDistance',
  2,
  ([x, y]) => 1 - (x as number[]).reduce((s, e, i) => s + e * (y as number[])[i]!, 0) / (NORMS.L2!(x as number[], 0) * NORMS.L2!(y as number[], 0)),
  false
)

/** Interleave the low bits of each argument, the first argument in the lowest bit. */
const interleave = (v: bigint[]): bigint => {
  const bits = Math.floor(64 / v.length)
  let r = 0n
  for (let i = 0; i < v.length; i++) for (let k = 0; k < bits; k++) r |= ((v[i] as bigint) >> BigInt(k)) & 1n ? 1n << BigInt(k * v.length + i) : 0n
  return r
}

/**
 * Interleave with a leading range mask: each following argument spreads over
 * `ratio` bit planes before the dimensions are interleaved (mortonEncode's
 * Tuple form). Ratios above one leave fewer effective bits per argument.
 */
const interleaveMasked = (ratios: bigint[], v: bigint[]): bigint => {
  const nd = ratios.length
  const dimBits = Math.floor(64 / nd)
  let r = 0n
  for (let i = 0; i < nd; i++) {
    const ratio = Number(ratios[i])
    const value = v[i] as bigint
    const valueBits = Math.floor(64 / ratio)
    for (let k = 0; k < valueBits; k++) {
      if (!((value >> BigInt(k)) & 1n)) continue
      const plane = k * ratio + ratio - 1
      if (plane < dimBits) r |= 1n << BigInt(plane * nd + i)
    }
  }
  return r
}

/** mortonEncode (bits of the arguments interleaved, the first argument lowest) and hilbertEncode (one coordinate as is, two along the Hilbert curve of 2^32 cells per side). */
const curve = (name: string, since: number, max: number, f: (v: bigint[]) => bigint): ScalarDef => ({
  ret: (a, env) => {
    if (env && Number.parseInt(env.version, 10) < since) throw new CHError(46, `Function with name \`${name}\` does not exist`)
    if (!a.length) throw new CHError(35, `Number of arguments for function ${name} doesn't match: passed 0`)
    if (a.length > max) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    a.forEach((x, i) => {
      if (!isNothing(x.type) && !(x.type.base === 'Bool' || (isInt(x.type) && isUnsigned(x.type)))) throw illegal(name, i + 1, x.type)
    })
    return U64
  },
  run: (v) => narrow(f(v.map((x) => BigInt(x as number)))),
})
function hilbert(v: bigint[]): bigint {
  let x = v[0] as bigint
  let y = v[1] as bigint
  let d = 0n
  for (let s = 1n << 31n; s; s >>= 1n) {
    const [rx, ry] = [(y & s) > 0n ? 1n : 0n, (x & s) > 0n ? 1n : 0n]
    d += s * s * ((3n * rx) ^ ry)
    if (!ry) {
      if (rx) [x, y] = [0xffffffffn - x, 0xffffffffn - y]
      ;[x, y] = [y, x]
    }
  }
  return d
}
/** The inverse of hilbert(): the standard d2xy, then the coordinates swapped back. */
function hilbertDecode(d: bigint): bigint[] {
  let x = 0n
  let y = 0n
  for (let s = 1n; s < 1n << 32n; s <<= 1n) {
    const rx = 1n & (d >> 1n)
    const ry = 1n & (d ^ rx)
    if (!ry) {
      if (rx) [x, y] = [s - 1n - x, s - 1n - y]
      ;[x, y] = [y, x]
    }
    x += s * rx
    y += s * ry
    d >>= 2n
  }
  return [y, x]
}

/** An H3 index is 64 bits: mode and resolution and base cell, then 15 three-bit digits. */
const h3v4 = (env: Env) => Number.parseInt(env.version, 10) >= 26
const H3_DEG = 180 / Math.PI
/** h3ToGeo returned (longitude, latitude) until 25.x, when it became (latitude, longitude). */
const latFirst = (version: string) => {
  const [major, minor] = version.split('.').map((x) => Number.parseInt(x, 10))
  return (major as number) > 25 || ((major as number) === 25 && (minor as number) >= 8)
}
const h3Bits = (name: string, f: (i: bigint) => number): ScalarDef => ({
  ret: (a) => {
    if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    const t = (a[0] as Arg).type
    if (!isNothing(t) && bare(t).base !== 'UInt64') throw illegal(name, 1, t)
    return U8
  },
  run: (v) => f(BigInt(v[0] as number)),
})
const h3Res = (i: bigint) => H3_CORE.getRes(i)
const h3Valid = (i: bigint) => (H3_CORE.isValidCell(i) ? 1 : 0)
/** A UInt64 H3 value: stay a bigint when it does not fit a double exactly. */
const h3u = (x: bigint) => narrow(x)
const h3uArray = (a: bigint[]) => a.map(h3u)
/** index -> index function with one UInt64 argument. */
const h3u64 = (f: (h: bigint, env: Env) => bigint): ScalarDef => ({
  args: [1, 1],
  nulls: 'skip',
  ret: (a) => (isNothing((a[0] as Arg).type) ? T('Nullable(Nothing)') : U64),
  run: (v, _a, _r, env) => (v[0] === null ? null : h3u(f(BigInt(v[0] as number), env))),
})
/** Object-style definitions still need the zero-argument case to be error 42. */
const needArgs = (name: string, n: number) => (a: Arg[]) => {
  if (a.length !== n) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
}

const enumType = (names: readonly string[]) => `Enum8(${names.map((n, i) => `'${n}' = ${i}`).join(', ')})`
const HIGHLIGHT_TYPE = T(
  `Array(Tuple(begin UInt64, end UInt64, type ${enumType(['none', 'keyword', 'identifier', 'function', 'alias', 'substitution', 'number', 'string', 'string_escape', 'string_metacharacter'])}))`
)
const TOKENIZE_TYPE = T(`Array(Tuple(begin UInt64, end UInt64, type ${enumType(TOKEN_TYPES)}))`)

export const MISC_FUNCTIONS: Record<string, ScalarDef> = {
  sign: def('sign', 'n', I8, (v) => Math.sign(toNumber(v[0])) || 0),
  degrees: def('degrees', 'n', F64, (v) => toNumber(v[0]) * DEG),
  radians: def('radians', 'n', F64, (v) => toNumber(v[0]) * (Math.PI / 180)),
  factorial: intArg('factorial', U64, (n) => {
    if (n > 20n) throw new CHError(36, 'Too large number for factorial: the largest argument is 20')
    let r = 1n
    for (let i = 2n; i <= n; i++) r *= i
    return narrow(r)
  }),
  isPrime: intArg('isPrime', U8, isPrimeN, 26, true),
  isProbablePrime: {
    ...def('isProbablePrime', 'n', U8, (v) => isPrimeN(BigInt(v[0] as number)), 1, 2),
    ret: (_a, env) => {
      if (env && Number.parseInt(env.version, 10) < 26) throw new CHError(46, 'Function with name `isProbablePrime` does not exist')
      return U8
    },
  },
  h3HexAreaKm2: h3Table('h3HexAreaKm2', F64, (r, v) => (v ? H3_AREA_KM2_V4 : H3_AREA_KM2_V3)[r] as number),
  h3EdgeLengthKm: h3Table('h3EdgeLengthKm', F64, (r, v) => (v ? H3_EDGE_KM_V4 : H3_EDGE_KM_V3)[r] as number),
  h3EdgeLengthM: h3Table('h3EdgeLengthM', F64, (r, v) => (v ? H3_EDGE_M_V4 : H3_EDGE_M_V3)[r] as number),
  h3HexAreaM2: h3Table('h3HexAreaM2', F64, (r, v) => (v ? H3_AREA_M2_V4 : H3_AREA_M2_V3)[r] as number),
  h3EdgeAngle: h3Table('h3EdgeAngle', F64, (r, v) => (v ? H3_EDGE_ANGLE_V4 : H3_EDGE_ANGLE_V3)[r] as number),
  h3NumHexagons: h3Table('h3NumHexagons', T('Int64'), (r) => {
    if (r > 15) throw new CHError(69, 'Argument `resolution` of function h3NumHexagons must be in the range [0, 15]')
    return 2 + 120 * 7 ** r
  }),
  JSONLength: def(
    'JSONLength',
    's',
    T('UInt64'),
    (v) => {
      const x = jsonAt(v[0] as string, v.slice(1))
      return x && typeof x === 'object' ? Object.keys(x).length : 0
    },
    1,
    99
  ),
  JSONType: def(
    'JSONType',
    's',
    JSON_ENUM,
    (v) => {
      const x = jsonAt(v[0] as string, v.slice(1))
      return x === undefined || x === null
        ? 'Null'
        : Array.isArray(x)
          ? 'Array'
          : typeof x === 'object'
            ? 'Object'
            : typeof x === 'string'
              ? 'String'
              : typeof x === 'boolean'
                ? 'Bool'
                : Number.isInteger(x)
                  ? 'Int64'
                  : 'Double'
    },
    1,
    99
  ),
  JSONKey: def(
    'JSONKey',
    's',
    S,
    (v) => {
      const x = jsonAt(v[0] as string, v.slice(1, -1))
      const i = v[v.length - 1]
      return v.length > 1 && typeof i === 'number' && x && typeof x === 'object' && !Array.isArray(x)
        ? (Object.keys(x)[i > 0 ? i - 1 : Object.keys(x).length + i] ?? '')
        : ''
    },
    1,
    99
  ),
  JSONMergePatch: mergePatch('JSONMergePatch'),
  jsonMergePatch: mergePatch('jsonMergePatch'),
  JSON_QUERY: sqlJson('JSON_QUERY', 'query'),
  JSON_VALUE: sqlJson('JSON_VALUE', 'value'),
  JSON_EXISTS: sqlJson('JSON_EXISTS', 'exists'),
  variantType: {
    args: [1, 1],
    ret: (a) => {
      const t = (a[0] as Arg).type
      if (bare(t).base !== 'Variant') throw illegal('variantType', 0, t)
      const alts = variantAlternatives(t)
      return T(`Enum8('None' = -1${alts.map((x, i) => `, '${typeToString(x).replace(/'/g, "\\'")}' = ${i}`).join('')})`)
    },
    run: (v, a) => {
      const alt = variantMatch(v[0], (a[0] as Arg).type)
      return alt ? typeToString(alt) : 'None'
    },
  },
  isValidJSON: def('isValidJSON', 's', U8, (v) => (jsonAt(v[0] as string, []) === undefined ? 0 : 1)),
  simpleJSONExtractString: simpleJsonDef('String', S, (r) => (r?.startsWith('"') ? (JSON.parse(r) as string) : '')),
  simpleJSONHas: def('simpleJSONHas', 'ss', U8, (v) => (simpleJson(v[0] as string, v[1] as string) === undefined ? 0 : 1)),
  simpleJSONExtractRaw: simpleJsonDef('Raw', S, (r) => r ?? ''),
  visitParamExtractRaw: def('visitParamExtractRaw', 'ss', S, (v) => rawJsonValue(v[0] as string, v[1] as string)),
  visitParamExtractString: visitParamDef('String', S, (r) => (r?.startsWith('"') ? (JSON.parse(r) as string) : '')),
  visitParamExtractFloat: visitParamDef('Float', F64, (r) => (r && /^-?\d/.test(r) ? Number.parseFloat(r) : 0)),
  visitParamExtractInt: visitParamDef('Int', T('Int64'), (r) => (r && /^-?\d/.test(r) ? Math.trunc(Number.parseFloat(r)) : 0)),
  visitParamExtractUInt: visitParamDef('UInt', U64, (r) => (r && /^\d/.test(r) ? Math.trunc(Number.parseFloat(r)) : 0)),
  visitParamExtractBool: visitParamDef('Bool', U8, (r) => (r === 'true' ? 1 : 0)),
  simpleJSONExtractFloat: simpleJsonDef('Float', F64, (r) => (r && /^-?\d/.test(r) ? Number.parseFloat(r) : 0)),
  simpleJSONExtractInt: simpleJsonDef('Int', T('Int64'), (r) => (r && /^-?\d/.test(r) ? Math.trunc(Number.parseFloat(r)) : 0)),
  simpleJSONExtractUInt: simpleJsonDef('UInt', U64, (r) => (r && /^\d/.test(r) ? Math.trunc(Number.parseFloat(r)) : 0)),
  simpleJSONExtractBool: simpleJsonDef('Bool', U8, (r) => (r === 'true' ? 1 : 0)),
  basename: def('basename', 's', S, (v) => (v[0] as string).replace(/^.*[/\\]/s, '')),
  appendTrailingCharIfAbsent: def(
    'appendTrailingCharIfAbsent',
    'ss',
    (a) => {
      const c = a[1] as Arg
      if (!c.konst || [...String(c.value)].length !== 1)
        throw new CHError(44, 'Second argument of function appendTrailingCharIfAbsent must be a one-character string constant')
      return S
    },
    (v) => ((v[0] as string) === '' || (v[0] as string).endsWith(v[1] as string) ? v[0] : (v[0] as string) + (v[1] as string))
  ),
  MACStringToNum: macDef('MACStringToNum', false),
  MACStringToOUI: macDef('MACStringToOUI', true),
  isIPv4String: def('isIPv4String', 's', U8, (v) => (ipv4(v[0] as string) ? 1 : 0)),
  isIPv6String: def('isIPv6String', 's', U8, (v) => (ipv6(v[0] as string) ? 1 : 0)),
  logTrace: def('logTrace', 's', U8, () => 0),
  jumpConsistentHash: def('jumpConsistentHash', 'nn', T('Int32'), (v) => jump(BigInt(v[0] as number), toNumber(v[1]))),
  kostikConsistentHash: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function kostikConsistentHash doesn't match: passed ${a.length}, should be 2`)
      for (const [i, x] of a.entries())
        if (!isNothing(x.type) && !isNumber(x.type))
          throw new CHError(44, `Illegal column type ${typeToString(x.type)} for function kostikConsistentHash, should be a native UInt`)
      const buckets = a[1] as Arg
      if (!buckets.konst) throw new CHError(44, 'Argument at index 1 for function kostikConsistentHash must be constant')
      const n = toNumber(buckets.value)
      if (n <= 0) throw new CHError(36, 'The second argument of function kostikConsistentHash (number of buckets) must be positive number')
      if (n > 32768)
        throw new CHError(36, 'The value of the second argument of function kostikConsistentHash (number of buckets) must not be greater than 32768')
      return T('UInt16')
    },
    run: (v) => kostik(BigInt(v[0] as number | bigint), toNumber(v[1])),
  },
  // generateSerialID(series, [start]): a counter kept by the server; the demo keeps none, so it answers 0.
  generateSerialID: {
    args: [1, 2],
    ret: (a) => {
      const t = (a[0] as Arg).type
      if (!isStringType(t) || hasNullable(t))
        throw new CHError(
          43,
          `A value of illegal type was provided as 1st argument 'series_identifier' to function 'generateSerialID'. Expected: String, got: ${typeToString(t)}`
        )
      return U64
    },
    run: () => narrow(0n),
  },
  replicate: {
    ret: (a, env) => {
      if (a.length !== 2)
        throw new CHError(
          Number.parseInt(env?.version ?? '0', 10) >= 26 ? 42 : 35,
          `Number of arguments for function replicate doesn't match: passed ${a.length}, should be 2`
        )
      if (!isNothing((a[1] as Arg).type) && !isArray((a[1] as Arg).type)) throw illegal('replicate', 1, (a[1] as Arg).type)
      return T(`Array(${typeToString((a[0] as Arg).type)})`)
    },
    run: (v) => Array((v[1] as unknown[]).length).fill(v[0]),
  },
  ...NORM_FUNCTIONS,
  mortonEncode: {
    ret: (a, env) => {
      if (!a.length) throw new CHError(35, "Number of arguments for function mortonEncode doesn't match: passed 0")
      const first = (a[0] as Arg).type
      const mask = isTuple(first) ? tupleElements(bare(first)) : null
      // Before 24 the range mask had to be constant.
      if (mask && !(a[0] as Arg).konst && env && Number.parseInt(env.version, 10) < 24)
        throw new CHError(69, 'Range mask of function mortonEncode must be constant')
      const nd = mask ? mask.length : a.length
      if (nd > 8) throw new CHError(42, `Number of arguments for function mortonEncode doesn't match: passed ${a.length}`)
      if (mask && a.length !== nd + 1) throw new CHError(42, `Number of arguments for function mortonEncode doesn't match: passed ${a.length}`)
      a.forEach((x, i) => {
        const t = x.type
        if (mask && i === 0) {
          if (!mask.every((e) => isInt(e.type) && isUnsigned(e.type))) throw illegal('mortonEncode', i + 1, t)
          return
        }
        if (!isNothing(t) && !(t.base === 'Bool' || (isInt(t) && isUnsigned(t)))) throw illegal('mortonEncode', i + 1, t)
      })
      return U64
    },
    run: (v) => {
      if (Array.isArray(v[0]))
        return narrow(
          interleaveMasked(
            (v[0] as unknown[]).map((x) => BigInt(x as number)),
            v.slice(1).map((x) => BigInt(x as number))
          )
        )
      return narrow(interleave(v.map((x) => BigInt(x as number))))
    },
  },
  // mortonDecode(n, code) is the inverse of mortonEncode: n coordinates, each taking every n-th bit.
  mortonDecode: {
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function mortonDecode doesn't match: passed ${a.length}`)
      if (!isInt((a[0] as Arg).type) || !isUnsigned((a[0] as Arg).type)) throw illegal('mortonDecode', 1, (a[0] as Arg).type)
      if (!isInt((a[1] as Arg).type) || !isUnsigned((a[1] as Arg).type)) throw illegal('mortonDecode', 2, (a[1] as Arg).type)
      const n = Number((a[0] as Arg).value ?? 0)
      return { base: 'Tuple', args: Array.from({ length: Math.min(Math.max(n, 0), 64) }, () => U64) }
    },
    run: (v) => {
      const n = toNumber(v[0])
      if (n < 1) return []
      const code = BigInt(v[1] as number)
      return Array.from({ length: n }, (_, i) => {
        let x = 0n
        for (let bit = i, j = 0; bit < 64; bit += n, j++) if ((code >> BigInt(bit)) & 1n) x |= 1n << BigInt(j)
        return narrow(x)
      })
    },
  },
  hilbertEncode: curve('hilbertEncode', 24, 2, (v) => (v.length === 1 ? (v[0] as bigint) : hilbert(v))),
  // hilbertDecode(dimensions, code): the coordinates of `code` on the curve, as a Tuple.
  hilbertDecode: {
    ret: (a, env) => {
      if (env && Number.parseInt(env.version, 10) < 24) throw new CHError(46, 'Function with name `hilbertDecode` does not exist')
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function hilbertDecode doesn't match: passed ${a.length}, should be 2`)
      for (const [i, x] of a.entries()) {
        if (!isNothing(x.type) && !(x.type.base === 'Bool' || (isInt(x.type) && isUnsigned(x.type))))
          throw new CHError(44, `Illegal column type ${typeToString(x.type)} for function hilbertDecode, should be a native UInt`)
      }
      const n = Number((a[0] as Arg).value ?? 0)
      if (n < 1 || n > 2) throw new CHError(69, 'Illegal first argument for function hilbertDecode, should be a number in range 1-2 or a Tuple of such size')
      return { base: 'Tuple', args: Array.from({ length: n }, () => U64) }
    },
    run: (v) => {
      const n = toNumber(v[0])
      const code = BigInt(v[1] as number)
      return (n === 1 ? [code] : hilbertDecode(code)).map(narrow)
    },
  },
  h3GetResolution: h3Bits('h3GetResolution', h3Res),
  h3GetBaseCell: h3Bits('h3GetBaseCell', (i) => Number((i >> 45n) & 127n)),
  h3IsResClassIII: h3Bits('h3IsResClassIII', (i) => h3Res(i) & 1),
  h3IsValid: h3Bits('h3IsValid', h3Valid),
  h3IsPentagon: h3Bits('h3IsPentagon', (i) => (H3_CORE.isPentagon(i) ? 1 : 0)),
  h3ToString: def('h3ToString', 'n', S, (v) => H3_CORE.h3ToString(BigInt(v[0] as number))),
  stringToH3: def('stringToH3', 's', U64, (v) => h3u(H3_CORE.stringToH3(v[0] as string))),
  h3ToParent: def('h3ToParent', 'nn', U64, (v) => h3u(H3_CORE.h3ToParent(BigInt(v[0] as number), toNumber(v[1])))),
  h3ToChildren: {
    args: [2, 2],
    ret: (a) => {
      needArgs('h3ToChildren', 2)(a)
      return T('Array(UInt64)')
    },
    run: (v) => h3uArray(H3_CORE.h3ToChildren(BigInt(v[0] as number), toNumber(v[1]))),
  },
  h3ToCenterChild: def('h3ToCenterChild', 'nn', U64, (v) => h3u(H3_CORE.h3ToCenterChild(BigInt(v[0] as number), toNumber(v[1])))),
  h3GetRes0Indexes: { args: [0, 0], ret: () => T('Array(UInt64)'), run: () => h3uArray(H3_CORE.res0Indexes()) },
  h3GetPentagonIndexes: { args: [1, 1], ret: () => T('Array(UInt64)'), run: (v) => h3uArray(H3_CORE.pentagonIndexes(toNumber(v[0]))) },
  h3IndexesAreNeighbors: def('h3IndexesAreNeighbors', 'nn', U8, (v) => H3_CORE.areNeighbors(BigInt(v[0] as number), BigInt(v[1] as number))),
  geoToH3: def('geoToH3', 'nnn', U64, (v, _a, _r, env) => {
    // Before 25.5 the arguments are (longitude, latitude).
    const [major, minor] = env.version.split('.').map((x) => Number.parseInt(x, 10)) as [number, number]
    const old = major < 25 || (major === 25 && minor < 5)
    const [lat, lon] = old ? [toNumber(v[1]), toNumber(v[0])] : [toNumber(v[0]), toNumber(v[1])]
    return h3u(H3_CORE.geoToH3((lat * Math.PI) / 180, (lon * Math.PI) / 180, toNumber(v[2])))
  }),
  h3ToGeo: {
    ret: (_a, env) => (latFirst(env?.version ?? '0') ? T('Tuple(latitude Float64, longitude Float64)') : T('Tuple(longitude Float64, latitude Float64)')),
    run: (v, _a, _r, env) => {
      const [lat, lng] = H3_CORE.h3ToGeo(BigInt(v[0] as number)).map((x) => (x * 180) / Math.PI)
      return latFirst(env.version) ? [lat, lng] : [lng, lat]
    },
  },
  h3GetDestinationIndexFromUnidirectionalEdge: h3u64((h, env) => {
    if (h3v4(env) && !H3_CORE.isEdgeValid(h)) throw new CHError(117, `Invalid H3 edge index: ${h}`)
    return H3_CORE.edgeDestination(h)
  }),
  h3GetOriginIndexFromUnidirectionalEdge: h3u64((h, env) => {
    if (h3v4(env) && !H3_CORE.isEdgeValid(h)) throw new CHError(117, `Invalid H3 edge index: ${h}`)
    return H3_CORE.edgeOrigin(h)
  }),
  h3GetIndexesFromUnidirectionalEdge: {
    args: [1, 1],
    ret: (a) => {
      needArgs('h3GetIndexesFromUnidirectionalEdge', 1)(a)
      return T('Tuple(origin UInt64, destination UInt64)')
    },
    run: (v, _a, _r, env) => {
      const e = BigInt(v[0] as number)
      if (h3v4(env) && !H3_CORE.isEdgeValid(e)) throw new CHError(117, `Invalid H3 edge index: ${e}`)
      return [h3u(H3_CORE.edgeOrigin(e)), h3u(H3_CORE.edgeDestination(e))]
    },
  },
  h3GetUnidirectionalEdgesFromHexagon: {
    args: [1, 1],
    ret: (a) => {
      needArgs('h3GetUnidirectionalEdgesFromHexagon', 1)(a)
      return T('Array(UInt64)')
    },
    run: (v, _a, _r, env) => {
      const h = BigInt(v[0] as number)
      if (h3v4(env) && !H3_CORE.isValidCell(h)) throw new CHError(117, `Invalid H3 cell index: ${h}`)
      return h3uArray(H3_CORE.edgesFromHexagon(h))
    },
  },
  h3GetUnidirectionalEdge: def('h3GetUnidirectionalEdge', 'nn', U64, (v, _a, _r, env) => {
    const [o, d] = [BigInt(v[0] as number), BigInt(v[1] as number)]
    if (!H3_CORE.isValidCell(o)) throw new CHError(h3v4(env) ? 117 : 43, `Invalid origin H3 index: ${o}`)
    if (!H3_CORE.isValidCell(d)) throw new CHError(h3v4(env) ? 117 : 43, `Invalid destination H3 index: ${d}`)
    return h3u(H3_CORE.h3UnidirectionalEdge(o, d))
  }),
  h3UnidirectionalEdgeIsValid: h3Bits('h3UnidirectionalEdgeIsValid', (i) => (H3_CORE.isEdgeValid(i) ? 1 : 0)),
  h3Line: {
    args: [2, 2],
    ret: (a) => {
      needArgs('h3Line', 2)(a)
      return T('Array(UInt64)')
    },
    run: (v) => {
      const [a, b] = [BigInt(v[0] as number), BigInt(v[1] as number)]
      const line = H3_CORE.h3Line(a, b)
      if (!line.length) throw new CHError(117, `Line cannot be computed between start H3 index ${a} and end H3 index ${b}`)
      return h3uArray(line)
    },
  },
  h3Distance: def('h3Distance', 'nn', T('Int64'), (v) => H3_CORE.h3Distance(BigInt(v[0] as number), BigInt(v[1] as number)) + 1 || -1),
  h3GetFaces: {
    args: [1, 1],
    ret: (a) => {
      needArgs('h3GetFaces', 1)(a)
      return T('Array(UInt8)')
    },
    run: (v) => H3_CORE.getFaces(BigInt(v[0] as number)),
  },
  h3CellAreaRads2: def('h3CellAreaRads2', 'n', F64, (v) => H3_CORE.cellAreaRads2(BigInt(v[0] as number))),
  h3CellAreaM2: def('h3CellAreaM2', 'n', F64, (v) => H3_CORE.cellAreaM2(BigInt(v[0] as number))),
  h3ExactEdgeLengthRads: def('h3ExactEdgeLengthRads', 'n', F64, (v) => H3_CORE.exactEdgeLengthRads(BigInt(v[0] as number))),
  h3ExactEdgeLengthKm: def('h3ExactEdgeLengthKm', 'n', F64, (v) => H3_CORE.exactEdgeLengthKm(BigInt(v[0] as number))),
  h3ExactEdgeLengthM: def('h3ExactEdgeLengthM', 'n', F64, (v) => H3_CORE.exactEdgeLengthM(BigInt(v[0] as number))),
  h3GetUnidirectionalEdgeBoundary: {
    args: [1, 1],
    ret: (a) => {
      needArgs('h3GetUnidirectionalEdgeBoundary', 1)(a)
      return T('Array(Tuple(Float64, Float64))')
    },
    run: (v, _a, _r, env) => {
      const e = BigInt(v[0] as number)
      if (h3v4(env) && !H3_CORE.isEdgeValid(e)) throw new CHError(117, `Invalid H3 edge index: ${e}`)
      return H3_CORE.edgeBoundary(e).map(([lat, lng]) => [lat * H3_DEG, lng * H3_DEG])
    },
  },
  h3ToGeoBoundary: {
    args: [1, 1],
    ret: (a) => {
      needArgs('h3ToGeoBoundary', 1)(a)
      return T('Array(Tuple(Float64, Float64))')
    },
    run: (v) => H3_CORE.cellBoundary(BigInt(v[0] as number)).map(([lat, lng]) => [lat * H3_DEG, lng * H3_DEG]),
  },
  h3kRing: {
    args: [2, 2],
    ret: (a) => {
      needArgs('h3kRing', 2)(a)
      return T('Array(UInt64)')
    },
    run: (v, _a, _r, env) => {
      const k = toNumber(v[1])
      if (!Number.isInteger(k) || k < 0) throw new CHError(43, 'Second argument of function h3kRing must be an unsigned integer')
      const origin = BigInt(v[0] as number)
      if (h3v4(env) && !H3_CORE.isValidCell(origin)) throw new CHError(117, `Invalid H3 cell index: ${origin}`)
      return h3uArray(H3_CORE.kRing(origin, k))
    },
  },
  h3HexRing: {
    args: [2, 2],
    ret: (a) => {
      needArgs('h3HexRing', 2)(a)
      return T('Array(UInt64)')
    },
    run: (v) => {
      const k = toNumber(v[1])
      if (!Number.isInteger(k) || k < 0) throw new CHError(43, 'Second argument of function h3HexRing must be an unsigned integer')
      return h3uArray(H3_CORE.hexRing(BigInt(v[0] as number), k))
    },
  },
  pointInPolygon: {
    ret: (a, env) => {
      if (a.length < 2) throw new CHError(35, `Number of arguments for function pointInPolygon doesn't match: passed ${a.length}`)
      if (!isTuple((a[0] as Arg).type)) throw illegal('pointInPolygon', 0, (a[0] as Arg).type)
      // Before 25.8 every array argument had to be a plain ring; polygons and multipolygons came later.
      const old = Number.parseInt(env?.version ?? '0', 10) < 25
      a.slice(1).forEach((x, i) => {
        if (!isArray(x.type)) throw illegal('pointInPolygon', i + 1, x.type)
        let t = x.type
        let d = 0
        while (isArray(t)) {
          d++
          t = inner(t)
        }
        if (old ? d !== 1 : d > 3) throw illegal('pointInPolygon', i + 1, x.type)
      })
      return T('UInt8')
    },
    run: (v) => {
      const [x, y] = (v[0] as unknown[]).map(toNumber) as [number, number]
      // Each argument is a ring, a polygon (rings, first is the outline) or a multipolygon (array of polygons).
      const args = v.slice(1)
      const polygons: Ring[][] = []
      const depth = polyDepth(args[0])
      if (depth <= 1) polygons.push(args.map(ringOf))
      else if (depth === 2) for (const a of args) polygons.push((a as unknown[]).map(ringOf))
      else for (const a of args) for (const p of a as unknown[]) polygons.push((p as unknown[]).map(ringOf))
      for (const poly of polygons) for (const ring of poly) assertSimple(ring)
      return polygons.some((p) => p[0] && locate(x, y, p[0]) && p.slice(1).every((h) => locate(x, y, h) !== 1)) ? 1 : 0
    },
  },
  pointInEllipses: def('pointInEllipses', 'nnnnnn', U8, (v) => {
    const [x, y, x1, y1, rx, ry] = v.map(toNumber) as [number, number, number, number, number, number]
    return ((x - x1) / rx) ** 2 + ((y - y1) / ry) ** 2 <= 1 ? 1 : 0
  }),
  extractTextFromHTML: def('extractTextFromHTML', 's', S, (v) => extractHtml(v[0] as string)),
  decodeHTMLComponent: def('decodeHTMLComponent', 's', S, (v) => decodeHtml(v[0] as string)),
  readWKTLineString: def('readWKTLineString', 's', LINESTRING_TYPE, (v) => parseWktLineString(v[0] as string)),
  readWKTRing: def('readWKTRing', 's', RING_TYPE, (v) => parseWktRing(v[0] as string)),
  wkt: def('wkt', '.', S, (v, a) => wktOf(v[0], (a[0] as Arg).type)),
  // OpenMetrics metric type → the suffixes of its Prometheus time series.
  timeSeriesMetricTypeToSuffixes: def('timeSeriesMetricTypeToSuffixes', 's', AS, (v) => {
    const suffixes: Record<string, string[]> = {
      counter: ['', '_total'],
      gauge: [''],
      histogram: ['_bucket', '_count', '_sum'],
      summary: ['', '_count', '_sum'],
      info: ['', '_info'],
    }
    return suffixes[v[0] as string] ?? ['']
  }),
  highlightQuery: def('highlightQuery', 's', HIGHLIGHT_TYPE, (v) => highlightQueryString(v[0] as string).map((t) => [t.begin, t.end, t.type])),
  tokenizeQuery: def('tokenizeQuery', 's', TOKENIZE_TYPE, (v) => tokenizeQueryString(v[0] as string).map((t) => [t.begin, t.end, t.type])),
  dumpColumnStructure: {
    ...def('dumpColumnStructure', '.', S, (v, a, _r, env) => {
      const x = a[0] as Arg
      const old = Number.parseInt(env.version, 10) < 25
      return `${typeToString(x.type)}, ${x.konst ? `Const(size = 1, ${dump(x.type, v, old)})` : dump(x.type, v, old)}`
    }),
    nulls: 'skip',
  },
  partitionId: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function partitionId doesn't match: passed 0")
      return S
    },
    run: (v, a) => {
      const args = a as Arg[]
      if (args.every((x) => isSimpleField(x.type))) return v.map((x, i) => partKey(x, args[i]!.type)).join('-')
      const bytes: number[] = []
      for (let i = 0; i < v.length; i++) fieldBytes(bytes, v[i], args[i]!.type)
      return sipHash128Hex(bytes)
    },
  },
  arrayROCAUC: auc('arrayROCAUC', true),
  arrayAUC: auc('arrayAUC', true, 3),
  arrayAUCPR: auc('arrayAUCPR', false),
  arrayPRAUC: auc('arrayPRAUC', false),
  ...Object.fromEntries(
    [false, true].flatMap((us) => ['', 'OrNull', 'OrZero'].map((s) => [`parseDateTime64BestEffort${us ? 'US' : ''}${s}`, bestEffort64(us, s)]))
  ),
  getTypeSerializationStreams: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function getTypeSerializationStreams doesn't match: passed ${a.length}`)
      return AS
    },
    // A constant String argument names the type; 23.x falls back to String when it is not a type.
    run: (v, a, _r, env) => {
      const major = Number.parseInt(env.version, 10)
      const t = (a[0] as Arg).type
      if (!isStringType(t)) return streams(t, [], major)
      try {
        return streams(T(String(v[0])), [], major)
      } catch {
        if (major < 24) return streams(t, [], major)
        throw new CHError(50, `Unknown data type family: ${String(v[0])}`)
      }
    },
  },
  compareSubstrings: def(
    'compareSubstrings',
    'ssnnn',
    (a) => {
      a.slice(2).forEach((x, i) => {
        if (!isInt(x.type) || !isUnsigned(x.type)) throw illegal('compareSubstrings', i + 2, x.type)
      })
      return T('Int8')
    },
    (v) => {
      const [p, q, n] = v.slice(2).map(toNumber) as [number, number, number]
      const x = (v[0] as string).slice(p, p + n)
      const y = (v[1] as string).slice(q, q + n)
      return x < y ? -1 : x > y ? 1 : 0
    }
  ),
  pgGetUserById: { ...def('pgGetUserById', '.', S, () => 'default'), nulls: 'skip' },
  pgTableIsVisible: { ...def('pgTableIsVisible', '.', T('UInt8'), () => 1), nulls: 'skip' },
  geohashEncode: def(
    'geohashEncode',
    'nnn',
    S,
    (v) => {
      const lon = toNumber(v[0])
      const lat = toNumber(v[1])
      if (!(Math.abs(lon) <= 180)) throw new CHError(69, `Longitude must be between -180 and 180, got ${lon}`)
      if (!(Math.abs(lat) <= 90)) throw new CHError(69, `Latitude must be between -90 and 90, got ${lat}`)
      const p = geoPrecision(v[2])
      const [lonBits, latBits] = geoBits(p)
      return geoCell(geoIndex(lon, 180, lonBits), geoIndex(lat, 90, latBits), p)
    },
    2,
    3
  ),
  geohashDecode: def('geohashDecode', 's', T('Tuple(longitude Float64, latitude Float64)'), (v) => {
    const r = [
      [-180, 180],
      [-90, 90],
    ] as [number, number][]
    let k = 0
    for (const ch of v[0] as string) {
      // A character outside the alphabet counts as all ones.
      const n = GEOHASH.includes(ch) ? GEOHASH.indexOf(ch) : 31
      for (let b = 4; b >= 0; b--, k++) {
        const [lo, hi] = r[k % 2] as [number, number]
        r[k % 2] = (n >> b) & 1 ? [(lo + hi) / 2, hi] : [lo, (lo + hi) / 2]
      }
    }
    return r.map(([lo, hi]) => (lo + hi) / 2)
  }),
  geohashesInBox: def(
    'geohashesInBox',
    '.....',
    (a) => {
      needFloat64('geohashesInBox', a, 4)
      if (a.length === 5 && !isInt(a[4]!.type) && !isNothing(a[4]!.type)) throw illegal('geohashesInBox', 4, a[4]!.type)
      return AS
    },
    (v) => {
      const p = geoPrecision(v[4])
      const [lonBits, latBits] = geoBits(p)
      // The box is half-open on the upper edge: a cell starting exactly at max is outside.
      const lo = (x: number, range: number, bits: number) => Math.max(0, Math.min(Math.floor(((x + range) / (2 * range)) * 2 ** bits), 2 ** bits - 1))
      const hi = (x: number, range: number, bits: number) => Math.max(0, Math.min(Math.ceil(((x + range) / (2 * range)) * 2 ** bits), 2 ** bits))
      // A point box still covers the one cell it falls in.
      const span = (min: number, max: number, range: number, bits: number) => {
        const [a, b] = [lo(min, range, bits), hi(max, range, bits)]
        return [a, max >= min && b <= a ? a + 1 : b] as const
      }
      const [x0, x1] = span(toNumber(v[0]), toNumber(v[2]), 180, lonBits)
      const [y0, y1] = span(toNumber(v[1]), toNumber(v[3]), 90, latBits)
      const n = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
      if (n > 10_000_000) throw new CHError(128, `Result of function geohashesInBox is too large: ${n} items`)
      const out: string[] = []
      for (let x = x0; x < x1; x++) for (let y = y0; y < y1; y++) out.push(geoCell(x, y, p))
      return out
    }
  ),
  colorSRGBToOKLCH: colour('colorSRGBToOKLCH', true),
  colorOKLCHToSRGB: colour('colorOKLCHToSRGB', false),
  JSONExtract: jsonExtract('JSONExtract', false),
  JSONExtractCaseInsensitive: jsonExtract('JSONExtractCaseInsensitive', true),
  ...jsonFamily(),
  // The server prefixes a backslash to these characters (NUL and '-' included, '}' not).
  regexpQuoteMeta: def('regexpQuoteMeta', 's', S, (v) => (v[0] as string).replace(/[\0\\|()^$.[?*+{-]/g, '\\$&')),
  JSONArrayLength: def(
    'JSONArrayLength',
    's',
    T('Nullable(UInt64)'),
    (v) => {
      const x = jsonAt(v[0] as string, v.slice(1))
      return Array.isArray(x) ? x.length : null
    },
    1,
    99
  ),
  toJSONString: def('toJSONString', '.', S, (v, a, _r, env) => jsonValue(v[0], (a[0] as Arg).type, { quote64: true, tz: env.tz })),
  arrayPopBack: def(
    'arrayPopBack',
    'a',
    (a) => (a[0] as Arg).type,
    (v) => (v[0] as unknown[]).slice(0, -1)
  ),
  arrayResize: {
    ...def(
      'arrayResize',
      'an.',
      (a, env) => {
        const t = bare((a[0] as Arg).type)
        // 23.3 accepts a Nullable size for a constant array and refuses it (48) otherwise; 24.x accepts it;
        // 25.8 and later call it an illegal argument.
        if (hasNullable((a[1] as Arg).type)) {
          const major = Number.parseInt(env?.version ?? '', 10)
          if (major >= 25) throw new CHError(43, 'arrayResize does not support a Nullable size')
          if (major < 24 && !a[0]?.konst) throw new CHError(48, 'arrayResize does not support a Nullable size')
        }
        if (!a[2]) return (a[0] as Arg).type
        // The fill value widens the element type.
        const el = isArray(t) ? inner(t) : T('Nothing')
        return { base: 'Array', args: [supertype([el, (a[2] as Arg).type]) ?? el] }
      },
      (v, _a, r) => {
        if (v.some((x) => x === null)) return null
        const arr = v[0] as unknown[]
        const n = toNumber(v[1])
        const m = Math.abs(n)
        if (m > 10_000_000) throw new CHError(128, `Too large array size: ${m}`)
        if (arr.length >= m) return n >= 0 ? arr.slice(0, m) : arr.slice(arr.length - m)
        const fill = Array(m - arr.length).fill(v.length > 2 ? v[2] : zero(inner(bare(r))))
        return n >= 0 ? [...arr, ...fill] : [...fill, ...arr]
      },
      2,
      3
    ),
    nulls: 'skip',
  },
  arrayDifference: def(
    'arrayDifference',
    'a',
    (a, env) => {
      const e = inner(bare((a[0] as Arg).type))
      const bits = INT_BITS[bare(e).base] as number
      // 23.3's array functions take 64-bit elements only.
      if (bits > 64 && env && Number.parseInt(env.version, 10) < 24)
        throw new CHError(43, `Illegal type ${typeToString(e)} of argument #1 of function arrayDifference`)
      // Unsigned elements widen to the next signed size, so a difference can be negative.
      return T(`Array(${typeToString(isInt(e) && isUnsigned(e) ? intType(true, bits > 64 ? bits : Math.min(bits * 2, 64)) : e)})`)
    },
    (v, _a, r) => {
      const out = inner(bare(r))
      if (!(isInt(bare(out)) || bare(out).base === 'Bool')) return (v[0] as number[]).map((x, i, arr) => (i ? Number(x) - Number(arr[i - 1]) : 0))
      // Differences are exact and wrap to the result width.
      const bits = INT_BITS[bare(out).base] ?? 64
      let prev: bigint | undefined
      return (v[0] as unknown[]).map((x) => {
        const cur = typeof x === 'bigint' ? x : BigInt(Math.trunc(toNumber(x)))
        const d = prev === undefined ? 0n : cur - prev
        prev = cur
        return narrow(isUnsigned(out) ? BigInt.asUintN(bits, d) : BigInt.asIntN(bits, d))
      })
    }
  ),
  leftUTF8: side('leftUTF8', true),
  rightUTF8: side('rightUTF8', false),
  overlay: overlay('overlay', false),
  overlayUTF8: overlay('overlayUTF8', true),
  splitByNonAlpha: splitter('splitByNonAlpha', /[\s!-/:-@[-`{-~]+/),
  splitByWhitespace: splitter('splitByWhitespace', /[ \t\n\v\f\r]+/),
  monthName: def('monthName', 't', S, (v, a, _r, env) => MONTHS[cal(v[0], (a[0] as Arg).type, env).m - 1] as string),
  dateName: def(
    'dateName',
    'sts',
    S,
    (v, a, _r, env) => {
      const unit = UNIT[(v[0] as string).toLowerCase()]
      if (!unit) throw new CHError(36, `Function dateName doesn't support ${v[0]} unit`)
      const c = cal(v[1], (a[1] as Arg).type, env, v[2])
      const days = Math.floor(c.local / DAY)
      return String(
        {
          year: c.y,
          quarter: Math.ceil(c.m / 3),
          month: MONTHS[c.m - 1],
          week: weekIn(v[1], a.slice(1), 3, v[2], env),
          dayofyear: days - utcDay(c.y) + 1,
          day: c.d,
          weekday: WEEKDAYS[c.dow - 1],
          hour: c.h,
          minute: c.mi,
          second: c.s,
        }[unit]
      )
    },
    2,
    3
  ),
  toYearWeek: def(
    'toYearWeek',
    'Tns',
    U32,
    (v, a, _r, env) => {
      const mode = toNumber(v[1] ?? 0)
      // Modes 8 and 9 name the week-year themselves (the week containing January 1).
      if (mode >= 8) {
        const c = cal(v[0], (a[0] as Arg).type, env, v[2])
        const [y, w] = weekOf(Math.floor(c.local / DAY), mode)
        return y * 100 + w
      }
      const w = weekIn(v[0], a, mode | 2, v[2], env)
      const c = cal(v[0], (a[0] as Arg).type, env, v[2])
      // A week at the edge of the year can belong to the neighbouring one.
      return (c.y + (c.m === 1 && w >= 52 ? -1 : c.m === 12 && w === 1 ? 1 : 0)) * 100 + w
    },
    1,
    3
  ),
  toLastDayOfMonth: def(
    'toLastDayOfMonth',
    'ts',
    (a) => T(bare((a[0] as Arg).type).base === 'Date32' ? 'Date32' : 'Date'),
    (v, a, _r, env) => {
      const c = cal(v[0], (a[0] as Arg).type, env, v[1])
      return utcDay(c.y, c.m, 0)
    },
    1,
    2
  ),
  // Weeks start on Monday and 1970-01-01 was a Thursday. The server divides as C++ does:
  // before the epoch a negative quotient truncates toward zero, it does not floor.
  toRelativeWeekNum: def(
    'toRelativeWeekNum',
    'ts',
    U32,
    (v, a, _r, env) => {
      const n = Math.trunc((dayNum(v[0], a, env, v[1]) + 3) / 7)
      const t = bare((a[0] as Arg).type)
      const [maj, min] = env.version.split('.').map(Number)
      // From 26.10 the Int64 (DateTime64) and Int32 (Date32) overloads clamp the
      // week number to [0, UInt16 max] like ToStartOfDayImpl; pre-epoch dates wrap.
      if ((maj as number) > 26 || ((maj as number) === 26 && (min as number) >= 10))
        if (t.base === 'DateTime64' || t.base === 'Date32') return Math.min(Math.max(n, 0), 65535)
      return n
    },
    1,
    2
  ),
  addMicroseconds: addFraction('addMicroseconds', 1e-6, 6),
  addMilliseconds: addFraction('addMilliseconds', 1e-3, 3),
  toDateTime32: def(
    'toDateTime32',
    '.s',
    (a) => {
      const tz = (a[1]?.value as string) ?? typeTimezone((a[0] as Arg).type)
      return T(tz ? `DateTime('${tz}')` : 'DateTime')
    },
    (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const x = KINDS.T?.(t) ? toEpochSeconds(v[0], t, (a[1]?.value as string) ?? typeTimezone(t) ?? env.tz) : toNumber(v[0])
      return Math.min(Math.max(Math.floor(x), 0), 4294967295)
    },
    1,
    2
  ),
  toUUIDOrDefault: { ...def('toUUIDOrDefault', '..', T('UUID'), (v) => uuidText(v[0]) ?? (v[1] as string) ?? ZERO_UUID, 1, 2), nulls: 'skip' },
  UUIDStringToNum: def(
    'UUIDStringToNum',
    'sn',
    (a, env) => {
      // The variant picks the byte order of the whole column, so it must be constant.
      if (a[1] && !a[1].konst)
        throw new CHError(Number.parseInt(env?.version ?? '', 10) < 24 ? 69 : 44, 'Second argument of function UUIDStringToNum must be constant')
      return T('FixedString(16)')
    },
    (v) => {
      const bytes = (uuidText(v[0])?.replace(/-/g, '') ?? '0'.repeat(32)).match(/../g) ?? []
      const b = bytes.map((h) => Number.parseInt(h, 16))
      return bytesString(Uint8Array.from(v[1] === 2 ? swapGroups(b) : b))
    },
    1,
    2
  ),
}
