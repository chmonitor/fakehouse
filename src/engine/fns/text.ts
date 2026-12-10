// String and array functions: padding, repeat, substring counting and search, UTF-8 checks, splitting, array set operations, ...
// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
// arrayReduce also imports ../aggregates: that cycle is safe because aggregates only uses functions.ts inside function bodies.
import { CHError } from '../../errors'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  hasNullable,
  INT_BITS,
  inner,
  intType,
  isArray,
  isDecimal,
  isFloat,
  isInt,
  isNothing,
  isStringType,
  isUnsigned,
  makeNullable,
  stripNullable,
  T,
  typeToString,
} from '../../types'
import { aggregateType, resolveAggregate, runAggregate } from '../aggregates'
import type { Arg, ScalarDef } from '../functions'
import { valueText } from '../text'
import { compareValues, toNumber, valueKey } from '../values'

const S = T('String')
const U8 = T('UInt8')
const U64 = T('UInt64')
const F64 = T('Float64')
const AS = T('Array(String)')
const AU64 = T('Array(UInt64)')

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const enc = new TextEncoder()
const dec = new TextDecoder()
const narrow = (n: bigint): number | bigint => (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n)
const lower = (s: string, ci: boolean) => (ci ? s.toLowerCase() : s)

const fixed =
  (t: CHType): ScalarDef['ret'] =>
  () =>
    t

/** Result type `ret` once the arguments at `pos` pass `ok`; the server's "Illegal type" error otherwise. */
const typed =
  (fn: string, ret: CHType | ((a: Arg[]) => CHType), ok: (t: CHType) => boolean, ...pos: number[]): ScalarDef['ret'] =>
  (a) => {
    for (const i of pos) {
      const t = a[i]?.type
      if (t && !isNothing(t) && !ok(t)) throw new CHError(43, `Illegal type ${typeToString(t)} of argument #${i + 1} of function ${fn}`)
    }
    return typeof ret === 'function' ? ret(a) : ret
  }
const strs = (fn: string, ret: CHType, ...pos: number[]) => typed(fn, ret, isStringType, ...pos)
const arrs = (fn: string, ret: CHType | ((a: Arg[]) => CHType), ...pos: number[]) => typed(fn, ret, isArray, ...pos)

const rxCache = new Map<string, RegExp>()
/** RE2 pattern as a JS RegExp; RE2's leading (?ims) flags are the only syntax translated. */
function rx(p: string, flags = 'u'): RegExp {
  const key = flags + p
  let r = rxCache.get(key)
  if (!r) {
    const m = /^\(\?([ims]+)\)/.exec(p)
    try {
      r = new RegExp(m ? p.slice(m[0].length) : p, flags + (m ? m[1] : ''))
    } catch (e) {
      throw new CHError(427, `OptimizedRegularExpression: cannot compile re2: ${p}, error: ${(e as Error).message}`)
    }
    rxCache.set(key, r)
  }
  r.lastIndex = 0
  return r
}

/** Unsigned bit pattern of a number as stored in its column type (two's complement for signed, IEEE bits for floats). */
function bitsOf(x: unknown, t: CHType): bigint {
  const b = bare(t)
  if (isFloat(b)) {
    const view = new DataView(new ArrayBuffer(8))
    if (b.base === 'Float32') view.setFloat32(0, Number(x))
    else view.setFloat64(0, Number(x))
    return b.base === 'Float32' ? BigInt(view.getUint32(0)) : view.getBigUint64(0)
  }
  return BigInt.asUintN(INT_BITS[b.base] ?? 8, BigInt(x as bigint))
}
const numericOnly = (t: CHType) => isInt(t) || isFloat(t) || bare(t).base === 'Bool'

/** Code points, or bytes for the non-UTF8 variants (padding cuts there, as the server does). */
const units = (utf8: boolean) =>
  utf8
    ? ([(s: string) => [...s], (a: unknown[]) => a.join('')] as const)
    : ([(s: string) => Array.from(enc.encode(s)), (a: unknown[]) => dec.decode(Uint8Array.from(a as number[]))] as const)

/** Text before the count-th delimiter (after the |count|-th from the end when negative). */
function substringIndex(): ScalarDef {
  return {
    args: [3, 3],
    ret: strs('substringIndex', S, 0, 1),
    run: (v) => {
      const parts = str(v[0]).split(str(v[1]))
      const n = toNumber(v[2])
      return n >= 0 ? parts.slice(0, n).join(str(v[1])) : parts.slice(Math.max(parts.length + n, 0)).join(str(v[1]))
    },
    lc: true,
  }
}

