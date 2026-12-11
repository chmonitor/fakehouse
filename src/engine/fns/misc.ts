// Other functions: pointInPolygon, geohash, colour spaces, AUC, JSON extraction, HTML text, UTF8 and overlay helpers, name/date helpers, partitionId, ...
// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { jsonValue } from '../../formats/values'
import {
  bare,
  type CHType,
  dt64Precision,
  enumValues,
  INT_BITS,
  inner,
  intType,
  isArray,
  isDate,
  isInt,
  isNothing,
  isNumber,
  isStringType,
  isTimeLike,
  isTuple,
  isUnsigned,
  stripLC,
  T,
  tupleElements,
  typeTimezone,
  typeToString,
} from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { civil, DAY, formatDate, parseDate, parseDateTime, toEpochSeconds, toNumber, tzOffset } from '../values'
import { DATES_FUNCTIONS } from './dates'
import { AS, F64, MONTHS, S, U32 } from './util'

const utcDay = (y: number, m = 0, d = 1) => Date.UTC(y, m, d) / 1000 / DAY

const KINDS: Record<string, (t: CHType) => boolean> = {
  s: isStringType,
  n: isNumber,
  a: isArray,
  t: isTimeLike,
  T: (t) => isTimeLike(t) || isStringType(t),
}

