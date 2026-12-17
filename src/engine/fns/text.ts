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
  isTuple,
  isUnsigned,
  makeNullable,
  mostSubtype,
  supertype,
  T,
  typeToString,
} from '../../types'
import { aggregateType, resolveAggregate, runAggregate } from '../aggregates'
import type { Arg, Env, ScalarDef } from '../functions'
import { bytesString, stringBytes, validText, valueText } from '../text'
import { compareValues, roundDecimal, scaleRound, toNumber, valueKey } from '../values'
import { AS, enc, F64, narrow, S, U32, U64 } from './util'

const U8 = T('UInt8')
const AU64 = T('Array(UInt64)')

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const dec = new TextDecoder()
const lower = (s: string, ci: boolean) => (ci ? s.toLowerCase() : s)
/** max_substrings: keep the first n pieces; 0 or less keeps all. */
const cut = (xs: string[], m: unknown) => {
  const n = m === undefined ? 0 : toNumber(m)
  return n > 0 ? xs.slice(0, n) : xs
}

const fixed =
  (t: CHType): ScalarDef['ret'] =>
  () =>
    t

/** Result type `ret` once the arguments at `pos` pass `ok`; the server's "Illegal type" error otherwise. */
const typed =
  (fn: string, ret: CHType | ((a: Arg[], env?: Env) => CHType), ok: (t: CHType) => boolean, ...pos: number[]): ScalarDef['ret'] =>
  (a, env) => {
    for (const i of pos) {
      const t = a[i]?.type
      if (t && !isNothing(t) && !ok(t)) throw new CHError(43, `Illegal type ${typeToString(t)} of argument #${i + 1} of function ${fn}`)
    }
    return typeof ret === 'function' ? ret(a, env) : ret
  }
const strs = (fn: string, ret: CHType, ...pos: number[]) => typed(fn, ret, isStringType, ...pos)
const arrs = (fn: string, ret: CHType | ((a: Arg[]) => CHType), ...pos: number[]) => typed(fn, ret, isArray, ...pos)

const rxCache = new Map<string, RegExp>()
/** RE2 pattern as a JS RegExp; RE2's leading (?ims) flags are the only syntax translated. */
function rx(p: string, flags = 'u'): RegExp {
  let r = rxCache.get(flags + p)
  if (!r) {
    const m = /^\(\?([ims]+)\)/.exec(p)
    const all = [...new Set((flags + (m ? m[1] : '')).split(''))].join('')
    try {
      r = new RegExp(m ? p.slice(m[0].length) : p, all)
    } catch (e) {
      throw new CHError(427, `OptimizedRegularExpression: cannot compile re2: ${p}, error: ${(e as Error).message}`)
    }
    rxCache.set(flags + p, r)
  }
  r.lastIndex = 0
  return r
}

/**
 * RE2 reads a lone `)`, `]`, `{` or `}` as a literal (POSIX-style), while JS
 * rejects them in unicode mode. Escape only the closers that open nothing.
 */