function pad(left: boolean, utf8: boolean): ScalarDef {
  const [split, join] = units(utf8)
  return {
    args: [2, 3],
    ret: strs(`${left ? 'left' : 'right'}Pad${utf8 ? 'UTF8' : ''}`, S, 0),
    run: (v) => {
      const a = split(str(v[0]))
      const n = toNumber(v[1])
      if (a.length >= n) return join(a.slice(0, n))
      const p = split(v[2] === undefined ? ' ' : str(v[2]))
      if (!p.length) return join(a)
      const fill = Array.from({ length: n - a.length }, (_, i) => p[i % p.length])
      return join(left ? [...fill, ...a] : [...a, ...fill])
    },
  }
}

/** Needle positions (0-based, -1 when absent) of every needle, as literals or as regular expressions. */
const positions = (h: string, needles: unknown[], re: boolean, ci: boolean) =>
  (needles as string[]).map((n) => (re ? h.search(rx(n, ci ? 'ui' : 'u')) : lower(h, ci).indexOf(lower(n, ci))))

const multiKinds: Record<string, [CHType, (p: number[]) => unknown]> = {
  Any: [U8, (p) => (p.some((x) => x >= 0) ? 1 : 0)],
  Index: [U64, (p) => 1 + p.indexOf(Math.min(...p.filter((x) => x >= 0)))],
  FirstPosition: [U64, (p) => 1 + Math.min(...p.filter((x) => x >= 0), -2)],
  AllIndices: [AU64, (p) => p.flatMap((x, i) => (x >= 0 ? [i + 1] : []))],
}
function multi(name: string, kind: string, re: boolean, ci: boolean): ScalarDef {
  const [ret, pick] = multiKinds[kind] as [CHType, (p: number[]) => unknown]
  return {
    args: [2, 2],
    ret: (a) => {
      strs(name, ret, 0)(a)
      return arrs(name, ret, 1)(a)
    },
    run: (v) => pick(positions(str(v[0]), v[1] as unknown[], re, ci)),
  }
}

/** Non-overlapping occurrences of `n` in `h` from 1-based `start`. */
function countSub(h: string, n: string, start: number): number {
  if (!n) return 0
  let c = 0
  let i = h.indexOf(n, Math.max(start - 1, 0))
  for (; i >= 0; i = h.indexOf(n, i + n.length)) c++
  return c
}

function subsequence(h: string, n: string): number {
  let j = 0
  for (let i = 0; i < h.length && j < n.length; i++) if (h[i] === n[j]) j++
  return j === n.length ? 1 : 0
}

const popcount = (n: bigint) => {
  let c = 0
  for (; n; n >>= 1n) c += Number(n & 1n)
  return c
}

const decimalBits = (t: CHType) => {
  const p = Number(/\((\d+)/.exec(typeToString(t))?.[1])
  return p <= 9 ? 32 : p <= 18 ? 64 : p <= 38 ? 128 : 256
}
const widthOf = (t: CHType) => (isDecimal(t) ? decimalBits(t) : isFloat(t) ? 64 : (INT_BITS[t.base] ?? 8))
const inRange = (n: bigint, t: CHType) => (isUnsigned(t) ? BigInt.asUintN(widthOf(t), n) : BigInt.asIntN(widthOf(t), n)) === n

/** gcd/lcm give an integer type twice as wide as the operands (at most 64 bits); integer division the dividend's width. */
function intRet(fn: string, div: boolean): ScalarDef['ret'] {
  return typed(
    fn,
    (a) => {
      const [x, y] = a.map((p) => bare(p.type)) as [CHType, CHType]
      const signed = [x, y].some((t) => !isUnsigned(t) && t.base !== 'Bool')
      const float = [x, y].some(isFloat)
      return intType(signed, div ? (float ? 64 : widthOf(x)) : Math.min(64, 2 * Math.max(widthOf(x), widthOf(y))))
    },
    div ? (t) => numericOnly(t) || isDecimal(t) : (t) => isInt(t) || bare(t).base === 'Bool',
    0,
    1
  )
}
const big = (x: unknown) => BigInt(typeof x === 'number' ? Math.trunc(x) : (x as bigint))

/** The result and the absolute operands must fit the result type, else the server reports an intermediate overflow. */
function checked(r: bigint, ret: CHType, a: bigint, b: bigint): bigint {
  const t = bare(ret)
  if (![r < 0n ? -r : r, a < 0n ? -a : a, b < 0n ? -b : b].every((n) => inRange(n, t))) throw new CHError(407, 'Intermediate result overflow')
  return r < 0n ? -r : r
}

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a
  b = b < 0n ? -b : b
  while (b) [a, b] = [b, a % b]
  return a
}