/** Wrong argument count is error 42; `kinds` has a letter per position (see KINDS, else any type), a wrong kind is error 43. */
function def(name: string, kinds: string, ret: CHType | ((a: Arg[]) => CHType), run: ScalarDef['run'], lo = kinds.length, hi = kinds.length): ScalarDef {
  return {
    ret: (a) => {
      if (a.length < lo || a.length > hi) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      a.forEach((x, i) => {
        const ok = KINDS[kinds[i] as string]
        if (ok && !isNothing(x.type) && !ok(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function ${name}`)
      })
      return typeof ret === 'function' ? ret(a) : ret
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
  def(name, 'sn', S, (v) => {
    const c = [...(v[0] as string)]
    const n = toNumber(v[1])
    return (left ? (n >= 0 ? c.slice(0, n) : c.slice(0, n)) : n >= 0 ? c.slice(Math.max(0, c.length - n)) : c.slice(-n)).join('')
  })

const overlay = (name: string, utf8: boolean) =>
  def(
    name,
    'ssnn',
    S,
    (v) => {
      const c = utf8 ? [...(v[0] as string)] : (v[0] as string).split('')
      const r = utf8 ? [...(v[1] as string)] : (v[1] as string).split('')
      const off = toNumber(v[2])
      const at = off > 0 ? off - 1 : off < 0 ? c.length + off : 0
      c.splice(Math.max(0, at), v[3] === undefined ? r.length : toNumber(v[3]), ...r)
      return c.join('')
    },
    3,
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
        .slice(0, v[1] === undefined ? undefined : toNumber(v[1]) || undefined),
    1,
    2
  )

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decodeHtml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m)
  )

/** The elements' type of an array argument. */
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

/** arrayROCAUC and arrayAUCPR: walk the scores from the highest, ties as one step; ROC sums trapezoids, PR weights precision by the recall gained. */
function auc(name: string, roc: boolean, max?: number): ScalarDef {
  const at = roc ? 3 : 2
  return def(
    name,
    'aa',
    (a) => {
      a.slice(0, 2).forEach((x, i) => {
        const e = elem(x)
        if (!isNumber(e) && !e.base.startsWith('Enum')) throw illegal(name, i, x.type)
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
      const pos = (x: unknown) => (en ? (en.get(x as string) as number) : Number(x)) > 0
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
    (a) => {
      const t = (a[0] as Arg).type
      const tz = (a[2]?.value as string) ?? typeTimezone(t)
      return T(`DateTime64(${Math.max(bare(t).base === 'DateTime64' ? dt64Precision(t) : 0, min)}${tz ? `, '${tz}'` : ''})`)
    },
    (v, a, r, env) => {
      const t = (a[0] as Arg).type
      const k = 10 ** dt64Precision(r)
      return Math.round((toEpochSeconds(v[0], t, (v[2] as string) ?? typeTimezone(t) ?? env.tz) + toNumber(v[1]) * unit) * k) / k
    },
    2,
    3
  )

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
      const k = ci ? Object.keys(x).find((o) => o.toLowerCase() === p.toLowerCase()) : p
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
    const s = typeof x === 'string' ? x : x === undefined || x === null ? '' : JSON.stringify(x)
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

/** JSONExtract(json, path..., 'Type'). */
const jsonExtract = (name: string, ci: boolean): ScalarDef => {
  const typeOf = (a: Arg[]) => {
    const last = a[a.length - 1] as Arg
    if (!last.konst || !isStringType(last.type)) throw illegal(name, a.length - 1, last.type)
    return T(String(last.value))
  }
  return def(name, 's', typeOf, (v, a) => jsonTo(jsonAt(v[0] as string, v.slice(1, -1), ci), typeOf(a)) ?? zero(typeOf(a)), 2, 99)
}

/** The JSONExtract* family: [name suffix, result type, conversion of the extracted value]. */
const JSON_KINDS: [string, CHType, (x: unknown) => unknown][] = [
  ['String', S, (x) => (typeof x === 'string' ? x : typeof x === 'number' || typeof x === 'boolean' ? String(x) : '')],
  ['Int', T('Int64'), (x) => Math.trunc(jsonNum(x) ?? 0)],
  ['UInt', T('UInt64'), (x) => Math.max(0, Math.trunc(jsonNum(x) ?? 0))],
  ['Float', F64, (x) => jsonNum(x) ?? 0],
  ['Bool', T('UInt8'), (x) => (x === true ? 1 : 0)],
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
const jsonFamily = () =>
  Object.fromEntries(
    JSON_KINDS.flatMap(([kind, ret, conv]) =>
      [false, true]
        .filter((ci) => ci || !JSON_PLAIN.has(kind))
        .map((ci) => {
          const name = `JSONExtract${kind}${ci ? 'CaseInsensitive' : ''}`
          return [name, def(name, 's', ret, (v) => conv(jsonAt(v[0] as string, v.slice(1), ci)), 1, 99)]
        })
    )
  )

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
      if (scale && !isInt(scale.type)) throw illegal(name, 1, scale.type)
      if (zone && !isStringType(zone.type)) throw illegal(name, 2, zone.type)
      for (const x of [scale, zone]) if (x && !x.konst) throw new CHError(44, `Argument of function ${name} must be constant`)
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
      if (frac.length > 18) throw new CHError(6, `Cannot parse DateTime: ${text}`)
      return secs + Math.floor(Number(`0.${frac}`) * 10 ** p) / 10 ** p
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
  [1.9779984951, -2.428592205, 0.4505937099],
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
        const lms = mul(UNLAB, [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)]).map((e) => e ** 3)
        return mul(UNLMS, lms).map((e) => 255 * Math.min(Math.max(e, 0), 1) ** (1 / g))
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
      return c > 1e-4 ? [L, c, ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360] : [L, 0, 0]
    },
    1,
    2
  )

/** getTypeSerializationStreams: the stream names of a type; a constant String argument names the type. */
function streams(t: CHType, path: string[] = []): string[] {
  const b = stripLC(t)
  const at = (...p: string[]) => `{${[...path, ...p].join(', ')}}`
  const deeper = (x: CHType, ...p: string[]) => streams(x, [...path, ...p])
  if (t.base === 'LowCardinality') return [at('DictionaryKeys'), at('DictionaryIndexes')]
  if (b.base === 'Nullable') return [at('NullMap'), ...deeper(inner(b), 'NullableElements')]
  if (isArray(b)) return [at('ArraySizes'), ...deeper(inner(b), 'ArrayElements')]
  if (b.base === 'Map')
    return [at('ArraySizes'), ...deeper(inner(b, 0), 'ArrayElements', 'TupleElement(keys)'), ...deeper(inner(b, 1), 'ArrayElements', 'TupleElement(values)')]
  if (isTuple(b)) return tupleElements(b).flatMap((e, i) => deeper(e.type, `TupleElement(${e.name ?? i + 1})`))
  return [...(b.base === 'String' ? [at('InlinedStringSizes()')] : []), at('Regular')]
}

/** One partitionId key part; the others are hashed on the server (sipHash128 of the serialised value). */
function partKey(v: unknown, t: CHType): string {
  const b = bare(t).base
  if (isInt(t) || b === 'Bool' || b === 'DateTime') return b === 'Bool' ? (v ? '1' : '0') : String(v)
  if (isDate(t)) return formatDate(v as number).replace(/-/g, '')
  if (b === 'IPv4') return String((v as string).split('.').reduce((n, x) => n * 256 + Number(x), 0))
  throw new CHError(48, `fakehouse cannot hash a ${typeToString(t)} for partitionId`)
}

/** dumpColumnStructure's column description: each type's column class with its row count (a Date is a UInt16 column, a Decimal(18, 3) a Decimal64). */
function dump(t: CHType, vals: unknown[]): string {
  const b = bare(t)
  const n = vals.length
  const rest = (...parts: string[]) => `${b.base}(size = ${n}, ${parts.join(', ')})`
  // bare() would strip the Nullable.
  if (stripLC(t).base === 'Nullable') return `Nullable(size = ${n}, ${dump(inner(stripLC(t)), vals)}, UInt8(size = ${n}))`
  if (b.base === 'Array') return rest(`UInt64(size = ${n})`, dump(inner(b), vals.flat()))
  if (b.base === 'Tuple')
    return rest(
      ...tupleElements(b).map((e, i) =>
        dump(
          e.type,
          vals.map((x) => (x as unknown[])[i])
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

export const MISC_FUNCTIONS: Record<string, ScalarDef> = {
  pointInPolygon: {
    ret: (a) => {
      if (a.length < 2) throw new CHError(35, `Number of arguments for function pointInPolygon doesn't match: passed ${a.length}`)
      if (!isTuple((a[0] as Arg).type)) throw illegal('pointInPolygon', 0, (a[0] as Arg).type)
      a.slice(1).forEach((x, i) => {
        if (!isArray(x.type)) throw illegal('pointInPolygon', i + 1, x.type)
      })
      return T('UInt8')
    },
    run: (v) => {
      const [x, y] = (v[0] as unknown[]).map(toNumber) as [number, number]
      // Every array is a ring or a polygon (array of rings); the first ring is the outline, the rest are holes.
      const [outer, ...holes] = v.slice(1).flatMap((r) => (Array.isArray((r as unknown[][])[0]?.[0]) ? (r as unknown[]).map(ringOf) : [ringOf(r)]))
      return outer && locate(x, y, outer) && holes.every((h) => locate(x, y, h) !== 1) ? 1 : 0
    },
  },
  extractTextFromHTML: def('extractTextFromHTML', 's', S, (v) =>
    decodeHtml((v[0] as string).replace(/<(script|style)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[^>]*>/gi, ' '))
      .replace(/\s+/g, ' ')
      .trim()
  ),
  decodeHTMLComponent: def('decodeHTMLComponent', 's', S, (v) => decodeHtml(v[0] as string)),
  dumpColumnStructure: {
    ...def('dumpColumnStructure', '.', S, (v, a) => {
      const x = a[0] as Arg
      return `${typeToString(x.type)}, ${x.konst ? `Const(size = 1, ${dump(x.type, v)})` : dump(x.type, v)}`
    }),
    nulls: 'skip',
  },
  partitionId: {
    ret: (a) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function partitionId doesn't match: passed 0")
      return S
    },
    run: (v, a) => v.map((x, i) => partKey(x, (a[i] as Arg).type)).join('-'),
  },
  arrayROCAUC: auc('arrayROCAUC', true),
  arrayAUC: auc('arrayAUC', true, 2),
  arrayAUCPR: auc('arrayAUCPR', false),
  ...Object.fromEntries(
    [false, true].flatMap((us) => ['', 'OrNull', 'OrZero'].map((s) => [`parseDateTime64BestEffort${us ? 'US' : ''}${s}`, bestEffort64(us, s)]))
  ),
  getTypeSerializationStreams: {
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function getTypeSerializationStreams doesn't match: passed ${a.length}`)
      return AS
    },
    run: (v, a) => streams(isStringType((a[0] as Arg).type) ? T(String(v[0])) : (a[0] as Arg).type),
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
      const [x0, x1] = [geoIndex(toNumber(v[0]), 180, lonBits), geoIndex(toNumber(v[2]), 180, lonBits)]
      const [y0, y1] = [geoIndex(toNumber(v[1]), 90, latBits), geoIndex(toNumber(v[3]), 90, latBits)]
      const n = Math.max(0, x1 - x0 + 1) * Math.max(0, y1 - y0 + 1)
      if (n > 10_000_000) throw new CHError(128, `Result of function geohashesInBox is too large: ${n} items`)
      const out: string[] = []
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(geoCell(x, y, p))
      return out
    }
  ),
  colorSRGBToOKLCH: colour('colorSRGBToOKLCH', true),
  colorOKLCHToSRGB: colour('colorOKLCHToSRGB', false),
  JSONExtract: jsonExtract('JSONExtract', false),
  JSONExtractCaseInsensitive: jsonExtract('JSONExtractCaseInsensitive', true),
  ...jsonFamily(),
  regexpQuoteMeta: def('regexpQuoteMeta', 's', S, (v) => (v[0] as string).replace(/[|()^$.[\]?*+{}:-]/g, '\\$&').replace(/\0/g, '\\0')),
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
      (a) => (a[2] && isNothing(elem(a[0] as Arg)) ? T(`Array(${typeToString(a[2].type)})`) : (a[0] as Arg).type),
      (v, a, r, env) => {
        if (v.some((x) => x === null)) return null
        // 23.3 does not take a Nullable size.
        if (Number.parseInt(env.version, 10) < 24 && stripLC((a[1] as Arg).type).base === 'Nullable')
          throw new CHError(48, 'arrayResize does not support a Nullable size')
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
    (a) => {
      const e = inner(bare((a[0] as Arg).type))
      // Unsigned elements widen to the next signed size, so a difference can be negative.
      return T(`Array(${typeToString(isInt(e) && isUnsigned(e) ? intType(true, Math.min((INT_BITS[bare(e).base] as number) * 2, 64)) : e)})`)
    },
    (v) => (v[0] as number[]).map((x, i, arr) => (i ? Number(x) - Number(arr[i - 1]) : 0))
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
      const w = weekIn(v[0], a, toNumber(v[1] ?? 0) | 2, v[2], env)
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
  // Weeks start on Monday and 1970-01-01 was a Thursday.
  toRelativeWeekNum: def('toRelativeWeekNum', 'ts', U32, (v, a, _r, env) => Math.floor((dayNum(v[0], a, env, v[1]) + 3) / 7), 1, 2),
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
    T('FixedString(16)'),
    (v) => (uuidText(v[0])?.replace(/-/g, '') ?? '0'.repeat(32)).replace(/../g, (h) => String.fromCharCode(Number.parseInt(h, 16))),
    1,
    2
  ),
}