function literalsForJs(p: string): string {
  let out = ''
  const stack: string[] = []
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string
    if (c === '\\') {
      out += c + (p[i + 1] ?? '')
      i++
    } else if (stack[stack.length - 1] === '[') {
      if (c === ']') stack.pop()
      out += c
    } else if (c === '[' || c === '(') {
      stack.push(c)
      out += c
    } else if (c === ')') {
      // RE2 stops at an unmatched ')': what came before it is the pattern.
      if (stack.pop() === '(') out += c
      else return out
    } else if (c === ']') {
      out += '\\]'
    } else if (c === '{') {
      const m = /^\{\d+(,\d*)?\}/.exec(p.slice(i))
      if (m) {
        out += m[0]
        i += m[0].length - 1
      } else out += '\\{'
    } else if (c === '}') {
      out += '\\}'
    } else out += c
  }
  return out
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
function substringIndex(utf8 = false): ScalarDef {
  return {
    args: [3, 3],
    ret: (a) => {
      const ret = strs('substringIndex', S, 0, 1)(a)
      const count = a[2]?.type
      if (count && !isNothing(count) && !(isInt(bare(count)) && (INT_BITS[bare(count).base] ?? 64) <= 64))
        throw new CHError(43, `Illegal type ${typeToString(count)} of argument #3 of function substringIndex`)
      const needle = a[1]
      if (needle && !isNothing(needle.type)) {
        if (!needle.konst) throw new CHError(44, 'Illegal column of argument #2 of function substringIndex')
        const n = str(needle.value)
        if ((utf8 ? [...n].length : enc.encode(n).length) !== 1)
          throw new CHError(36, `Invalid arguments of function substringIndex: separator must be a single character`)
      }
      return ret
    },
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
  (needles as string[]).map((n) => {
    if (!re) return lower(h, ci).indexOf(lower(n, ci))
    // Hyperscan compiles patterns as C strings (a NUL ends one) with HS_FLAG_DOTALL.
    return h.search(rx(n.split('\0')[0] as string, ci ? 'sui' : 'su'))
  })

const multiKinds: Record<string, [CHType, (p: number[]) => unknown]> = {
  Any: [U8, (p) => (p.some((x) => x >= 0) ? 1 : 0)],
  Index: [U64, (p) => 1 + p.indexOf(Math.min(...p.filter((x) => x >= 0)))],
  FirstPosition: [U64, (p) => 1 + Math.min(...p.filter((x) => x >= 0), -2)],
  AllIndices: [AU64, (p) => p.flatMap((x, i) => (x >= 0 ? [i + 1] : []))],
  AllPositions: [AU64, (p) => p.map((x) => x + 1)],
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
const decimalPrec = (t: CHType) => Number(/\((\d+)/.exec(typeToString(t))?.[1])
const widthOf = (t: CHType) => (isDecimal(t) ? decimalBits(t) : isFloat(t) ? 64 : (INT_BITS[t.base] ?? 8))
const inRange = (n: bigint, t: CHType) => (isUnsigned(t) ? BigInt.asUintN(widthOf(t), n) : BigInt.asIntN(widthOf(t), n)) === n

/** gcd/lcm give an integer type twice as wide as the operands (at most 64 bits); integer division the dividend's width. */
function intRet(fn: string, div: boolean): ScalarDef['ret'] {
  return typed(
    fn,
    (a, env) => {
      const [x, y] = a.map((p) => bare(p.type)) as [CHType, CHType]
      if (isDecimal(x) || isDecimal(y)) {
        // From 24.8 the result is a signed integer as wide as the first argument.
        if (Number.parseInt(env?.version ?? '', 10) >= 24) return intType(true, widthOf(x))
        // Before that, a float operand gives Float64 and decimals give a Decimal.
        if (isFloat(x) || isFloat(y)) return T('Float64')
        const decs = [x, y].filter(isDecimal)
        return T(`Decimal(${Math.max(...decs.map(decimalPrec))}, ${Math.max(...decs.map(decimalScale))})`)
      }
      const signed = [x, y].some((t) => !isUnsigned(t) && t.base !== 'Bool')
      const float = [x, y].some(isFloat)
      // gcd/lcm double the operand width, capped at 64 bits, but never narrow a 128-bit operand.
      const maxW = Math.max(widthOf(x), widthOf(y))
      return intType(signed, div ? (float ? 64 : widthOf(x)) : Math.max(maxW, Math.min(64, 2 * maxW)))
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
function lgamma(x: number, strict = false): number {
  if (strict && Number.isInteger(x) && x < 0) return Number.NaN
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
  if (isDecimal(t)) return roundDecimal(toNumber(x), digits, t, 'trunc')
  if (digits > 308 || digits < -308) throw new CHError(69, `Precision ${digits} is out of bounds`)
  if (typeof x === 'bigint' || (isInt(t) && Number.isInteger(x))) {
    if (digits >= 0) return x
    const p = 10n ** BigInt(-digits)
    const r = (big(x) / p) * p
    return typeof x === 'bigint' ? r : Number(r)
  }
  if (typeof x !== 'number') return x
  if (t.base === 'Float32') {
    const p = Math.fround(10 ** digits)
    return Math.fround(Math.trunc(Math.fround(x * p)) / p)
  }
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
  // Invalid byte runs are kept as surrogate escapes, which is exactly what toValidUTF8 replaces.
  toValidUTF8: {
    args: [1, 1],
    ret: strs('toValidUTF8', S, 0),
    run: (v) => (validText(str(v[0])) as unknown as { toWellFormed(): string }).toWellFormed(),
    lc: true,
  },
  isValidUTF8: {
    args: [1, 1],
    ret: strs('isValidUTF8', U8, 0),
    run: (v) => {
      const s = str(v[0])
      return /[\uDC80-\uDCFF]/.test(s) || s !== (s as unknown as { toWellFormed(): string }).toWellFormed() ? 0 : 1
    },
  },
  regexpExtract: {
    args: [2, 3],
    ret: (a) => {
      // Only String, with a constant pattern and an integer group index.
      for (const i of [0, 1]) {
        const t = a[i]?.type
        if (t && !isNothing(t) && bare(t).base !== 'String')
          throw new CHError(43, `Illegal type ${typeToString(t)} of argument #${i + 1} of function regexpExtract`)
      }
      if (a[1] && !isNothing(a[1].type) && !a[1].konst) throw new CHError(44, 'Illegal column of argument #2 of function regexpExtract')
      const it = a[2]?.type
      if (it && !isNothing(it) && !isInt(bare(it))) throw new CHError(43, `Illegal type ${typeToString(it)} of argument #3 of function regexpExtract`)
      return S
    },
    run: (v) => {
      const m = rx(str(v[1])).exec(str(v[0]))
      if (!m) return ''
      // Without an explicit index, 1 falls back to the whole match when the pattern has no groups.
      const explicit = v[2] !== undefined
      const i = explicit ? toNumber(v[2]) : 1
      if (explicit && (i < 0 || i >= m.length)) throw new CHError(353, `Index ${i} is out of range for the groups of the regular expression`)
      return m[Math.min(i, m.length - 1)] ?? ''
    },
    lc: true,
  },
  REGEXP_REPLACE: {
    args: [3, 3],
    ret: strs('REGEXP_REPLACE', S, 0, 1, 2),
    run: (v) => str(v[0]).replace(rx(str(v[1]), 'gu'), (...m) => str(v[2]).replace(/\\(\d)/g, (_x, d: string) => str(m[Number(d)]))),
    lc: true,
  },
  REGEXP_MATCHES: {
    args: [2, 2],
    ret: strs('REGEXP_MATCHES', U8, 0, 1),
    run: (v) => (rx(str(v[1])).test(str(v[0])) ? 1 : 0),
  },
  splitByRegexp: {
    args: [2, 3],
    ret: (a, env) => {
      const first = a[0]?.type
      if (first && !isNothing(first) && !isStringType(first) && Number.parseInt(env?.version ?? '', 10) >= 24)
        throw new CHError(44, `Illegal column of argument #1 of function splitByRegexp`)
      return typed('splitByRegexp', strs('splitByRegexp', AS, 0, 1)(a, env), isInt, 2)(a, env)
    },
    run: (v, _a, _r, env) => {
      const s = str(v[1])
      const max = v[2] === undefined ? 0 : toNumber(v[2])
      const out: string[] = []
      const p = str(v[0])
      // Before 26.x a pattern with a trailing backslash matched nothing instead of failing to compile.
      if (/(^|[^\\])(\\\\)*\\$/.test(p) && Number.parseInt(env.version, 10) < 26) return [s]
      if (!v[0]) out.push(...s)
      else {
        let from = 0
        for (const m of s.matchAll(rx(literalsForJs(p), 'gu'))) {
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
  substringIndexUTF8: substringIndex(true),
  SUBSTRING_INDEX: substringIndex(),
  repeat: {
    args: [2, 2],
    ret: strs('repeat', S, 0),
    run: (v) => {
      const s = str(v[0])
      const n = Math.max(0, toNumber(v[1]))
      // The server refuses a result past max_string_size (16 MiB) instead of exhausting memory.
      if (!(s.length * n <= 16 * 1024 * 1024)) throw new CHError(131, 'Too large string size')
      return s.repeat(n)
    },
    lc: true,
  },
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
      str(v[0]).replace(/&(?:(quot|apos|amp|gt|lt)|#(\d+)|#([xX])([\da-fA-F]+));/g, (m, e?: string, d?: string, _x?: string, h?: string) => {
        const code = e ? 0 : d ? Number(d) : Number.parseInt(h as string, 16)
        return e ? (XML_ENTITIES[e] as string) : code <= 0x10ffff ? String.fromCodePoint(code) : m
      }),
    lc: true,
  },

  arrayIntersect: {
    ret: (a) => {
      arrs('arrayIntersect', S, ...a.map((_, i) => i))(a)
      // The server's getReturnTypeImpl: an element type Nothing makes the result
      // Nothing, arrays made only of NULLs do not narrow it, and the rest is
      // getMostSubtype (the most specific type every argument converts to).
      const nested: CHType[] = []
      let hasNothing = false
      let hasOnlyNull = false
      for (const x of a) {
        const el = inner(bare(x.type))
        if (bare(el).base === 'Nothing') hasNothing = true
        else if (el.base === 'Nullable' && inner(el).base === 'Nothing') hasOnlyNull = true
        else nested.push(el)
      }
      if (hasNothing) return { base: 'Array', args: [T('Nothing')] }
      let el: CHType
      if (!nested.length) el = hasOnlyNull ? makeNullable(T('Nothing')) : T('Nothing')
      else {
        const st = mostSubtype(nested, true)
        if (!st) throw new CHError(386, `There is no common subtype for types ${nested.map(typeToString).join(', ')}`)
        el = st
      }
      // Only NULL is common with an array of NULLs, and the common type may not hold it.
      if (hasOnlyNull && !hasNullable(el) && !isNothing(el)) el = T('Nothing')
      return { base: 'Array', args: [el] }
    },
    // Before 24 the server walked its hash set backwards, which reverses the order.
    run: (v, _a, _r, env) => {
      const others = v.slice(1).map((a) => new Set((a as unknown[]).map(valueKey)))
      const seen = new Set<string>()
      const out = (v[0] as unknown[]).filter((x) => {
        const k = valueKey(x)
        if (seen.has(k) || !others.every((s) => s.has(k))) return false
        seen.add(k)
        return true
      })
      return Number.parseInt(env.version, 10) < 24 ? out.reverse() : out
    },
  },
  arrayCompact: {
    args: [1, 1],
    ret: arrs('arrayCompact', (a) => bare((a[0] as Arg).type), 0),
    run: (v) => (v[0] as unknown[]).filter((x, i, arr) => i === 0 || compareValues(x, arr[i - 1]) !== 0),
  },
  hasAll: {
    args: [2, 2],
    ret: (a) => {
      arrs('hasAll', U8, 0, 1)(a)
      const x = elem(a, 0)
      const y = elem(a, 1)
      if (!supertype([x, y])) throw new CHError(386, `There is no supertype for types ${typeToString(x)}, ${typeToString(y)}`)
      return U8
    },
    run: (v) => {
      const have = new Set((v[0] as unknown[]).map(valueKey))
      return (v[1] as unknown[]).every((x) => have.has(valueKey(x))) ? 1 : 0
    },
  },
  hasSubstr: {
    args: [2, 2],
    ret: (a) => {
      arrs('hasSubstr', U8, 0, 1)(a)
      const x = elem(a, 0)
      const y = elem(a, 1)
      if (!supertype([x, y])) throw new CHError(386, `There is no supertype for types ${typeToString(x)}, ${typeToString(y)}`)
      return U8
    },
    run: (v) => {
      const [h, n] = (v as unknown[][]).map((a) => a.map(valueKey)) as [string[], string[]]
      return h.some((_, i) => n.every((k, j) => h[i + j] === k)) || n.length === 0 ? 1 : 0
    },
  },
  arrayReduce: {
    args: [0, Number.POSITIVE_INFINITY],
    ret: (a, env) => {
      // 23.3 reports an arity error for no arguments, later versions an unsupported method.
      if (!a.length) throw new CHError(Number.parseInt(env?.version ?? '', 10) < 24 ? 42 : 35, 'Unsupported method for function arrayReduce')
      const name = a[0]?.konst && typeof a[0].value === 'string' ? a[0].value : undefined
      if (name === undefined) throw new CHError(44, 'First argument for function arrayReduce must be constant string: name of aggregate function')
      arrs('arrayReduce', S, ...a.slice(1).map((_, i) => i + 1))(a)
      const [fn, params] = parseAgg(name)
      const r = resolveAggregate(fn)
      if (!r) throw new CHError(63, `Aggregate function ${fn} is not found`)
      return aggregateType(
        r,
        a.slice(1).map((x) => inner(bare(x.type))),
        params,
        r.combinators.length,
        env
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

  // arrayReduceInRanges: one aggregate result per (offset, length) range, offset 1-based like arraySlice.
  arrayReduceInRanges: {
    args: [0, Number.POSITIVE_INFINITY],
    ret: (a, env) => {
      if (!a.length) throw new CHError(42, "Number of arguments for function arrayReduceInRanges doesn't match: passed 0")
      const name = a[0]?.konst && typeof a[0].value === 'string' ? a[0].value : undefined
      if (name === undefined) throw new CHError(44, 'First argument for function arrayReduceInRanges must be constant string: name of aggregate function')
      arrs('arrayReduceInRanges', S, ...a.slice(2).map((_, i) => i + 2))(a)
      const rng = bare((a[1] as Arg).type)
      if (!isArray(rng) || !isTuple(inner(rng)))
        throw new CHError(43, `Illegal type ${typeToString((a[1] as Arg).type)} of second argument for function arrayReduceInRanges`)
      const [fn, params] = parseAgg(name)
      const r = resolveAggregate(fn)
      if (!r) throw new CHError(63, `Aggregate function ${fn} is not found`)
      return {
        base: 'Array',
        args: [
          aggregateType(
            r,
            a.slice(2).map((x) => inner(bare(x.type))),
            params,
            r.combinators.length,
            env
          ),
        ],
      }
    },
    run: (v, a, ret, env) => {
      const [fn, params] = parseAgg(String(v[0]))
      const ranges = v[1] as [unknown, unknown][]
      const cols = v.slice(2) as unknown[][]
      const n = Math.max(0, ...cols.map((c) => c.length))
      const elem = inner(bare(ret))
      return ranges.map(([off, len]) => {
        const o = toNumber(off)
        // A positive offset counts from 1; a negative one from the end; anything before the start is empty.
        const start = o > 0 ? o - 1 : n + o
        const rows: unknown[][] = []
        if (start >= 0) for (let i = start; i < Math.min(n, start + toNumber(len)); i++) rows.push(cols.map((c) => c[i]))
        return runAggregate(
          resolveAggregate(fn)!,
          rows,
          params,
          a.slice(2).map((x) => inner(bare(x.type))),
          elem,
          env
        )
      })
    },
  },

  bitCount: {
    args: [1, 1],
    ret: (a, env) => {
      const t = bare((a[0] as Arg).type)
      if (t.base === 'FixedString') {
        // 23.3 has no FixedString overload; later ones count bits in a UInt16.
        if (Number.parseInt(env?.version ?? '', 10) < 24) throw new CHError(43, 'Illegal type FixedString of argument of function bitCount')
        return T('UInt16')
      }
      const wide = (INT_BITS[t.base] ?? 0) > 128 && Number.parseInt(env?.version ?? '', 10) >= 24
      return isStringType(t) ? U64 : typed('bitCount', wide ? T('UInt16') : U8, numericOnly, 0)(a)
    },
    run: (v, a, _r, env) => {
      if (typeof v[0] === 'string') return enc.encode(v[0]).reduce((c, b) => c + popcount(BigInt(b)), 0)
      const bits = bitsOf(v[0], (a[0] as Arg).type)
      // Before 24.1 bitCount looked at the low 64-bit limb of the wide types only.
      return popcount(Number.parseInt(env.version, 10) < 24 ? BigInt.asUintN(64, bits) : bits)
    },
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
      const n = isDecimal(t) ? scaleRound(toNumber(v[0]), decimalScale(t)) : big(v[0])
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
  lgamma: {
    args: [1, 1],
    ret: typed('lgamma', F64, (t) => numericOnly(t) || isDecimal(t), 0),
    run: (v, _a, _r, env) => lgamma(toNumber(v[0]), major(env) >= 25),
  },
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
      // A Decimal result (before 24.8) is a truncated decimal division.
      if (isDecimal(bare(ret))) {
        const f = 10 ** decimalScale(bare(ret))
        return Math.trunc(((x as number) / (y as number)) * f) / f
      }
      // With a float operand before 24.8 the result is Float64 and the division is not truncated.
      if (dec && bare(ret).base === 'Float64') return (x as number) / (y as number)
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
    def.ret = (a, env) => {
      if (a.length < args[0] || a.length > args[1])
        throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}, should be ${args[0]}`)
      return ret(a, env)
    }
  }
}

const existing = new Set(Object.keys(TEXT_FUNCTIONS))

const U16 = T('UInt16')
const AU32 = T('Array(UInt32)')
const major = (env: Env) => Number.parseInt(env.version, 10)

/** FixedString(N) values arrive without their trailing NULs; the server's functions see them. */
const padFixed = (s: string, a?: Arg) => (a?.type.base === 'FixedString' ? s.padEnd(Number(typeToString(a.type).slice(12, -1)), '\0') : s)

const define = (defs: Record<string, ScalarDef>) => Object.assign(TEXT_FUNCTIONS, defs)

function sfn(
  name: string,
  run: (s: string, v: unknown[], a: Arg[], env: Env) => unknown,
  ret: CHType = S,
  args: [number, number] = [1, 1],
  pos = [0]
): ScalarDef {
  return { args, ret: strs(name, ret, ...pos), run: (v, a, _r, env) => run(padFixed(str(v[0]), a[0]), v, a, env) }
}
const bytes = (s: string) => enc.encode(s)
/** The raw bytes of a String value: our strings keep one byte per code unit. */
const rawBytes = (s: string) => Array.from(s, (c) => c.charCodeAt(0) & 0xff)
/** Decoded bytes are a String like any other: invalid UTF-8 stays raw, not U+FFFD. */
const fromBytes = (b: ArrayLike<number>) => bytesString(Uint8Array.from(b))

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** Digits of the big-endian byte string in base `b`; null on a character outside the alphabet. */
function toBytes(s: string, alphabet: string): number[] | null {
  const base = BigInt(alphabet.length)
  let n = 0n
  for (const c of s) {
    const i = alphabet.indexOf(c)
    if (i < 0) return null
    n = n * base + BigInt(i)
  }
  const out: number[] = []
  for (; n > 0n; n >>= 8n) out.unshift(Number(n & 255n))
  return [...Array.from({ length: s.length - s.replace(/^1+/, '').length }, () => 0), ...out]
}
function base58(s: string): string {
  const b = stringBytes(s)
  let n = 0n
  for (const x of b) n = n * 256n + BigInt(x)
  let out = ''
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out
  const zeros = b.findIndex(Boolean)
  return '1'.repeat(zeros < 0 ? b.length : zeros) + out
}
/** Encode functions, and decode functions with their try variant (which answers '' where the server raises). */
function codec(name: string, encode: (s: string) => string, decode: (s: string, env: Env) => string | null) {
  TEXT_FUNCTIONS[name + 'Encode'] = sfn(name + 'Encode', encode)
  const fns = [name + 'Encode']
  for (const soft of [false, true]) {
    const fn = soft ? `try${(name[0] as string).toUpperCase()}${name.slice(1)}Decode` : `${name}Decode`
    fns.push(fn)
    TEXT_FUNCTIONS[fn] = sfn(fn, (s, _v, _a, env) => {
      const r = decode(s, env)
      if (r !== null) return r
      if (soft) return ''
      // Base58 reports BAD_ARGUMENTS before 25, INCORRECT_DATA after.
      throw new CHError(name === 'base58' && major(env) < 25 ? 36 : 117, 'Invalid encoded value, cannot be decoded')
    })
  }
  // Before 25 base58 rejects FixedString arguments.
  if (name !== 'base58') return
  for (const f of fns) {
    const def = TEXT_FUNCTIONS[f] as ScalarDef
    const ret = def.ret
    def.ret = (a, env) => {
      if (a[0] && bare(a[0].type).base === 'FixedString' && env && major(env) < 25)
        throw new CHError(43, `Illegal type ${typeToString(a[0].type)} of argument #1 of function ${f}`)
      return ret(a, env)
    }
  }
}
// Since 24 the standard alphabet needs its padding; the URL one never does.
const b64 = (url: boolean) => (s: string, env: Env) => {
  if (!url && s.length % 4 && major(env) >= 24) return null
  // Before 24 a dangling character still contributes its top two bits as one more byte.
  let tail: number[] = []
  if (!url && s.length % 4 === 1 && !s.endsWith('=')) {
    const i = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(s.slice(-1))
    if (i < 0) return null
    s = s.slice(0, -1)
    tail = [(i << 2) & 0xff]
  }
  try {
    return fromBytes([...Array.from(atob(url ? s.replace(/-/g, '+').replace(/_/g, '/') : s), (c) => c.charCodeAt(0)), ...tail])
  } catch {
    return null
  }
}
codec('base64', (s) => btoa(Array.from(stringBytes(s), (b) => String.fromCharCode(b)).join('')), b64(false))
codec(
  'base64URL',
  (s) =>
    btoa(Array.from(stringBytes(s), (b) => String.fromCharCode(b)).join(''))
      .replace(/=+$/, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_'),
  b64(true)
)
codec('base58', base58, (s) => {
  const b = toBytes(s, B58)
  return b && fromBytes(b)
})

function translate(name: string, utf8: boolean): ScalarDef {
  const [split, join] = units(utf8)
  return {
    args: [3, 3],
    ret: (a) => {
      strs(name, S, 0, 1, 2)(a)
      const t = bare((a[0] as Arg).type)
      return t.base === 'FixedString' ? t : S
    },
    // A character of 'from' without a partner in 'to' is deleted; the first mapping of a repeated character wins.
    run: (v, _a, _r, env) => {
      const to = split(str(v[2]))
      const from = split(str(v[1]))
      // Deleting characters (a shorter 'to') is allowed from 25.
      if (to.length > from.length || (major(env) < 25 && to.length < from.length) || (!utf8 && /[^\0-\x7f]/.test(str(v[1]) + str(v[2]))))
        throw new CHError(36, 'Invalid arguments of function translate')
      const map = new Map<unknown, unknown>()
      for (const [i, c] of from.entries()) if (!map.has(c)) map.set(c, to[i])
      return join(split(str(v[0])).flatMap((c) => (map.has(c) ? (map.get(c) === undefined ? [] : [map.get(c)]) : [c])))
    },
    lc: true,
  }
}

/** Soundex: first letter plus three digits of the consonant classes; H and W do not separate equal codes, vowels do. */
function soundex(s: string): string {
  const letters = s.toUpperCase().replace(/[^A-Z]/g, '')
  if (!letters) return '0000'
  const code = (c: string) => '01230120022455012623010202'[c.charCodeAt(0) - 65] as string
  let out = letters[0] as string
  let prev = code(out)
  for (const c of letters.slice(1)) {
    const k = code(c)
    if (k !== '0' && k !== prev) out += k
    if (!'HW'.includes(c)) prev = k
  }
  return out.slice(0, 4).padEnd(4, '0')
}

function levenshtein(a: unknown[], b: unknown[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++)
      row.push(Math.min((prev[j] as number) + 1, (row[j - 1] as number) + 1, (prev[j - 1] as number) + (valueKey(a[i - 1]) === valueKey(b[j - 1]) ? 0 : 1)))
    prev = row
  }
  return prev[b.length] as number
}

const TOKEN_SEP = /[^A-Za-z0-9\u0080-\u{10ffff}]/u
/** The last label of a host, '' when there is none. */
function tldText(s: string): string {
  const host = s
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .split(/[/?#]/)[0]
    ?.replace(/^.*@/, '')
    .split(':')[0]
  const i = (host ?? '').lastIndexOf('.')
  return i >= 0 ? (host as string).slice(i + 1) : ''
}
function hasToken(ci: boolean, orNull = false): ScalarDef['run'] {
  return (v, _a, _r, env) => {
    const n = lower(str(v[1]), ci)
    // The empty needle matches every row before 24, is an error in 24 and 25, and matches none since.
    // The OrNull variants answer NULL instead of the error.
    if (!n) {
      if (major(env) < 24) return 1
      if (major(env) < 26) {
        if (orNull) return null
        throw new CHError(36, 'Needle must not be empty')
      }
      return 0
    }
    if (TOKEN_SEP.test(n)) throw new CHError(36, 'Needle must not contain whitespace or separator characters')
    return lower(str(v[0]), ci).split(TOKEN_SEP).includes(n) ? 1 : 0
  }
}

define({
  ascii: sfn('ascii', (s) => bytes(s)[0] ?? 0, T('Int32')),
  space: { args: [1, 1], ret: typed('space', S, (t) => isInt(t) || bare(t).base === 'Bool', 0), run: (v) => ' '.repeat(Math.max(0, toNumber(v[0]))) },
  translate: translate('translate', false),
  translateUTF8: translate('translateUTF8', true),
  reverseUTF8: sfn('reverseUTF8', (s) => [...s].reverse().join('')),
  encodeXMLComponent: sfn('encodeXMLComponent', (s) =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] as string)
  ),
  // FixedString in, FixedString out from 24; 23.3 always answers String.
  initcap: {
    ...sfn('initcap', initcap(/[a-z0-9]/i)),
    ret: (a, env) => {
      const t = bare((a[0] as Arg).type)
      return t.base === 'FixedString' && env && major(env) >= 24 ? t : S
    },
  },
  initcapUTF8: sfn('initcapUTF8', initcap(/[\p{L}\p{N}]/u)),
  positionUTF8: {
    args: [2, 3],
    ret: strs('positionUTF8', U64, 0, 1),
    run: (v) => {
      const h = str(v[0])
      const i = h.indexOf(str(v[1]), Math.max((v[2] === undefined ? 1 : toNumber(v[2])) - 1, 0))
      return i < 0 ? 0 : [...h.slice(0, i)].length + 1
    },
  },
  topLevelDomain: {
    args: [1, 1],
    ret: strs('topLevelDomain', S, 0),
    run: (v) => tldText(String(v[0])),
  },
  topLevelDomainRFC: {
    args: [1, 1],
    ret: strs('topLevelDomainRFC', S, 0),
    run: (v) => tldText(String(v[0])),
  },
  hasToken: { args: [2, 2], ret: strs('hasToken', U8, 0, 1), run: hasToken(false) },
  hasTokenCaseInsensitive: { args: [2, 2], ret: strs('hasTokenCaseInsensitive', U8, 0, 1), run: hasToken(true) },
  hasTokenOrNull: { args: [2, 2], ret: strs('hasTokenOrNull', makeNullable(U8), 0, 1), run: hasToken(false, true) },
  hasTokenCaseInsensitiveOrNull: { args: [2, 2], ret: strs('hasTokenCaseInsensitiveOrNull', makeNullable(U8), 0, 1), run: hasToken(true, true) },
  alphaTokens: {
    args: [1, 2],
    ret: (a) => typed('alphaTokens', T('Array(String)'), isInt, 1)(a),
    run: (v) => cut(String(v[0]).match(/[A-Za-z]+/g) ?? [], v[1]),
  },
  splitByAlpha: { args: [1, 2], ret: (a) => typed('splitByAlpha', T('Array(String)'), isInt, 1)(a), run: (v) => cut(String(v[0]).split(/[^A-Za-z]+/), v[1]) },
  // The byte functions see a String's raw bytes, one per code unit here.
  stringBytesUniq: sfn('stringBytesUniq', (s) => new Set(rawBytes(s)).size, U16),
  stringBytesEntropy: sfn(
    'stringBytesEntropy',
    (s) => {
      const b = rawBytes(s)
      const counts = new Map<number, number>()
      for (const x of b) counts.set(x, (counts.get(x) ?? 0) + 1)
      let h = 0
      for (const c of counts.values()) h -= (c / b.length) * Math.log2(c / b.length)
      return h
    },
    F64
  ),
  soundex: sfn('soundex', soundex),
  firstLine: sfn('firstLine', (s) => s.split('\n')[0] as string),
  reverseBySeparator: sfn(
    'reverseBySeparator',
    (s, v) =>
      s
        .split(v[1] === undefined ? '.' : str(v[1]))
        .reverse()
        .join(v[1] === undefined ? '.' : str(v[1])),
    S,
    [1, 2],
    [0, 1]
  ),
  concatWithSeparator: concatSep('concatWithSeparator'),
  concatWithSeparatorAssumeInjective: concatSep('concatWithSeparatorAssumeInjective'),
  byteHammingDistance: sfn(
    'byteHammingDistance',
    (s, v) => {
      const [a, b] = [bytes(s), bytes(str(v[1]))]
      return Math.abs(a.length - b.length) + a.slice(0, b.length).filter((x, i) => x !== b[i]).length
    },
    U64,
    [2, 2],
    [0, 1]
  ),
  editDistance: sfn('editDistance', (s, v) => levenshtein(Array.from(bytes(s)), Array.from(bytes(str(v[1])))), U64, [2, 2], [0, 1]),
  editDistanceUTF8: sfn('editDistanceUTF8', (s, v) => levenshtein([...s], [...str(v[1])]), U64, [2, 2], [0, 1]),
  stringJaccardIndex: sfn('stringJaccardIndex', (s, v) => jaccard(Array.from(bytes(s)), Array.from(bytes(str(v[1])))), F64, [2, 2], [0, 1]),
  stringJaccardIndexUTF8: sfn('stringJaccardIndexUTF8', (s, v) => jaccard([...s], [...str(v[1])]), F64, [2, 2], [0, 1]),
})
for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD'] as const) TEXT_FUNCTIONS[`normalizeUTF8${form}`] = sfn(`normalizeUTF8${form}`, (s) => s.normalize(form))
TEXT_FUNCTIONS.normalizeUTF8NFKCCasefold = sfn('normalizeUTF8NFKCCasefold', (s) => s.normalize('NFKC').toLowerCase())
for (const dir of ['starts', 'ends'] as const) {
  for (const [ci, utf8] of [
    [false, true],
    [true, false],
    [true, true],
  ] as const) {
    const name = `${dir}With${ci ? 'CaseInsensitive' : ''}${utf8 ? 'UTF8' : ''}`
    // Like startsWith/endsWith, these also take two arrays: a prefix (suffix) of elements.
    TEXT_FUNCTIONS[name] = {
      args: [2, 2],
      ret: (a) => (a[0] && isArray(a[0].type) ? typed(name, U8, isArray, 1)(a) : strs(name, U8, 0, 1)(a)),
      run: (v) => {
        const [h, n] = Array.isArray(v[0]) ? [v[0].map(valueKey), (v[1] as unknown[]).map(valueKey)] : [[...lower(str(v[0]), ci)], [...lower(str(v[1]), ci)]]
        const cut = dir === 'starts' ? h.slice(0, n.length) : h.slice(h.length - n.length)
        return n.length <= h.length && cut.every((x, i) => x === n[i]) ? 1 : 0
      },
    }
  }
}

/** Upper case at the start of each word, lower case elsewhere; a character without a one-to-one case mapping of the same byte length stays as is. */
function initcap(wordChar: RegExp) {
  return (s: string) => {
    let inWord = false
    return [...s]
      .map((c) => {
        const word = wordChar.test(c)
        const cased = inWord ? c.toLowerCase() : c.toUpperCase()
        inWord = word
        return word && [...cased].length === 1 && bytes(cased).length === bytes(c).length ? cased : c
      })
      .join('')
  }
}
function concatSep(name: string): ScalarDef {
  return {
    args: [1, Number.POSITIVE_INFINITY],
    ret: strs(name, S, 0),
    run: (v, a, _r, env) =>
      v
        .slice(1)
        .map((x, i) => (typeof x === 'string' ? x : valueText(x, (a[i + 1] as Arg).type, env.tz)))
        .join(str(v[0])),
    lc: true,
  }
}
function jaccard(a: unknown[], b: unknown[]): number {
  const [x, y] = [new Set(a), new Set(b)]
  const both = [...x].filter((e) => y.has(e)).length
  return both / (x.size + y.size - both || 1)
}

// ---- URLs. The non-RFC functions follow the server's hand-written scanner (domain needs a dot, '@' restarts the host); the RFC ones use RFC 3986 authority parsing.

const URL_RESTRICTED = ' \t<>%{}|\\^~[];=&'
/** Index where the host starts (after "scheme://" or "//"), or -1 when the scheme part holds a character the scanner rejects. */
function hostStart(u: string): number {
  if (u.startsWith('//')) return 2
  const end = Math.min(u.length, 16)
  let i = 1
  for (; i < end; i++) {
    const c = u[i] as string
    if (/[a-z0-9.+-]/i.test(c)) continue
    if (URL_RESTRICTED.includes(c)) return -1
    break
  }
  return end - i > 2 && u.startsWith('://', i) ? i + 3 : 0
}
/** [start, end) of the host (or of the whole netloc when `netloc`); empty when the scanner finds none. */
function urlHost(u: string, netloc = false): [number, number] {
  let i = hostStart(u)
  if (i < 0) return [0, 0]
  let start = i
  let dot = -1
  for (; i < u.length; i++) {
    const c = u[i] as string
    if (c === '.') dot = i
    else if ('/?#'.includes(c) || (!netloc && c === ':')) break
    else if (c === '@' && !netloc) start = i + 1
    else if (URL_RESTRICTED.includes(c)) return [0, 0]
  }
  if (netloc) return [start, i]
  return dot < 0 || start >= i || i - dot === 1 || ':/?#'.includes(u[dot + 1] as string) ? [0, 0] : [start, i]
}
/** Host and port by RFC 3986: only after "//", user info dropped, IPv6 brackets kept. */
function urlAuthority(u: string): [string, string] {
  const m = /^(?:[a-z][a-z0-9+.-]*:)?\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)(?::(\d*))?/i.exec(u)
  return [m?.[1] ?? '', m?.[2] ?? '']
}
const noWWW = (h: string) => (h.startsWith('www.') ? h.slice(4) : h)

/** Where the first significant subdomain starts in the host's labels: one before the TLD, or two before it under com/net/org/co. */
function significant(host: string, keepWWW: boolean): { start: string; first: string } {
  const labels = (keepWWW ? host : noWWW(host)).split('.')
  const n = labels.length
  const i = n >= 3 && ['com', 'net', 'org', 'co'].includes(labels[n - 2] as string) ? n - 3 : n - 2
  return n < 2 ? { start: '', first: '' } : { start: labels.slice(i).join('.'), first: labels[i] as string }
}

/** The 'name=value' parameters of the query and fragment; a bare name counts only when an '&' ends it. */
function urlParams(u: string): string[] {
  const i = u.search(/[?#]/)
  const out: string[] = []
  if (i < 0) return out
  const re = /([^=&#?]*)(=[^&#]*)?([&#?]|$)/y
  re.lastIndex = i + 1
  for (;;) {
    const m = re.exec(u) as RegExpExecArray
    const p = (m[1] as string) + (m[2] ?? '')
    if (p && (m[2] !== undefined || m[3] === '&')) out.push(p)
    if (!m[3]) return out
  }
}

const urlFn = (name: string, run: (u: string, v: unknown[]) => unknown, ret: CHType = S, args: [number, number] = [1, 1]) =>
  sfn(name, (s, v) => run(s, v), ret, args)
const pathStart = (u: string) => {
  const i = u.indexOf('/')
  return u[i + 1] === '/' && i >= 0 ? u.indexOf('/', i + 2) : i
}
const after = (u: string, c: string) => (u.includes(c) ? u.slice(u.indexOf(c) + 1) : '')

for (const rfc of [false, true]) {
  const sfx = rfc ? 'RFC' : ''
  const host = (u: string) => (rfc ? urlAuthority(u)[0] : u.slice(...urlHost(u)))
  TEXT_FUNCTIONS[`domain${sfx}`] = urlFn(`domain${sfx}`, host)
  TEXT_FUNCTIONS[`domainWithoutWWW${sfx}`] = urlFn(`domainWithoutWWW${sfx}`, (u) => noWWW(host(u)))
  TEXT_FUNCTIONS[`port${sfx}`] = urlFn(
    `port${sfx}`,
    (u, v) => {
      const dflt = v[1] === undefined ? 0 : toNumber(v[1])
      const p = rfc ? urlAuthority(u)[1] : /^:(\d{1,5})(?:[/?#]|$)/.exec(u.slice(urlHost(u, true)[1]))?.[1]
      return p && Number(p) <= 65535 ? Number(p) : dflt
    },
    U16,
    [1, 2]
  )
  TEXT_FUNCTIONS[`firstSignificantSubdomain${sfx}`] = urlFn(`firstSignificantSubdomain${sfx}`, (u) => significant(host(u), false).first)
  for (const www of [false, true]) {
    const name = `cutToFirstSignificantSubdomain${www ? 'WithWWW' : ''}${sfx}`
    TEXT_FUNCTIONS[name] = urlFn(name, (u) => significant(host(u), www).start)
  }
}
define({
  protocol: urlFn('protocol', (u) => /^[a-z][a-z0-9.+-]*(?=:)/i.exec(u)?.[0] ?? ''),
  netloc: urlFn('netloc', (u) => u.slice(...urlHost(u, true))),
  path: urlFn('path', (u) => (pathStart(u) < 0 ? '' : u.slice(pathStart(u)).split(/[?#]/)[0])),
  pathFull: urlFn('pathFull', (u) => (pathStart(u) < 0 ? '' : u.slice(pathStart(u)))),
  queryString: urlFn('queryString', (u) => {
    const i = u.search(/[?#]/)
    return u[i] === '?' ? u.slice(i + 1).split('#')[0] : ''
  }),
  queryStringAndFragment: urlFn('queryStringAndFragment', (u) => {
    const i = u.search(/[?#]/)
    return i < 0 ? '' : u.slice(i + 1)
  }),
  fragment: urlFn('fragment', (u) => after(u, '#')),
  cutFragment: urlFn('cutFragment', (u) => u.replace(/#.*/s, '')),
  cutQueryString: urlFn('cutQueryString', (u) => u.replace(/\?[^#]*/, '')),
  cutQueryStringAndFragment: urlFn('cutQueryStringAndFragment', (u) => u.replace(/[?#].*/s, '')),
  cutWWW: urlFn('cutWWW', (u) => {
    const i = hostStart(u)
    return i >= 0 && u.startsWith('www.', i) ? u.slice(0, i) + u.slice(i + 4) : u
  }),
  extractURLParameters: urlFn('extractURLParameters', (u) => urlParams(u), AS),
  extractURLParameterNames: urlFn('extractURLParameterNames', (u) => urlParams(u).map((p) => p.split('=')[0]), AS),
  extractURLParameter: urlFn(
    'extractURLParameter',
    (u, v) =>
      urlParams(u)
        .find((p) => p.startsWith(`${str(v[1])}=`))
        ?.slice(str(v[1]).length + 1) ?? '',
    S,
    [2, 2]
  ),
  cutURLParameter: urlFn(
    'cutURLParameter',
    (u, v) => {
      const i = u.search(/[?#]/)
      if (i < 0) return u
      let tail = u.slice(i)
      for (const n of (Array.isArray(v[1]) ? v[1] : [v[1]]).map(str)) {
        const q = `${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:=[^&#]*)?`
        tail = tail.replace(new RegExp(`([?#])${q}&`, 'g'), '$1').replace(new RegExp(`&${q}(?=[&#]|$)|[?#]${q}(?=[#]|$)`, 'g'), '')
      }
      return u.slice(0, i) + tail
    },
    S,
    [2, 2]
  ),
  decodeURLFormComponent: urlFn('decodeURLFormComponent', (u) => {
    try {
      return decodeURIComponent(u.replace(/\+/g, ' '))
    } catch {
      throw new CHError(36, 'Cannot decode URL-encoded string')
    }
  }),
  encodeURLFormComponent: urlFn('encodeURLFormComponent', (u) =>
    encodeURIComponent(u)
      .replace(/%20/g, '+')
      .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  ),
})

const eqSize = (name: string, v: unknown[][]) => {
  if (v.some((x) => x.length !== (v[0] as unknown[]).length)) throw new CHError(190, `Arrays passed to ${name} must have equal size`)
}
/** Row keys over one or more equally long arrays. */
const rowKeys = (name: string, v: unknown[][]) => {
  eqSize(name, v)
  return (v[0] as unknown[]).map((_, i) => v.map((a) => valueKey(a[i])).join('\u0001'))
}
const ENUMERATE: Record<string, [CHType, (k: string[]) => unknown]> = {
  arrayEnumerateUniq: [
    AU32,
    (k) => {
      const seen = new Map<string, number>()
      return k.map((x) => seen.set(x, (seen.get(x) ?? 0) + 1).get(x))
    },
  ],
  arrayEnumerateDense: [
    AU32,
    (k) => {
      const rank = new Map<string, number>()
      return k.map((x) => rank.get(x) ?? rank.set(x, rank.size + 1).size)
    },
  ],
  arrayUniq: [U32, (k) => new Set(k).size],
}
for (const [name, [ret, f]] of Object.entries(ENUMERATE)) {
  TEXT_FUNCTIONS[name] = {
    args: [1, Number.POSITIVE_INFINITY],
    ret: (a) => arrs(name, ret, ...a.map((_, i) => i))(a),
    run: (v) => f(rowKeys(name, v as unknown[][])),
  }
}

const elem = (a: Arg[], i = 0) => inner(bare((a[i] as Arg).type))
const sameArray = (name: string, ...pos: number[]): ScalarDef['ret'] => arrs(name, (a) => bare((a[0] as Arg).type), ...pos)
const arrType = (t: CHType): CHType => ({ base: 'Array', args: [t] })
const set = (a: unknown[]) => new Set(a.map(valueKey))
const pushType =
  (name: string): ScalarDef['ret'] =>
  (a) => {
    arrs(name, S, 0)(a)
    const t = supertype([elem(a), (a[1] as Arg).type])
    if (!t)
      throw new CHError(
        386,
        `There is no supertype for types ${typeToString(elem(a))}, ${typeToString((a[1] as Arg).type)} because some of them are ${typeToString(bare((a[0] as Arg).type))}`
      )
    return arrType(t)
  }
const rotate = (arr: unknown[], n: number) => {
  const k = arr.length ? ((n % arr.length) + arr.length) % arr.length : 0
  return [...arr.slice(k), ...arr.slice(0, k)]
}
/** Floyd-style shuffle of the first `limit` positions; the seed picks a deterministic stream, which does not match the server's generator. */
function shuffle(arr: unknown[], limit: number, seed: number | undefined): unknown[] {
  let s = (seed ?? Math.random() * 2 ** 32) >>> 0
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const out = [...arr]
  for (let i = 0; i < Math.min(limit, out.length - 1); i++) {
    const j = i + Math.floor(rand() * (out.length - i))
    ;[out[i], out[j]] = [out[j], out[i]] as [unknown, unknown]
  }
  return out
}

define({
  arrayEnumerate: { args: [1, 1], ret: arrs('arrayEnumerate', AU32, 0), run: (v) => (v[0] as unknown[]).map((_, i) => i + 1) },
  emptyArrayToSingle: {
    args: [1, 1],
    ret: sameArray('emptyArrayToSingle', 0),
    run: (v, a) => ((v[0] as unknown[]).length ? v[0] : [defaultValue(elem(a))]),
  },
  arrayWithConstant: {
    args: [2, 2],
    // Skips the NULL shortcut so a Nullable constant stays Array(Nullable(T)).
    nulls: 'skip',
    ret: (a) => arrType((a[1] as Arg).type),
    run: (v) => {
      const n = Math.trunc(toNumber(v[0]))
      if (n < 0 || n > 1e8) throw new CHError(128, `Too large array size: ${n} (maximum: 100000000)`)
      return Array.from({ length: n }, () => v[1])
    },
  },
  arrayPopFront: { args: [1, 1], ret: sameArray('arrayPopFront', 0), run: (v) => (v[0] as unknown[]).slice(1) },
  arrayPushBack: { args: [2, 2], ret: pushType('arrayPushBack'), run: (v) => [...(v[0] as unknown[]), v[1]] },
  arrayPushFront: { args: [2, 2], ret: pushType('arrayPushFront'), run: (v) => [v[1], ...(v[0] as unknown[])] },
  arrayShingles: {
    args: [2, 2],
    ret: arrs('arrayShingles', (a) => typed('arrayShingles', arrType(bare((a[0] as Arg).type)), isInt, 1)(a), 0),
    run: (v) => {
      const [arr, n] = [v[0] as unknown[], toNumber(v[1])]
      if (n < 1 || n > arr.length) throw new CHError(36, 'Length for function arrayShingles must be positive and at most the array size')
      return Array.from({ length: Math.max(0, arr.length - n + 1) }, (_, i) => arr.slice(i, i + n))
    },
  },
  arrayRotateLeft: { args: [2, 2], ret: sameArray('arrayRotateLeft', 0), run: (v) => rotate(v[0] as unknown[], toNumber(v[1])) },
  arrayRotateRight: { args: [2, 2], ret: sameArray('arrayRotateRight', 0), run: (v) => rotate(v[0] as unknown[], -toNumber(v[1])) },
  arrayRemoveAt: {
    args: [2, 2],
    ret: sameArray('arrayRemoveAt', 0),
    run: (v) => {
      const arr = v[0] as unknown[]
      const i = toNumber(v[1])
      const at = i > 0 ? i - 1 : arr.length + i
      return i === 0 || at < 0 || at >= arr.length ? arr : arr.filter((_, k) => k !== at)
    },
  },
  arrayExcept: {
    args: [2, 2],
    ret: sameArray('arrayExcept', 0, 1),
    run: (v) => {
      const drop = set(v[1] as unknown[])
      return (v[0] as unknown[]).filter((x) => !drop.has(valueKey(x)))
    },
  },
  arraySymmetricDifference: {
    args: [1, Number.POSITIVE_INFINITY],
    ret: (a) => sameArray('arraySymmetricDifference', ...a.map((_, i) => i))(a),
    run: (v) => {
      const sets = (v as unknown[][]).map(set)
      const seen = new Set<string>()
      return (v as unknown[][]).flat().filter((x) => !sets.every((s) => s.has(valueKey(x))) && !seen.has(valueKey(x)) && seen.add(valueKey(x)))
    },
  },
  arrayJaccardIndex: {
    args: [2, 2],
    ret: arrs('arrayJaccardIndex', F64, 0, 1),
    run: (v) => jaccard((v[0] as unknown[]).map(valueKey), (v[1] as unknown[]).map(valueKey)),
  },
  arrayLevenshteinDistance: {
    args: [2, 2],
    ret: arrs('arrayLevenshteinDistance', U32, 0, 1),
    run: (v) => levenshtein(v[0] as unknown[], v[1] as unknown[]),
  },
  arrayAvg: {
    args: [1, 1],
    ret: arrs('arrayAvg', F64, 0),
    run: (v) => (v[0] as unknown[]).reduce((s: number, x) => s + toNumber(x), 0) / (v[0] as unknown[]).length,
  },
  arrayProduct: { args: [1, 1], ret: arrs('arrayProduct', F64, 0), run: (v) => (v[0] as unknown[]).reduce((s: number, x) => s * toNumber(x), 1) },
  arrayAutocorrelation: {
    args: [1, 2],
    ret: arrs('arrayAutocorrelation', T('Array(Float64)'), 0),
    run: (v) => {
      const x = (v[0] as unknown[]).map(toNumber)
      const mean = x.reduce((s, y) => s + y, 0) / x.length
      const c = (k: number) => x.reduce((s, y, i) => s + (i + k < x.length ? (y - mean) * ((x[i + k] as number) - mean) : 0), 0)
      return Array.from({ length: v[1] === undefined ? x.length : Math.min(toNumber(v[1]), x.length) }, (_, k) => c(k) / c(0))
    },
  },
  arrayShuffle: {
    args: [1, 2],
    ret: sameArray('arrayShuffle', 0),
    run: (v) => shuffle(v[0] as unknown[], Number.POSITIVE_INFINITY, v[1] === undefined ? undefined : toNumber(v[1])),
  },
  arrayPartialShuffle: {
    args: [1, 3],
    ret: sameArray('arrayPartialShuffle', 0),
    run: (v) =>
      shuffle(
        v[0] as unknown[],
        v[1] === undefined || !toNumber(v[1]) ? Number.POSITIVE_INFINITY : toNumber(v[1]),
        v[2] === undefined ? undefined : toNumber(v[2])
      ),
  },
})
// arrayMaxIndex/arrayMinIndex: 1-based position of the first extreme element, 0 for an empty array.
for (const [name, sign] of [
  ['arrayMaxIndex', 1],
  ['arrayMinIndex', -1],
] as const) {
  TEXT_FUNCTIONS[name] = {
    args: [1, 1],
    ret: arrs(name, U32, 0),
    run: (v) => {
      const arr = v[0] as unknown[]
      return arr.length ? 1 + arr.reduce((best: number, x, i) => (compareValues(x, arr[best]) * sign > 0 ? i : best), 0) : 0
    },
  }
}
// The partially sorted tail is unspecified on the server, so a full sort satisfies every query that does not look at it.
for (const [name, sign] of [
  ['arrayPartialSort', 1],
  ['arrayPartialReverseSort', -1],
] as const) {
  TEXT_FUNCTIONS[name] = {
    args: [2, 3],
    // The lambda form (three arguments) is handled by the compiler; here the first argument must be the limit.
    ret: (a) => {
      if (a.length > 2) throw new CHError(43, `Illegal type of argument #1 of function ${name}`)
      typed(name, S, isInt, 0)(a)
      return arrs(name, (b) => bare((b[1] as Arg).type), 1)(a)
    },
    run: (v) => [...(v[1] as unknown[])].sort((x, y) => (x === null || y === null ? Number(x === null) - Number(y === null) : sign * compareValues(x, y))),
  }
}

/** Capture groups of a constant pattern; the server checks the pattern while analysing the call. */
export function groupsOf(name: string, a: Arg[]): number {
  const p = a[1] as Arg
  if (!p.konst) throw new CHError(44, `Second argument for function ${name} must be constant string: regular expression`)
  const n = (rx(`${str(p.value)}|`).exec('') as RegExpExecArray).length - 1
  if (!n) throw new CHError(36, `Regular expression doesn't contain any capturing groups`)
  return n
}
// The server stops scanning at the end of the haystack, so an empty match there does not count.
const matches = (v: unknown[]) =>
  [...str(v[0]).matchAll(rx(str(v[1]), 'gu'))].filter((m) => (m.index as number) < str(v[0]).length).map((m) => m.slice(1).map((x) => x ?? ''))
const groupFn = (name: string, ret: CHType, run: (m: string[][], n: number) => unknown): ScalarDef => ({
  args: [2, 2],
  ret: (a) => {
    strs(name, ret, 0, 1)(a)
    groupsOf(name, a)
    return ret
  },
  run: (v) => run(matches(v), (rx(`${str(v[1])}|`).exec('') as RegExpExecArray).length - 1),
})
const AAS = T('Array(Array(String))')

/** Shift the elements by n places towards the start (negative: the end), filling with the default value. */
function shift(name: string, dir: number): ScalarDef {
  return {
    args: [2, 3],
    ret: sameArray(name, 0),
    run: (v, a) => {
      const arr = v[0] as unknown[]
      const n = Math.min(Math.abs(toNumber(v[1])), arr.length) * (toNumber(v[1]) < 0 ? -dir : dir)
      const fill = Array.from({ length: Math.abs(n) }, () => (v[2] === undefined ? defaultValue(elem(a)) : v[2]))
      return n > 0 ? [...arr.slice(n), ...fill] : [...fill, ...arr.slice(0, arr.length + n)]
    },
  }
}

const SQID_ALPHABET = (() => {
  const c = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789']
  return sqidShuffle(c.join(''))
})()
/** Sqids' deterministic alphabet shuffle. */
function sqidShuffle(alphabet: string): string {
  const c = [...alphabet]
  for (let i = 0, j = c.length - 1; j > 0; i++, j--) {
    const r = (i * j + (c[i] as string).charCodeAt(0) + (c[j] as string).charCodeAt(0)) % c.length
    ;[c[i], c[r]] = [c[r], c[i]] as [string, string]
  }
  return c.join('')
}
function sqidEncode(nums: bigint[]): string {
  const len = BigInt(SQID_ALPHABET.length)
  const offset = nums.reduce((s, n, i) => s + (SQID_ALPHABET[Number(n % len)] as string).charCodeAt(0) + i, nums.length) % SQID_ALPHABET.length
  let al = SQID_ALPHABET.slice(offset) + SQID_ALPHABET.slice(0, offset)
  const out = [al[0]]
  al = [...al].reverse().join('')
  nums.forEach((n, i) => {
    let id = ''
    const digits = BigInt(al.length - 1)
    for (let r = n; ; r /= digits) {
      id = al[1 + Number(r % digits)] + id
      if (r < digits) break
    }
    out.push(id)
    if (i < nums.length - 1) {
      out.push(al[0])
      al = sqidShuffle(al)
    }
  })
  return out.join('')
}
function sqidDecode(id: string): bigint[] {
  if (!id || [...id].some((c) => !SQID_ALPHABET.includes(c))) return []
  const offset = SQID_ALPHABET.indexOf(id[0] as string)
  let al = [...(SQID_ALPHABET.slice(offset) + SQID_ALPHABET.slice(0, offset))].reverse().join('')
  const out: bigint[] = []
  for (let rest = id.slice(1); rest; ) {
    const [head, ...tail] = rest.split(al[0] as string)
    if (!head) return out
    out.push([...head].reduce((n, c) => n * BigInt(al.length - 1) + BigInt(al.indexOf(c) - 1), 0n))
    if (tail.length) al = sqidShuffle(al)
    rest = tail.join(al[0] as string)
  }
  return out
}

define({
  extractGroups: groupFn('extractGroups', AS, (m) => m[0] ?? []),
  extractAllGroupsVertical: groupFn('extractAllGroupsVertical', AAS, (m) => m),
  extractAllGroupsHorizontal: groupFn('extractAllGroupsHorizontal', AAS, (m, n) => Array.from({ length: n }, (_, g) => m.map((x) => x[g] as string))),
  arrayShiftLeft: shift('arrayShiftLeft', 1),
  arrayShiftRight: shift('arrayShiftRight', -1),
  arrayRemove: {
    args: [2, 2],
    ret: sameArray('arrayRemove', 0),
    run: (v) => (v[0] as unknown[]).filter((x) => valueKey(x) !== valueKey(v[1])),
  },
  arrayFlattenedLength: { args: [1, 1], ret: arrs('arrayFlattenedLength', U64, 0), run: (v) => (v[0] as unknown[]).flat(Number.POSITIVE_INFINITY).length },
  array_position: {
    args: [2, 2],
    // A NULL array keeps the function's own return type, not Nullable(Nothing).
    nulls: 'skip',
    ret: (a) => (bare((a[0] as Arg).type).base === 'Nothing' ? makeNullable(U64) : arrs('array_position', makeNullable(U64), 0)(a)),
    run: (v) => (v[0] === null ? null : 1 + (v[0] as unknown[]).findIndex((x) => valueKey(x) === valueKey(v[1]))),
  },
  regexpPosition: sfn('regexpPosition', (s, v) => s.search(rx(str(v[1]))) + 1, U64, [2, 3], [0, 1]),
  matchCaseInsensitive: sfn('matchCaseInsensitive', (s, v) => (rx(str(v[1]), 'ui').test(s) ? 1 : 0), U8, [2, 2], [0, 1]),
  notMatchCaseInsensitive: sfn('notMatchCaseInsensitive', (s, v) => (rx(str(v[1]), 'ui').test(s) ? 0 : 1), U8, [2, 2], [0, 1]),
  hasAllTokens: sfn('hasAllTokens', (s, v) => tokenSet(s, v, 'every'), U8, [2, 2], [0, 1]),
  hasAnyTokens: sfn('hasAnyTokens', (s, v) => tokenSet(s, v, 'some'), U8, [2, 2], [0, 1]),
  hasPhrase: sfn(
    'hasPhrase',
    (s, v) => {
      const hay = s.split(TOKEN_SEP)
      const needle = str(v[1]).split(TOKEN_SEP).filter(Boolean)
      return needle.length && hay.some((_, i) => needle.every((t, j) => hay[i + j] === t)) ? 1 : 0
    },
    U8,
    [2, 2],
    [0, 1]
  ),
  sqidEncode: {
    args: [1, Number.POSITIVE_INFINITY],
    ret: (a) => {
      for (const [i, x] of a.entries())
        if (!(isInt(x.type) || bare(x.type).base === 'Bool' || (isArray(x.type) && isInt(inner(bare(x.type))))))
          throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function sqidEncode`)
      return S
    },
    run: (v) => sqidEncode(v.flat().map((x) => BigInt(x as bigint))),
  },
  sqidDecode: sfn('sqidDecode', (s) => sqidDecode(s).map(narrow), T('Array(UInt64)')),
  encodeQuotedPrintable: sfn('encodeQuotedPrintable', (s) =>
    Array.from(bytes(s), (b) =>
      b === 61 || (b < 32 && b !== 9 && b !== 10 && b !== 13) || b > 126 ? `=${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b)
    ).join('')
  ),
  decodeQuotedPrintable: sfn('decodeQuotedPrintable', qpDecode),
})
for (const [sfx, ci] of [
  ['', false],
  ['CaseInsensitive', true],
  ['UTF8', false],
  ['CaseInsensitiveUTF8', true],
] as const) {
  TEXT_FUNCTIONS[`multiSearchAllPositions${sfx}`] = multi(`multiSearchAllPositions${sfx}`, 'AllPositions', false, ci)
}
function qpDecode(s: string): string {
  const raw = bytes(s.replace(/=\r?\n/g, ''))
  const out: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const hex = String.fromCharCode(raw[i + 1] ?? 0, raw[i + 2] ?? 0)
    if (raw[i] === 61 && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      out.push(Number.parseInt(hex, 16))
      i += 2
    } else out.push(raw[i] as number)
  }
  return fromBytes(out)
}
function tokenSet(h: string, v: unknown[], how: 'every' | 'some'): number {
  const have = new Set(h.split(TOKEN_SEP))
  return str(v[1])
    .split(TOKEN_SEP)
    .filter(Boolean)
    [how]((t) => have.has(t))
    ? 1
    : 0
}

// The engine does not enforce `args`; the server's arity errors come from here. Variadic enumerate functions answer 35 (too few) from 24.
for (const [name, def] of Object.entries(TEXT_FUNCTIONS)) {
  if (existing.has(name) || !def.args) continue
  const [lo, hi] = def.args
  const ret = def.ret
  def.ret = (a, env) => {
    if (a.length < lo || a.length > hi) {
      const few = !a.length && name in ENUMERATE && name !== 'arrayUniq' && env && major(env) >= 24
      throw new CHError(
        few ? 35 : name === 'reverseBySeparator' && !a.length ? 36 : 42,
        `Number of arguments for function ${name} doesn't match: passed ${a.length}`
      )
    }
    return ret(a, env)
  }
}

/** normalizeQuery[KeepNames]: literals become placeholders, a comma list of them collapses to `?..`, and (unless names are kept) generated-looking names become `` `?` ``. */
export function normalizeQueryText(query: string, keepNames: boolean, absorbSign = true): string {
  let out = ''
  let i = 0
  const ws = () => {
    if (out && !out.endsWith(' ')) out += ' '
  }
  // A name with a three-digit run, or a quoted name longer than five bytes, is an auto-generated name.
  const name = (text: string, quoted: boolean) => (!keepNames && (/\d{3}/.test(text) || (quoted && text.length > 5)) ? '`?`' : quoted ? `\`${text}\`` : text)
  while (i < query.length) {
    const c = query[i] as string
    if (/\s/.test(c)) {
      ws()
      i++
    } else if (c === '-' && query[i + 1] === '-') {
      const end = query.indexOf('\n', i)
      i = end < 0 ? query.length : end
    } else if (c === '/' && query[i + 1] === '*') {
      const end = query.indexOf('*/', i + 2)
      i = end < 0 ? query.length : end + 2
    } else if (c === "'") {
      let j = i + 1
      while (j < query.length && query[j] !== "'") j += query[j] === '\\' ? 2 : 1
      out += '?'
      i = j + 1
    } else if (c === '`' || c === '"') {
      let j = i + 1
      let text = ''
      while (j < query.length && query[j] !== c) {
        if (query[j] === '\\' && j + 1 < query.length) {
          text += query[j + 1]
          j += 2
        } else text += query[j++]
      }
      out += name(text, true)
      i = j + 1
    } else if (c === '$') {
      const open = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(query.slice(i))
      const close = open ? query.indexOf(open[0] as string, i + (open[0] as string).length) : -1
      if (close < 0) {
        out += c
        i++
      } else {
        out += '?'
        i = close + (open?.[0].length as number)
      }
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(query[i + 1] ?? ''))) {
      const m = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(query.slice(i))
      out += '?'
      i += m ? (m[0] as string).length : 1
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(query.slice(i))
      out += name(m?.[0] as string, false)
      i += m ? (m[0] as string).length : 1
    } else {
      out += c
      i++
    }
  }
  // Before 24 a signed placeholder starts a new run instead of joining the previous one.
  return absorbSign ? out.replace(/([+-]?\?)((?:\s*,\s*[+-]?\?)+)/g, '$1..') : out.replace(/([+-]?\?)((?:\s*,\s*\?)+)/g, '$1..')
}