/** ln|Gamma(x)|: reflection below 0.5, upward shift to 15, then the Stirling series. */
function lgamma(x: number): number {
  if (x === 1 || x === 2) return 0
  if (Number.isNaN(x)) return x
  if (x <= 0 && Number.isInteger(x)) return Number.POSITIVE_INFINITY
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x)
  let shift = 0
  let y = x
  for (; y < 15; y++) shift += Math.log(y)
  const z = 1 / (y * y)
  const series = (1 / 12 - z * (1 / 360 - z * (1 / 1260 - z * (1 / 1680 - z * (1 / 1188 - z * (691 / 360360 - z / 156)))))) / y
  return (y - 0.5) * Math.log(y) - y + 0.9189385332046727 + series - shift
}

function truncTo(x: unknown, digits: number, t: CHType): unknown {
  if (typeof x === 'bigint' || (isInt(t) && Number.isInteger(x))) {
    if (digits >= 0) return x
    const p = 10n ** BigInt(-digits)
    const r = (big(x) / p) * p
    return typeof x === 'bigint' ? r : Number(r)
  }
  if (typeof x !== 'number') return x
  const p = 10 ** digits
  return Math.trunc(x * p) / p
}

/** Column class names for the types whose column is not named after the type. */
const columnName = (t: CHType) =>
  typeToString(t)
    .replace(/Decimal\((\d+), \d+\)/g, (_m, p: string) => `Decimal${Number(p) <= 9 ? 32 : Number(p) <= 18 ? 64 : Number(p) <= 38 ? 128 : 256}`)
    .replace(/DateTime64\([^)]*\)/g, 'DateTime64')
    .replace(
      /\b(Date32|DateTime|Date|Bool)\b(\('[^']*'\))?/g,
      (_m, b: string) => ({ Date32: 'Int32', DateTime: 'UInt32', Date: 'UInt16', Bool: 'UInt8' })[b] as string
    )

/** East Asian wide and fullwidth characters take two terminal columns. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{20000}-\u{3fffd}]/gu

const XML_ENTITIES: Record<string, string> = { quot: '"', apos: "'", amp: '&', gt: '>', lt: '<' }

export const TEXT_FUNCTIONS: Record<string, ScalarDef> = {
  toValidUTF8: { args: [1, 1], ret: strs('toValidUTF8', S, 0), run: (v) => (str(v[0]) as unknown as { toWellFormed(): string }).toWellFormed(), lc: true },
  isValidUTF8: {
    args: [1, 1],
    ret: strs('isValidUTF8', U8, 0),
    run: (v) => (str(v[0]) === (str(v[0]) as unknown as { toWellFormed(): string }).toWellFormed() ? 1 : 0),
  },
  regexpExtract: {
    args: [2, 3],
    ret: strs('regexpExtract', S, 0, 1),
    run: (v) => {
      const m = rx(str(v[1])).exec(str(v[0]))
      const i = v[2] === undefined ? 1 : toNumber(v[2])
      if (!m) return ''
      if (i >= m.length && !(m.length === 1 && i <= 1)) throw new CHError(36, `Index ${i} is out of range for the groups of the regular expression`)
      return m[m.length === 1 ? 0 : i] ?? ''
    },
    lc: true,
  },
  REGEXP_REPLACE: {
    args: [3, 3],
    ret: strs('REGEXP_REPLACE', S, 0, 1, 2),
    run: (v) => str(v[0]).replace(rx(str(v[1]), 'gu'), (...m) => str(v[2]).replace(/\\(\d)/g, (_x, d: string) => str(m[Number(d)]))),
    lc: true,
  },
  splitByRegexp: {
    args: [2, 3],
    ret: (a) => typed('splitByRegexp', strs('splitByRegexp', AS, 0, 1)(a), isInt, 2)(a),
    run: (v) => {
      const s = str(v[1])
      const max = v[2] === undefined ? 0 : toNumber(v[2])
      const out: string[] = []
      if (!v[0]) out.push(...s)
      else {
        let from = 0
        for (const m of s.matchAll(rx(str(v[0]), 'gu'))) {
          if (!m[0]) continue
          out.push(s.slice(from, m.index))
          from = (m.index as number) + m[0].length
        }
        out.push(s.slice(from))
      }
      // max_substrings keeps the first pieces and drops the rest.
      return max > 0 ? out.slice(0, max) : out
    },
  },
  substringIndex: substringIndex(),
  substringIndexUTF8: substringIndex(),
  SUBSTRING_INDEX: substringIndex(),
  repeat: { args: [2, 2], ret: strs('repeat', S, 0), run: (v) => str(v[0]).repeat(Math.max(0, toNumber(v[1]))), lc: true },
  leftPad: pad(true, false),
  rightPad: pad(false, false),
  leftPadUTF8: pad(true, true),
  rightPadUTF8: pad(false, true),
  positionCaseInsensitiveUTF8: {
    args: [2, 3],
    ret: strs('positionCaseInsensitiveUTF8', U64, 0, 1),
    run: (v) => {
      const h = str(v[0]).toLowerCase()
      const start = v[2] === undefined ? 1 : toNumber(v[2])
      const i = h.indexOf(str(v[1]).toLowerCase(), Math.max(start - 1, 0))
      return i < 0 ? 0 : [...h.slice(0, i)].length + 1
    },
  },
  ngrams: {
    args: [2, 2],
    ret: strs('ngrams', AS, 0),
    run: (v) => {
      const cp = [...str(v[0])]
      const n = toNumber(v[1])
      return Array.from({ length: Math.max(0, cp.length - n + 1) }, (_, i) => cp.slice(i, i + n).join(''))
    },
  },
  tokens: {
    args: [1, 2],
    ret: strs('tokens', AS, 0),
    run: (v) =>
      str(v[0])
        .split(/[\s!-/:-@[-`{-~]+/)
        .filter(Boolean),
  },
  decodeXMLComponent: {
    args: [1, 1],
    ret: strs('decodeXMLComponent', S, 0),
    run: (v) =>
      str(v[0]).replace(/&(?:(quot|apos|amp|gt|lt)|#(\d+)|#x([\da-fA-F]+));/g, (m, e?: string, d?: string, h?: string) => {
        const code = e ? 0 : d ? Number(d) : Number.parseInt(h as string, 16)
        return e ? (XML_ENTITIES[e] as string) : code <= 0x10ffff ? String.fromCodePoint(code) : m
      }),
    lc: true,
  },

  arrayIntersect: {
    ret: (a) => {
      arrs('arrayIntersect', S, ...a.map((_, i) => i))(a)
      // The server types the result by the last array, nullable only when every array is.
      const elems = a.map((x) => inner(bare(x.type)))
      const last = stripNullable(elems[elems.length - 1] as CHType)
      return { base: 'Array', args: [elems.every(hasNullable) ? makeNullable(last) : last] }
    },
    // The server walks its hash set backwards for a single array.
    run: (v) => {
      const others = v.slice(1).map((a) => new Set((a as unknown[]).map(valueKey)))
      const seen = new Set<string>()
      const out = (v[0] as unknown[]).filter((x) => {
        const k = valueKey(x)
        if (seen.has(k) || !others.every((s) => s.has(k))) return false
        seen.add(k)
        return true
      })
      return v.length === 1 ? out.reverse() : out
    },
  },
  arrayCompact: {
    args: [1, 1],
    ret: arrs('arrayCompact', (a) => bare((a[0] as Arg).type), 0),
    run: (v) => (v[0] as unknown[]).filter((x, i, arr) => i === 0 || compareValues(x, arr[i - 1]) !== 0),
  },
  hasAll: {
    args: [2, 2],
    ret: arrs('hasAll', U8, 0, 1),
    run: (v) => {
      const have = new Set((v[0] as unknown[]).map(valueKey))
      return (v[1] as unknown[]).every((x) => have.has(valueKey(x))) ? 1 : 0
    },
  },
  hasSubstr: {
    args: [2, 2],
    ret: arrs('hasSubstr', U8, 0, 1),
    run: (v) => {
      const [h, n] = (v as unknown[][]).map((a) => a.map(valueKey)) as [string[], string[]]
      return h.some((_, i) => n.every((k, j) => h[i + j] === k)) || n.length === 0 ? 1 : 0
    },
  },
  arrayReduce: {
    args: [1, Number.POSITIVE_INFINITY],
    ret: (a) => {
      const name = a[0]?.konst && typeof a[0].value === 'string' ? a[0].value : undefined
      if (name === undefined) throw new CHError(44, 'First argument for function arrayReduce must be constant string: name of aggregate function')
      arrs('arrayReduce', S, ...a.slice(1).map((_, i) => i + 1))(a)
      const [fn, params] = parseAgg(name)
      const r = resolveAggregate(fn)
      if (!r) throw new CHError(63, `Aggregate function ${fn} is not found`)
      return aggregateType(
        r,
        a.slice(1).map((x) => inner(bare(x.type))),
        params
      )
    },
    run: (v, a, ret, env) => {
      const [fn, params] = parseAgg(String(v[0]))
      const cols = v.slice(1) as unknown[][]
      const n = Math.max(0, ...cols.map((c) => c.length))
      const rows = Array.from({ length: n }, (_, i) => cols.map((c) => c[i]))
      return runAggregate(
        resolveAggregate(fn)!,
        rows,
        params,
        a.slice(1).map((x) => inner(bare(x.type))),
        ret,
        env
      )
    },
  },

  bitCount: {
    args: [1, 1],
    ret: (a) => {
      const t = bare((a[0] as Arg).type)
      return isStringType(t) ? U64 : typed('bitCount', (INT_BITS[t.base] ?? 0) > 64 ? T('UInt16') : U8, numericOnly, 0)(a)
    },
    run: (v, a) => (typeof v[0] === 'string' ? enc.encode(v[0]).reduce((c, b) => c + popcount(BigInt(b)), 0) : popcount(bitsOf(v[0], (a[0] as Arg).type))),
  },
  bitPositionsToArray: {
    args: [1, 1],
    ret: typed('bitPositionsToArray', AU64, (t) => isInt(t) || bare(t).base === 'Bool', 0),
    run: (v, a) => {
      const bits = bitsOf(v[0], (a[0] as Arg).type)
      return Array.from({ length: 64 }, (_, i) => i).filter((i) => (bits >> BigInt(i)) & 1n)
    },
  },
  countDigits: {
    args: [1, 1],
    ret: typed('countDigits', U8, (t) => isInt(t) || isDecimal(t) || bare(t).base === 'Bool', 0),
    run: (v, a) => {
      const t = bare((a[0] as Arg).type)
      const n = isDecimal(t) ? BigInt(Math.round(Math.abs(Number(v[0])) * 10 ** decimalScale(t))) : big(v[0])
      return String(n < 0n ? -n : n).length
    },
  },
  visibleWidth: {
    args: [1, 1],
    nulls: 'skip',
    ret: fixed(U64),
    run: (v, a, _r, env) => {
      const text = v[0] === null ? 'NULL' : valueText(v[0], (a[0] as Arg).type, env.tz)
      return [...text].length + (text.match(WIDE) ?? []).length
    },
  },
  isConstant: { args: [1, 1], nulls: 'skip', lc: false, ret: fixed(U8), run: (_v, a) => ((a[0] as Arg).konst ? 1 : 0) },
  isNullable: { args: [1, 1], nulls: 'skip', lc: false, ret: fixed(U8), run: (_v, a) => (hasNullable((a[0] as Arg).type) ? 1 : 0) },
  toColumnTypeName: {
    args: [1, 1],
    nulls: 'skip',
    lc: false,
    ret: fixed(S),
    run: (_v, a) => {
      const { type, konst } = a[0] as Arg
      const name = columnName(type)
      return konst && type.base !== 'LowCardinality' ? `Const(${name})` : name
    },
  },
  defaultValueOfArgumentType: { args: [1, 1], nulls: 'skip', ret: (a) => (a[0] as Arg).type, run: (_v, a) => defaultValue((a[0] as Arg).type) },
  isInfinite: { args: [1, 1], ret: typed('isInfinite', U8, numericOnly, 0), run: (v) => (Math.abs(toNumber(v[0])) === Number.POSITIVE_INFINITY ? 1 : 0) },
  exp2: { args: [1, 1], ret: typed('exp2', F64, (t) => numericOnly(t) || isDecimal(t), 0), run: (v) => 2 ** toNumber(v[0]) },
  lgamma: { args: [1, 1], ret: typed('lgamma', F64, (t) => numericOnly(t) || isDecimal(t), 0), run: (v) => lgamma(toNumber(v[0])) },
  gcd: {
    args: [2, 2],
    ret: intRet('gcd', false),
    run: (v, _a, ret) => {
      const [a, b] = [big(v[0]), big(v[1])]
      return narrow(checked(gcd(a, b), ret, a, b))
    },
  },
  lcm: {
    args: [2, 2],
    ret: intRet('lcm', false),
    run: (v, _a, ret) => {
      const [a, b] = [big(v[0]), big(v[1])]
      const g = gcd(a, b)
      return narrow(checked(g ? (a / g) * b : 0n, ret, a, b))
    },
  },
  intDivOrZero: {
    args: [2, 2],
    ret: intRet('intDivOrZero', true),
    run: (v, a, ret) => {
      const dec = a.some((x) => isDecimal(x.type))
      const [x, y] = dec ? v.map(Number) : [big(v[0]), big(v[1])]
      if (!y) return 0
      const r = dec ? BigInt(Math.trunc(+((x as number) / (y as number)).toPrecision(12))) : (x as bigint) / (y as bigint)
      return inRange(r, bare(ret)) ? narrow(r) : 0
    },
  },
  trunc: {
    args: [1, 2],
    ret: (a) => (a[0] as Arg).type,
    run: (v, a) => truncTo(v[0], v[1] === undefined ? 0 : toNumber(v[1]), bare((a[0] as Arg).type)),
  },
}

for (const [suffix, ci] of [
  ['', false],
  ['CaseInsensitive', true],
  ['CaseInsensitiveUTF8', true],
] as const) {
  TEXT_FUNCTIONS[`countSubstrings${suffix}`] = {
    args: [2, 3],
    ret: strs(`countSubstrings${suffix}`, U64, 0, 1),
    run: (v) => countSub(lower(str(v[0]), ci), lower(str(v[1]), ci), v[2] === undefined ? 1 : toNumber(v[2])),
  }
}
for (const ci of [false, true]) {
  for (const utf8 of [false, true]) {
    const name = `hasSubsequence${ci ? 'CaseInsensitive' : ''}${utf8 ? 'UTF8' : ''}`
    TEXT_FUNCTIONS[name] = { args: [2, 2], ret: strs(name, U8, 0, 1), run: (v) => subsequence(lower(str(v[0]), ci), lower(str(v[1]), ci)) }
  }
}
for (const [suffix, ci] of [
  ['', false],
  ['CaseInsensitive', true],
  ['UTF8', false],
  ['CaseInsensitiveUTF8', true],
] as const) {
  for (const kind of ['Any', 'Index', 'FirstPosition'] as const) {
    const name = `multiSearch${kind === 'Any' ? 'Any' : kind === 'Index' ? 'FirstIndex' : 'FirstPosition'}${suffix}`
    TEXT_FUNCTIONS[name] = multi(name, kind, false, ci)
  }
}
TEXT_FUNCTIONS.multiMatchAny = multi('multiMatchAny', 'Any', true, false)
TEXT_FUNCTIONS.multiMatchAnyIndex = multi('multiMatchAnyIndex', 'Index', true, false)
TEXT_FUNCTIONS.multiMatchAllIndices = multi('multiMatchAllIndices', 'AllIndices', true, false)

/** 'quantiles(0.5, 0.9)' → ['quantiles', [0.5, 0.9]] */
function parseAgg(name: string): [string, unknown[]] {
  const m = /^(\w+)\s*\((.*)\)$/s.exec(name.trim())
  if (!m) return [name.trim(), []]
  return [m[1] as string, JSON.parse(`[${(m[2] as string).replace(/'/g, '"')}]`)]
}

// Calls with the wrong number of arguments fail in analysis with error 42.
for (const [name, def] of Object.entries(TEXT_FUNCTIONS)) {
  const { args, ret } = def
  if (args) {
    def.ret = (a) => {
      if (a.length < args[0] || a.length > args[1])
        throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}, should be ${args[0]}`)
      return ret(a)
    }
  }
}
