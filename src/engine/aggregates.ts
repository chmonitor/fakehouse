/**
 * Aggregate functions with the -If, -Distinct, -OrNull, -OrDefault, -Array
 * and -ForEach combinators. Each runs over the argument tuples of the rows in
 * one group (or one window frame).
 */

import { CHError } from '../errors'
import {
  bare,
  type CHType,
  decimalScale,
  defaultValue,
  hasNullable,
  INT_BITS,
  inner,
  isArray,
  isDate,
  isDateTime,
  isDateTime64,
  isDecimal,
  isFloat,
  isInt,
  isNothing,
  isNumber,
  isTimeLike,
  isTuple,
  isUnsigned,
  makeNullable,
  parseType,
  stripLC,
  stripNullable,
  T,
  tupleElements,
  typeToString,
} from '../types'
import { bitmapBuildText, bitmapStateText } from './fns/bitmap'
import { cityHash64Bytes, hash128to64, scalarBytesOf } from './fns/hash'
import { crc32c } from './fns/shingle'
import { narrow } from './fns/util'
import type { Env } from './functions'
import { sumType, sumWrap, wrapInt } from './functions'
import { bytesString, stringBytes, valueText } from './text'
import { compareValues, DecimalValue, decimalOperand, rowKey, toNumber, truthy, valueKey } from './values'

/** Incremental state of an aggregate over a sliding window frame. */
export interface WindowState {
  add: (row: unknown[]) => void
  remove: (row: unknown[]) => void
  value: () => unknown
}

export interface AggDef {
  /** paramTypes are the parameter expressions' types, when the caller knows them. */
  ret: (args: CHType[], params: unknown[], env?: Env, paramTypes?: CHType[]) => CHType
  run: (rows: unknown[][], params: unknown[], args: CHType[], env: Env) => unknown
  /** The value a -State keeps, for functions whose state is more than the rows seen (a sampler). */
  state?: (rows: unknown[][], params: unknown[], args: CHType[], env: Env) => AggState
  /**
   * Sliding-window state: when present, a frame that only moves forward reuses
   * the state instead of recomputing the aggregate over every row of the frame.
   */
  window?: (params: unknown[], args: CHType[], ret: CHType) => WindowState
  /**
   * The server's argument checks, in its order: argument count (42), kinds (43), parameter count.
   * One letter per argument (see KINDS); `?` makes the rest optional, a letter before `*` repeats.
   * A leading `!` checks kinds before the count; `#` means window only (36); `:N` needs N
   * parameters (`;N` reports a missing one as 36). Default 'x'.
   */
  a?: string
  /** Keeps NULL argument rows and does not make the result Nullable. */
  nullAware?: boolean
  /** The aggregate sees argument types with their Nullable wrappers (serialization). */
  rawArgs?: boolean
  /** Result is never Nullable even with Nullable arguments. */
  notNullable?: boolean
  /** A NULL-only argument is an error, not a NULL result. */
  rejectsNothing?: boolean
}

const U64 = T('UInt64')
const F64 = T('Float64')

/** Sorted (value, weight) pairs, their total weight and a level to one value: the rule of one quantile family. */
type Pick = (p: [number, number][], w: number, level: number) => number

const at = (p: [number, number][], k: number) => (p[Math.max(0, Math.min(p.length - 1, k))] as [number, number])[0]
// The first value whose running weight passes k (the k-th of the expanded values).
const nth = (p: [number, number][], k: number) => {
  let acc = 0
  for (const [v, w] of p) {
    acc += w
    if (acc > k) return v
  }
  return at(p, p.length - 1)
}
// Linear interpolation between the neighbours of level * (n - 1) in the expanded values.
const lin: Pick = (p, w, l) => {
  const pos = Math.max(0, Math.min(w - 1, l * (w - 1)))
  const lo = nth(p, Math.floor(pos))
  return lo + (nth(p, Math.floor(pos) + 1) - lo) * (pos - Math.floor(pos))
}
const idx: Pick = (p, w, l) => (w ? nth(p, l < 1 ? Math.floor(l * w) : w - 1) : Number.NaN)
const PICKS: Record<string, Pick> = {
  lin,
  idx,
  exc: (p, _w, l) => {
    const h = l * (p.length + 1)
    const k = Math.floor(h)
    return k >= p.length ? at(p, k) : k < 1 ? at(p, 0) : at(p, k - 1) + (h - k) * (at(p, k) - at(p, k - 1))
  },
  low: (p, w, l) => (l === 0.5 ? at(p, Math.ceil(p.length / 2) - 1) : idx(p, w, l)),
  high: (p, w, l) => (l === 0.5 ? at(p, Math.floor(p.length / 2)) : idx(p, w, l)),
  // Points at the middle of each value's weight, interpolated (quantileInterpolatedWeighted).
  iw: (p, w, l) => {
    const m: [number, number][] = []
    for (const [v, x] of p) {
      const last = m[m.length - 1]
      if (last && last[0] === v) last[1] += x
      else m.push([v, x])
    }
    let acc = 0
    const c = m.map(([v, x]): [number, number] => {
      acc += x
      return [v, w ? (acc - 0.5 * x) / w : x]
    })
    let i =
      c.length < 2 || l >= (c[c.length - 2] as [number, number])[1] ? Math.max(0, c.length - 2) : c.findIndex((_, j) => l <= (c[j + 1] as [number, number])[1])
    i = Math.max(0, i)
    const [yl0, xl] = c[i] as [number, number]
    const [yr0, xr] = c[Math.min(i + 1, c.length - 1)] as [number, number]
    const yl = l > xr ? yr0 : yl0
    const yr = l < xl ? yl0 : yr0
    return yl + (yr - yl) * ((l - xl) / (xr - xl) || 0)
  },
  // Histogram rule: the first value whose running weight reaches ceil(level * total).
  cum: (p, w, l) => nth(p, Math.ceil(w * l) - 1),
  // t-digest with one centroid per value, as the server keeps them for small inputs.
  td: (p, w, l) => {
    const x = l * w
    let [prev, prevN] = p[0] as [number, number]
    let prevX = 0
    let sum = 0
    if (p.length === 1) return prev
    for (const [m, c] of p) {
      const cur = sum + c * 0.5
      if (cur >= x) {
        const left = prevX + (prevN === 1 ? 0.5 : 0)
        const right = cur - (c === 1 ? 0.5 : 0)
        return x <= left ? prev : x >= right ? m : prev + ((x - left) / (right - left)) * (m - prev)
      }
      sum += c
      prev = m
      prevN = c
      prevX = cur
    }
    return at(p, p.length - 1)
  },
}

/** The Timing histogram holds 1024 exact milliseconds, then 16 ms buckets up to 30 s. */
const TIMING_BIG = (30000 - 1024) / 16
/** intHash32<0>: a 64-bit mix, used to spread the representative of a 16 ms bucket. */
const intHash32Salt0 = (n: number): number => {
  const M = 0xffffffffffffffffn
  const rotr = (x: bigint, r: bigint) => ((x >> r) | (x << (64n - r))) & M
  let k = BigInt(n)
  k = ((~k & M) + (k << 18n)) & M
  k ^= rotr(k, 31n)
  k = (k * 21n) & M
  k ^= rotr(k, 11n)
  k = (k + (k << 6n)) & M
  k ^= rotr(k, 22n)
  return Number(k & 0xffffffffn)
}
/** quantileTiming: exact for a few thousand values, else the histogram with randomized bucket keys. */
const timingPick =
  (weighted: boolean): Pick =>
  (p, w, l) => {
    if (!w) return Number.NaN
    // The weighted variant skips the exact-list stage once weights pass the tiny buffer.
    if (w < (weighted ? 32 : 5672)) {
      const n = l < 1 ? Math.floor(l * w) : w - 1
      let acc = 0
      for (const [v, c] of p) {
        acc += c
        if (acc > n) return v
      }
      return at(p, p.length - 1)
    }
    const small = new Float64Array(1024)
    const big = new Float64Array(TIMING_BIG)
    for (const [v, c] of p) {
      // Values at or above 30 s are counted but not put in a bucket, as on the server.
      if (v < 1024) small[v] = (small[v] as number) + c
      else if (v < 30000) {
        const j = Math.floor((v - 1024) / 16)
        big[j] = (big[j] as number) + c
      }
    }
    const pos = Math.ceil(w * l)
    let acc = 0
    for (let i = 0; i < 1024; i++) {
      if (!small[i]) continue
      acc += small[i] as number
      if (acc >= pos) return i
    }
    for (let j = 0; j < TIMING_BIG; j++) {
      if (!big[j]) continue
      acc += big[j] as number
      if (acc >= pos) return (j * 16 + 1024 + (intHash32Salt0(j) % 16) - 8) & 0xffff
    }
    return 30000
  }
const PICKS_TIMING: Record<string, Pick> = { timing: timingPick(false), timingW: timingPick(true) }

const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
const MAPS: Record<string, (x: number) => number> = {
  // quantileTiming reads milliseconds as unsigned integers and caps them at 30 seconds.
  t: (x) => (x >= 0 ? Math.min(30000, Math.trunc(x)) : Number.NaN),
  // bfloat16: the upper half of a Float32.
  b: (x) => {
    f32[0] = x
    u32[0] = (u32[0] as number) & 0xffff0000
    return f32[0] as number
  },
}

/**
 * quantileX, quantilesX and medianX from one row: the pick rule, the result type (F64, F32 or the
 * argument's own type), the second argument (w: an integer weight, d: an ignored determinator) and
 * a value mapping.
 */
function quantileDef(pick: Pick, rt: string, second: string, map: ((x: number) => number) | undefined, plural: boolean, reservoir = false): AggDef {
  const type = (args: CHType[]) => {
    const t = bare(args[0] as CHType)
    return isTimeLike(t) || isDecimal(t) || rt === 'same' ? t : T(rt === 'f32' ? 'Float32' : 'Float64')
  }
  // quantile/median keep a reservoir sample of 8192 values; the other families hold every value.
  const reservoirOf = (rows: unknown[][]): ReservoirSampler | null => {
    if (!reservoir) return null
    const res = new ReservoirSampler()
    for (const r of rows) res.insert(r[0])
    return res
  }
  return {
    a: `!q${second === 'w' ? 'i' : second ? 'x' : ''}${plural ? ':1' : ''}`,
    ret: (args) => (plural ? { base: 'Array', args: [type(args)] } : type(args)),
    state: reservoir
      ? (rows) => {
          const res = reservoirOf(rows) as ReservoirSampler
          return new AggState(
            res.samples.map((v) => [v]),
            '',
            res
          )
        }
      : undefined,
    run: (rows, params, args) => {
      const t = type(args)
      const p = (reservoirOf(rows)?.samples.map((v) => [v]) ?? rows)
        .map((r): [number, number] => [map ? map(toNumber(r[0])) : toNumber(r[0]), second === 'w' ? toNumber(r[1]) : 1])
        .filter((x) => !Number.isNaN(x[0]))
        .sort((a, b) => a[0] - b[0])
      const w = p.reduce((s, x) => s + x[1], 0)
      const one = (level: unknown) => {
        if (!p.length) return isFloat(t) ? Number.NaN : 0
        const v = pick(p, w, toNumber(level))
        return isInt(t) || isTimeLike(t) ? Math.trunc(v) : rt === 'f32' ? Math.fround(v) : v
      }
      return plural ? params.map(one) : one(params.length ? params[0] : 0.5)
    },
  }
}

/** min/max ignore NULL and NaN inputs; a tuple or map counts as such when any element is. */
const ignoredByMinMax = (v: unknown): boolean => {
  if (v === null || v === undefined) return true
  if (typeof v === 'number') return Number.isNaN(v)
  if (Array.isArray(v)) return v.some(ignoredByMinMax)
  if (v instanceof Map) return [...v].some(([k, x]) => ignoredByMinMax(k) || ignoredByMinMax(x))
  return false
}

/**
 * Before 24, min/max only dropped a NULL or NaN at the top level; inside a tuple or map a
 * NULL was the smallest value and a NaN compared unordered (equal), so the first one stuck.
 */
const oldMinMaxCompare = (a: unknown, b: unknown): number => {
  const nullish = (v: unknown) => v === null || v === undefined
  if (nullish(a)) return nullish(b) ? 0 : -1
  if (nullish(b)) return 1
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) || Number.isNaN(b)) return 0
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = oldMinMaxCompare(a[i], b[i])
      if (c) return c
    }
    return a.length - b.length
  }
  if (a instanceof Map && b instanceof Map) {
    const ea = [...a]
    const eb = [...b]
    for (let i = 0; i < Math.min(ea.length, eb.length); i++) {
      const c =
        oldMinMaxCompare((ea[i] as [unknown, unknown])[0], (eb[i] as [unknown, unknown])[0]) ||
        oldMinMaxCompare((ea[i] as [unknown, unknown])[1], (eb[i] as [unknown, unknown])[1])
      if (c) return c
    }
    return ea.length - eb.length
  }
  return compareValues(a, b)
}

const minmax = (dir: 1 | -1): AggDef => ({
  ret: (args) => args[0] as CHType,
  run: (rows, _p, args, env) => {
    const old = Number.parseInt(env.version, 10) < 24
    let best: unknown
    for (const r of rows) {
      const x = r[0]
      // A NULL or NaN at the top level is always dropped; from 24 a tuple or map holding one is too.
      if (x === null || x === undefined || (typeof x === 'number' && Number.isNaN(x))) continue
      if (!old && ignoredByMinMax(x)) continue
      if (best === undefined || (old ? oldMinMaxCompare(x, best) : compareValues(x, best)) * dir > 0) best = x
    }
    if (best === undefined) return defaultOf(args[0] as CHType)
    return best
  },
})

const KINDS: Record<string, (t: CHType, first: CHType) => boolean> = {
  n: isNumber,
  e: (t) => isNumber(t) || t.base.startsWith('Enum'),
  q: (t) => isNumber(t) || isTimeLike(t),
  i: (t) => isInt(t) || t.base === 'Bool',
  u: (t) => /^(UInt8|Bool)$/.test(t.base),
  s: (t, f) => typeToString(t) === typeToString(f),
  a: isArray,
  m: (t) => isArray(t) || isTuple(t),
  g: (t) => t.base === 'AggregateFunction',
  d: (t) => /^(Dynamic|JSON|Object)/.test(t.base),
  x: () => true,
}

function checkArgs(name: string, sig: string, args: CHType[], params: unknown[], version = '') {
  const [, early, body = '', win, pc, pn] = /^(!?)([a-z?*]*)(#?)(?:([:;])(\d))?/.exec(sig) as string[]
  const major = Number.parseInt(version, 10) || 0
  // Before 25 groupConcat took no separator at all, so a second argument was an arity error.
  if (name === 'groupConcat' && args.length > 1 && major && major < 25)
    throw new CHError(42, `Number of arguments for aggregate function groupConcat doesn't match: passed ${args.length}`)
  const ks: string[] = []
  let min = 0
  let max = 0
  let opt = false
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (c === '?') opt = true
    else {
      ks.push(c)
      if (body[i + 1] === '*') {
        max = Number.POSITIVE_INFINITY
        i++
      } else {
        max++
        if (!opt) min++
      }
    }
  }
  const kinds = () => {
    const j = args.findIndex((t, j) => j < max && !isNothing(t) && !KINDS[ks[Math.min(j, ks.length - 1)] as string]?.(bare(t), bare(args[0] as CHType)))
    if (j >= 0) throw new CHError(43, `Illegal type ${typeToString(args[j] as CHType)} of argument #${j + 1} for aggregate function ${name}`)
  }
  // 23.3 checks the argument count before the kinds; later versions check the kinds first.
  if (early && !(major && major < 24)) kinds()
  // A window-only function called outside OVER is a bad-argument error before 26,
  // where rank/denseRank instead report the argument count.
  if (win && major && (major < 24 || (major < 26 && /^(rank|denseRank)$/.test(name))))
    throw new CHError(36, `Window function ${name} can only be used with OVER`)
  if (win && major >= 26 && /^(rank|denseRank)$/.test(name))
    throw new CHError(42, `Number of arguments for aggregate function ${name} doesn't match: passed ${args.length}`)
  if (args.length < min || args.length > max) throw new CHError(42, `Number of arguments for aggregate function ${name} doesn't match: passed ${args.length}`)
  kinds()
  if (params.length < Number(pn ?? 0)) throw new CHError(pc === ';' ? 36 : 42, `Aggregate function ${name} requires ${pn} parameters`)
  if (win) throw new CHError(36, `Window function ${name} can only be used with OVER`)
}

function defaultOf(t: CHType): unknown {
  const b = stripLC(t)
  if (b.base === 'Nullable') return null
  if (/String/.test(b.base)) return ''
  if (b.base === 'Array') return []
  return 0
}

const M64 = (1n << 64n) - 1n

/** ClickHouse's intHash64, the 64-bit MurmurHash3 finalizer. */
function intHash64(x: bigint): bigint {
  x &= M64
  x ^= x >> 33n
  x = (x * 0xff51afd7ed558ccdn) & M64
  x ^= x >> 33n
  x = (x * 0xc4ceb9fe1a85ec53n) & M64
  x ^= x >> 33n
  return x
}

/** The smallest power of two that is at least n. */
function nextPow2(n: number): number {
  let p = 1
  while (p < n) p *= 2
  return p
}

/**
 * The order a ClickHouse set iterates in: open addressing with linear probing, slots
 * visited in index order. The table starts at initCap and grows by four (HashTableGrower)
 * once it is half full. A zero/empty key is kept aside and comes out first.
 * hashOf returns null for that key.
 */
function setIterationOrder<T>(values: T[], hashOf: (v: T) => bigint | null, initCap: number): T[] {
  let cap = initCap
  let slots: (T | undefined)[] = new Array(cap)
  let slotHashes: bigint[] = new Array(cap)
  let size = 0
  let special: T | undefined
  let hasSpecial = false
  const place = (v: T, h: bigint) => {
    let p = Number(h & BigInt(cap - 1))
    while (slots[p] !== undefined) p = (p + 1) & (cap - 1)
    slots[p] = v
    slotHashes[p] = h
    size++
  }
  for (const v of values) {
    const h = hashOf(v)
    if (h === null) {
      if (!hasSpecial) {
        hasSpecial = true
        special = v
        size++
      }
      continue
    }
    place(v, h)
    if (size > cap / 2) {
      const oldSlots = slots
      const oldHashes = slotHashes
      cap = 4 * nextPow2(size)
      slots = new Array(cap)
      slotHashes = new Array(cap)
      size = 0
      for (let i = 0; i < oldSlots.length; i++) {
        const x = oldSlots[i]
        if (x !== undefined) place(x, oldHashes[i] as bigint)
      }
    }
  }
  const out: T[] = []
  if (hasSpecial) out.push(special as T)
  for (const x of slots) if (x !== undefined) out.push(x)
  return out
}

const u64Bytes = (x: bigint): Uint8Array => {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, x), true)
  return b
}

/**
 * Hash of a numeric groupUniqArray key, or null for the zero key the set keeps aside.
 * Up to 25.x every numeric type hashes with intHash64 (signed values sign-extended,
 * floats by their bits). 26.x switched the integer set to HashCRC32 over the value
 * widened to 64 bits.
 */
function numericSetHash(v: unknown, t: CHType, major: number): bigint | null {
  const b = bare(t)
  let raw: bigint
  if (isFloat(b)) raw = leValue(scalarBytesOf(v, b))
  else {
    const bytes = scalarBytesOf(v, b)
    raw = leValue(bytes)
    if (!isUnsigned(b) && b.base !== 'Bool') raw = BigInt.asUintN(64, BigInt.asIntN(bytes.length * 8, raw))
  }
  raw &= M64
  if (raw === 0n) return null
  if (major >= 26 && !isFloat(b)) return BigInt(crc32c(0xffffffff, u64Bytes(raw)))
  return intHash64(raw)
}

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** The bytes a non-numeric groupUniqArray set hashes: the value's Native serialization. */
function setValueBytes(v: unknown, t: CHType): Uint8Array {
  const b = bare(t)
  if (b.base === 'Array') return concatBytes((v as unknown[]).map((x) => setValueBytes(x, inner(b))))
  if (b.base === 'Tuple') {
    const els = tupleElements(b)
    return concatBytes(els.map((e, i) => setValueBytes((v as unknown[])?.[i], e.type)))
  }
  if (t.base === 'Nullable') return v === null ? new Uint8Array([1]) : concatBytes([new Uint8Array([0]), setValueBytes(v, inner(t))])
  return scalarBytesOf(v, b)
}

/** The numeric types the aggregate stores as plain numbers (the rest go through serialization). */
const numericSetType = (t: CHType): boolean =>
  isNumber(t) || t.base === 'IPv4' || t.base.startsWith('Date') || t.base.startsWith('Enum') || (INT_BITS[t.base] ?? 0) > 0

/** The 32-bit hash a uniq sketch counts, or null for a value it hashes another way (floats, strings...). */
function uniqHash(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) return null
  return Number(intHash64(BigInt.asUintN(64, BigInt(v))) & 0xffffffffn) >>> 0
}

/* uniqCombined / uniqCombined64: CombinedCardinalityEstimator.h - an exact set
 * of hashed keys (16, then 2^(K-5), one bit more for 32-bit keys) and then a
 * HyperLogLogCounter with precision K. At K = 17 it corrects the estimate with
 * ClickHouse's bias table (UniqCombinedBiasData.cpp). */

const UNIQ_COMBINED_RAW_ESTIMATES = [
  99791.8496, 101386.91930000001, 105450.95623333333, 108128.01393333334, 110851.10286666667, 113620.01383333335, 116434.98796666665, 119295.74893333332,
  122202.58199999998, 124783.45270000001, 127775.84493333333, 130432.03390000002, 133122.13506666667, 136239.7482, 139004.69996666667, 141803.40813333335,
  144228.62236666665, 147089.61343333335, 149984.35636666667, 152912.8223666667, 155449.4413666667, 158440.23733333332, 161029.4043, 164080.25746666666,
  166720.31723333334, 169384.27826666666, 172521.4491666667, 175235.4233, 177971.46556666668, 180730.04403333334, 183510.69883333333, 186313.77773333332,
  189138.67343333332, 191985.62490000002, 194853.55733333333, 197259.4243333333, 200165.33826666666, 203093.2792, 205550.0133666667, 208515.49296666667,
  211500.27113333336, 214002.73933333336, 217022.66503333332, 219554.61286666666, 222611.62203333332, 225172.43516666666, 228261.63369999998, 230849.9269333333,
  233450.9665, 236588.48176666666, 239217.14506666665, 241858.01729999995, 245040.88769999996, 247707.505, 250385.32816666667, 253072.74516666666,
  255772.3767333333, 259026.62416666665, 261750.1933, 264484.4988666667, 267229.4741, 269983.9762, 272747.6032, 275521.9937, 278306.35263333336,
  281100.67233333335, 283902.65756666666, 286716.28403333336, 289537.95599999995, 292368.9353666667, 295207.7315, 298055.9653333333, 300911.9654666667,
  303204.35336666665, 306077.9537333333, 308958.00193333335, 311845.22890000005, 314741.81600000005, 317644.8173333333, 319972.31696666667, 322888.63776666665,
  325811.89053333335, 328741.73743333324, 331091.32163333334, 334034.29806666664, 336984.6469666666, 339939.86216666666, 342309.7939, 345278.14656666666,
  348252.3204333333, 350635.0094666667, 353618.8034000001, 356610.7431333333, 359005.6872333333, 362005.8481, 365011.9431333333, 367422.15616666665,
  370439.9724666667, 373460.6025, 375879.31826666667, 378908.1752, 381335.98703333334, 384373.7107666666, 387416.2068333333, 389852.7087666667, 392901.8697,
  395343.33469999995, 398401.5141333333, 400851.9174, 403917.6844666666, 406371.6598333334, 409440.80490000005, 412517.26203333336, 414981.9741666666,
  418063.8305, 420530.6776, 423616.6512666666, 426088.72699999996, 429181.1127666666, 431657.64166666666, 434757.3337, 437235.97023333336, 440338.2023666667,
  442823.12679999997, 445932.7757666667, 448419.81309999997, 451533.39386666665, 454026.96746666665, 457147.8259333333, 459643.8253666666, 462140.6687333334,
  465264.5323, 467767.3770333333, 470899.63109999994, 473406.5693999999, 476540.8793333333, 479051.11850000004, 482189.9576, 484701.15849999996,
  487836.66456666664, 490348.32859999995, 492863.5349666667, 496009.21856666665, 498525.42956666666, 501674.7545333333, 504197.08666666667, 507345.7158333334,
  509865.2856, 512385.7114666667, 515538.75786666665, 518061.9924333333, 521216.2575333333, 523741.7463333334, 526898.6196333334, 529426.4153666666,
  531957.1346999999, 535122.4158, 537654.0189, 540820.3046333335, 543353.1055, 545886.3092666665, 549053.4182666666, 551588.0846666667, 554757.5437333334,
  557292.4032000001, 559828.7957, 562997.8541333332, 565534.2980666666, 568709.6649999999, 571249.7172666666, 573790.0703666667, 576966.0044666667,
  579505.9694666667, 582682.2277, 585223.6823, 587764.2020666667, 590940.0571666666, 593483.1912666665, 596026.3725, 599205.4451, 601746.4072333333,
  604921.6576333332, 607463.0489333333, 610007.9545333334, 613191.4748666667, 615738.8463666667, 618922.8917333334, 621470.0042333334, 624017.6801333333,
  627203.1910333333, 629749.1271666667, 632298.0367666667, 635482.3311666666, 638030.0856333333, 641214.3490333334, 643760.2273333333, 646307.8729,
  649497.0210000001, 652049.6203333334, 654923.103,
] as const

const UNIQ_COMBINED_BIASES = [
  83406.8496, 84682.41930000001, 83634.45623333333, 81199.51393333334, 78810.60286666667, 76467.51383333335, 74170.48796666665, 71919.24893333334, 69714.082,
  67821.95270000001, 65702.34493333333, 63885.5339, 62102.63506666666, 60108.2482, 58400.199966666674, 56725.90813333334, 55317.122366666656,
  53705.113433333325, 52126.856366666674, 50582.32236666667, 49284.94136666667, 47802.73733333333, 46557.904299999995, 45135.75746666667, 43941.817233333335,
  42771.77826666667, 41435.949166666665, 40315.9233, 39217.96556666667, 38142.54403333333, 37089.19883333333, 36058.277733333336, 35049.17343333334, 34062.1249,
  33096.05733333334, 32306.924333333332, 31378.83826666667, 30472.7792, 29734.513366666666, 28865.99296666667, 28016.77113333333, 27324.23933333333,
  26510.165033333327, 25847.112866666674, 25070.122033333333, 24435.935166666663, 23691.133699999995, 23084.426933333332, 22490.466500000006,
  21793.981766666664, 21227.645066666664, 20673.517299999996, 20022.387699999996, 19494.005, 18976.828166666663, 18469.24516666666, 17973.876733333327,
  17394.124166666665, 16922.693300000003, 16461.998866666672, 16011.974100000001, 15571.476200000005, 15140.103200000012, 14719.493699999992,
  14308.852633333338, 13908.172333333341, 13515.15756666667, 13133.78403333333, 12760.455999999986, 12396.435366666663, 12040.231499999994, 11693.465333333335,
  11354.465466666676, 11090.853366666668, 10769.453733333328, 10454.501933333328, 10146.728900000007, 9848.316, 9556.31733333334, 9327.816966666656,
  9049.137766666672, 8777.390533333344, 8512.237433333328, 8305.821633333331, 8053.79806666668, 7809.146966666663, 7569.362166666669, 7383.2939,
  7156.646566666673, 6935.8204333333315, 6762.50946666667, 6551.303400000004, 6348.243133333327, 6187.18723333332, 5992.348100000003, 5803.44313333333,
  5657.656166666672, 5480.472466666678, 5306.102499999989, 5168.818266666669, 5002.675199999988, 4874.487033333319, 4717.210766666666, 4564.70683333333,
  4445.208766666678, 4299.36970000001, 4184.834699999997, 4048.0141333333354, 3942.4174000000057, 3813.1844666666584, 3711.159833333329, 3585.304899999998,
  3466.7620333333325, 3375.4741666666523, 3262.3304999999914, 3173.1775999999954, 3064.151266666653, 2980.226999999994, 2877.6127666666675, 2798.141666666663,
  2702.8336999999883, 2625.4702333333166, 2532.7023666666646, 2461.626799999998, 2376.275766666678, 2307.313100000019, 2225.89386666668, 2163.4674666666738,
  2089.325933333341, 2029.3253666666667, 1970.1687333333346, 1899.032300000011, 1845.8770333333425, 1783.1310999999987, 1734.0693999999978, 1673.3793333333258,
  1627.618499999992, 1571.457600000004, 1526.6585000000002, 1467.1645666666639, 1422.8285999999982, 1382.0349666666687, 1332.7185666666676, 1292.9295666666683,
  1247.2545333333353, 1213.5866666666698, 1167.2158333333402, 1130.785599999993, 1095.21146666667, 1053.2578666666716, 1020.4924333333329, 979.7575333333225,
  949.2463333333241, 911.1196333333113, 882.9153666666631, 857.6347000000145, 827.915800000017, 803.5189000000051, 774.8046333333477, 751.6055000000051,
  728.8092666666489, 700.9182666666651, 679.5846666666524, 654.0437333333539, 632.9032000000007, 613.2956999999975, 587.3541333333123, 567.7980666666408,
  548.164999999979, 532.2172666666642, 516.5703666666523, 497.5044666666848, 481.4694666666522, 462.72769999998854, 448.1823000000052, 432.7020666666601,
  413.5571666666656, 400.69126666665153, 387.8724999999977, 371.94510000001173, 356.90723333331215, 337.1576333333117, 322.54893333330983, 311.4545333333469,
  299.97486666667584, 291.3463666666842, 280.39173333333264, 271.5042333333404, 263.1801333333521, 253.69103333332654, 243.62716666665315, 236.53676666668616,
  225.83116666666078, 217.58563333332617, 206.84903333332235, 196.72733333332386, 188.37289999997788, 182.52100000000792, 179.12033333334452, 177.1030000000028,
] as const

const UNIQ_COMBINED_THRESHOLD = 177700

/** HyperLogLogBiasEstimator's linear interpolation of the bias table. */
function uniqCombinedBias(raw: number): number {
  const est: readonly number[] = UNIQ_COMBINED_RAW_ESTIMATES
  const bias: readonly number[] = UNIQ_COMBINED_BIASES
  let lo = 0
  let hi = est.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((est[mid] as number) < raw) lo = mid + 1
    else hi = mid
  }
  if (lo === est.length) return bias[est.length - 1] as number
  if (lo === 0 || est[lo] === raw) return bias[lo] as number
  const [e1, e2] = [est[lo - 1] as number, est[lo] as number]
  const [b1, b2] = [bias[lo - 1] as number, bias[lo] as number]
  return b1 + ((b2 - b1) / (e2 - e1)) * (raw - e1)
}

const trailingZeros = (x: bigint): number => {
  let n = 0
  while ((x & 1n) === 0n) {
    x >>= 1n
    n++
  }
  return n
}

/** HyperLogLogCounter's estimate over `bits`-wide hashes (HashValueType) at precision K. */
function hllCount(keys: bigint[], K: number, bits: number, bias: boolean): number {
  const m = 1 << K
  const maxRank = bits - K + 1
  const mask = BigInt(m - 1)
  const regs = new Uint8Array(m)
  for (const k of keys) {
    const h = bits === 32 ? k & 0xffffffffn : k
    const bucket = Number(h & mask)
    const tail = h >> BigInt(K)
    const rank = tail === 0n ? maxRank : Math.min(maxRank, trailingZeros(tail) + 1)
    if (rank > (regs[bucket] as number)) regs[bucket] = rank
  }
  const counts = new Uint32Array(maxRank + 1)
  let zeros = 0
  for (const r of regs) {
    counts[r] = (counts[r] as number) + 1
    if (r === 0) zeros++
  }
  let denominator = counts[maxRank] as number
  for (let i = maxRank - 1; i >= 0; i--) denominator = denominator / 2 + (counts[i] as number)
  const raw = ((0.7213 / (1 + 1.079 / m)) * m * m) / denominator
  let estimate: number
  if (raw > 2 ** 32 / 30) estimate = raw
  else if (bias) {
    estimate = raw <= 5 * m ? raw - uniqCombinedBias(raw) : raw
    const linear = zeros ? m * (Math.log(m) - Math.log(zeros)) : estimate
    if (linear < UNIQ_COMBINED_THRESHOLD) estimate = linear
  } else if (raw <= 2.5 * m) estimate = zeros ? m * (Math.log(m) - Math.log(zeros)) : raw
  else estimate = raw
  return Math.floor(estimate + 0.5)
}

/** The 64-bit hash uniqCombined counts for one row (HashValueType keeps its low bits). */
function uniqCombinedHash(vals: unknown[], types: CHType[]): bigint | null {
  if (types.length > 1 || isTuple(bare(types[0] as CHType))) return hll12VariadicKey(vals, types)
  const b = bare(types[0] as CHType)
  const v = vals[0]
  if (b.base === 'String' || b.base === 'FixedString' || b.base === 'IPv6') return cityHash64Bytes(scalarBytesOf(v, b))
  if (b.base === 'Float32' || b.base === 'Float64') return intHash64(leValue(scalarBytesOf(v, b)))
  // The column's in-memory integer, sign-extended for signed types like intHash64's UInt64 argument.
  const bytes = scalarBytesOf(v, b)
  if (bytes.length > 8) return null
  const raw = leValue(bytes)
  return intHash64(isUnsigned(b) || b.base === 'Bool' ? raw : BigInt.asUintN(64, BigInt.asIntN(bytes.length * 8, raw)))
}

/** uniqCombined (`wide` false) and uniqCombined64 (`wide` true). */
function uniqCombinedCount(rows: unknown[][], params: unknown[], args: CHType[], wide: boolean): number {
  const exact = () => new Set(rows.map((r) => rowKey(r))).size
  const K = params.length ? toNumber(params[0]) : 17
  if (!(Number.isInteger(K) && K >= 5 && K <= 32)) return exact()
  const t = args.length === 1 ? bare(args[0] as CHType) : null
  const stringKey = t !== null && (t.base === 'String' || t.base === 'FixedString' || t.base === 'IPv6')
  // A String argument is always counted through a 64-bit key, even in uniqCombined.
  const key32 = !wide && !stringKey
  const keys = new Set<bigint>()
  for (const r of rows) {
    // A NULL argument is skipped, like the server's null-map path.
    if (r.some((x) => x === null)) continue
    const h = uniqCombinedHash(r, args)
    if (h === null) return exact()
    keys.add(key32 ? h & 0xffffffffn : h)
  }
  if (keys.size <= 16) return keys.size
  // The exact hash set grows to 2^(K-5), one bit more when keys are 32-bit.
  const mediumMax = 2 ** (K - 5 + (key32 ? 1 : 0))
  if (keys.size <= mediumMax) return keys.size
  return hllCount([...keys], K, key32 ? 32 : 64, K === 17)
}

/* uniqHLL12: a set of up to 16 exact keys, then a HyperLogLog counter with
 * precision 12 over a 32-bit hash (HyperLogLogCounter.h). Its estimate is
 * computed from the 12-bit registers and corrected for small cardinalities. */

const HLL12_BITS = 12
const HLL12_BUCKETS = 1 << HLL12_BITS
const HLL12_MAX_RANK = 32 - HLL12_BITS + 1

/** intHash32<0>: the Wang mix IntHash32<Key> applies before the HLL keeps 32 bits. */
function hll12Hash(x: bigint): number {
  const m = (1n << 64n) - 1n
  const rotr = (v: bigint, r: bigint) => ((v >> r) | (v << (64n - r))) & m
  let key = x & m
  key = (~key + (key << 18n)) & m
  key ^= rotr(key, 31n)
  key = (key * 21n) & m
  key ^= rotr(key, 11n)
  key = (key + (key << 6n)) & m
  key ^= rotr(key, 22n)
  return Number(key & 0xffffffffn) >>> 0
}

function hll12Update(regs: Uint8Array, hash: number): void {
  const bucket = hash & (HLL12_BUCKETS - 1)
  // The bucket takes the low bits, the rank counts the trailing zeros of the rest.
  const tail = hash >>> HLL12_BITS
  const rank = tail === 0 ? HLL12_MAX_RANK : Math.min(HLL12_MAX_RANK, 32 - Math.clz32(tail & -tail))
  if (rank > (regs[bucket] as number)) regs[bucket] = rank
}

function hll12Count(regs: Uint8Array): number {
  const counts = new Uint32Array(HLL12_MAX_RANK + 1)
  let zeros = 0
  for (const r of regs) {
    counts[r] = (counts[r] as number) + 1
    if (r === 0) zeros++
  }
  // The denominator is the harmonic mean's sum 2^-rank, rebuilt from rank counts.
  let denominator = counts[HLL12_MAX_RANK] as number
  for (let i = HLL12_MAX_RANK - 1; i >= 0; i--) denominator = denominator / 2 + (counts[i] as number)
  const alpha = 0.7213 / (1 + 1.079 / HLL12_BUCKETS)
  const raw = (alpha * HLL12_BUCKETS * HLL12_BUCKETS) / denominator
  let estimate: number
  if (raw > 2 ** 32 / 30) estimate = raw
  else if (raw <= 2.5 * HLL12_BUCKETS) estimate = zeros ? HLL12_BUCKETS * (Math.log(HLL12_BUCKETS) - Math.log(zeros)) : raw
  else estimate = raw
  return Math.floor(estimate + 0.5)
}

const leValue = (b: Uint8Array) => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n)
const bitsOf = (n: number, float: boolean): bigint => {
  const b = new Uint8Array(float ? 8 : 4)
  const v = new DataView(b.buffer)
  if (float) v.setFloat64(0, n, true)
  else v.setFloat32(0, n, true)
  return leValue(b)
}

/** The 64-bit key AggregateFunctionUniqHLL12Data inserts for one argument value. */
function hll12Key(v: unknown, t: CHType): bigint {
  const b = bare(t)
  const bytes = scalarBytesOf(v, b)
  if (b.base === 'String' || b.base === 'FixedString' || b.base === 'IPv6' || b.base === 'UUID') return cityHash64Bytes(bytes)
  const raw = leValue(bytes)
  // A float key is stored as its bits cast to the float, then cast back: the value can round.
  if (b.base === 'Float32') return bitsOf(Math.fround(Number(Math.trunc(Math.fround(Number(raw))))), false) & 0xffffffffn
  if (b.base === 'Float64') return bitsOf(Number(BigInt(Math.trunc(Number(raw)))), true)
  return raw
}

/** Flatten tuple arguments: ClickHouse hashes a tuple's elements as separate arguments. */
function uniqArgs(vals: unknown[], types: CHType[]): [unknown, CHType][] {
  const out: [unknown, CHType][] = []
  for (let i = 0; i < types.length; i++) {
    const t = bare(types[i] as CHType)
    if (t.base === 'Tuple') {
      const els = tupleElements(t)
      const v = vals[i] as unknown[]
      for (let j = 0; j < els.length; j++) out.push([v?.[j], els[j]?.type as CHType])
    } else out.push([vals[i], t])
  }
  return out
}

/** UniqVariadicHash<false, ...>: CityHash64 of each argument, folded with Hash128to64. */
function hll12VariadicKey(vals: unknown[], types: CHType[]): bigint {
  const flat = uniqArgs(vals, types)
  const first = flat[0] as [unknown, CHType]
  let h = cityHash64Bytes(scalarBytesOf(first[0], first[1]))
  for (let i = 1; i < flat.length; i++) {
    const [v, t] = flat[i] as [unknown, CHType]
    h = hash128to64(cityHash64Bytes(scalarBytesOf(v, t)), h)
  }
  return h
}

function uniqHLL12Count(rows: unknown[][], args: CHType[]): number {
  const variadic = args.length > 1 || isTuple(bare(args[0] as CHType))
  // Variadic data hashes with TrivialHash: the key is already a hash.
  const hashOf = (k: bigint) => (variadic ? Number(k & 0xffffffffn) : hll12Hash(k))
  const small = new Set<bigint>()
  let regs: Uint8Array | null = null
  for (const r of rows) {
    // A NULL argument is skipped, like the server's null-map path.
    if (r.some((x) => x === null)) continue
    const key = variadic ? hll12VariadicKey(r, args) : hll12Key(r[0], args[0] as CHType)
    if (regs) {
      hll12Update(regs, hashOf(key))
      continue
    }
    if (small.has(key)) continue
    if (small.size < 16) {
      small.add(key)
      continue
    }
    regs = new Uint8Array(HLL12_BUCKETS)
    for (const k of small) hll12Update(regs, hashOf(k))
    hll12Update(regs, hashOf(key))
    small.clear()
  }
  return regs ? hll12Count(regs) : small.size
}

// ---------------------------------------------------------------------------
// 80-bit extended precision (x86 long double), for gini's exact rounding.

interface Ld {
  /** Significand, normalized to 64 bits (or zero), times 2^e. */
  m: bigint
  e: number
}

const LD_ZERO: Ld = { m: 0n, e: 0 }
const LD_LIMIT = 512

/** Round an arbitrary significand to the 64-bit extended precision, ties to even. */
function ldRound(m: bigint, e: number): Ld {
  if (m === 0n) return LD_ZERO
  let x = m < 0n ? -m : m
  const sign = m < 0n ? -1n : 1n
  const bits = x.toString(2).length
  if (bits > 64) {
    const shift = bits - 64
    const keep = x >> BigInt(shift)
    const rem = x & ((1n << BigInt(shift)) - 1n)
    const half = 1n << BigInt(shift - 1)
    x = keep + (rem > half || (rem === half && (keep & 1n) === 1n) ? 1n : 0n)
    e += shift
    if (x === 1n << 64n) {
      x >>= 1n
      e += 1
    }
  } else if (bits < 64) {
    x <<= BigInt(64 - bits)
    e -= 64 - bits
  }
  return { m: sign * x, e }
}

/** Exact conversion of a double (the C++ toLongDouble for floating-point values). */
function ldFromNumber(x: number): Ld {
  if (x === 0) return LD_ZERO
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x, true)
  const hi = view.getUint32(4, true)
  const lo = view.getUint32(0, true)
  const exp = ((hi >>> 20) & 0x7ff) - 1023
  const frac = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo)
  const m = frac | (1n << 52n)
  return ldRound(x < 0 ? -m : m, exp - 52)
}

function ldAdd(a: Ld, b: Ld): Ld {
  if (a.m === 0n) return b
  if (b.m === 0n) return a
  if (a.e > b.e + LD_LIMIT) return a
  if (b.e > a.e + LD_LIMIT) return b
  const e = Math.min(a.e, b.e)
  return ldRound((a.m << BigInt(a.e - e)) + (b.m << BigInt(b.e - e)), e)
}

const ldSub = (a: Ld, b: Ld): Ld => ldAdd(a, { m: -b.m, e: b.e })

const ldMul = (a: Ld, b: Ld): Ld => (a.m === 0n || b.m === 0n ? LD_ZERO : ldRound(a.m * b.m, a.e + b.e))

function ldDiv(a: Ld, b: Ld): Ld {
  if (b.m === 0n) return LD_ZERO
  if (a.m === 0n) return LD_ZERO
  // Keep at least 66 quotient bits so the final rounding sees the remainder.
  let shift = 66 + b.m.toString(2).length - a.m.toString(2).length
  if (shift < 0) shift = 0
  const q = ((a.m < 0n ? -a.m : a.m) << BigInt(shift)) / (b.m < 0n ? -b.m : b.m)
  return ldRound(a.m < 0n !== b.m < 0n ? -q : q, a.e - b.e - shift)
}

/** The correctly rounded double (long double to Float64). */
const ldToNumber = (a: Ld): number => Number(a.m) * 2 ** a.e

export const AGGREGATES: Record<string, AggDef> = {
  count: { a: '?x', ret: () => U64, run: (rows) => rows.length, notNullable: true },
  sum: {
    a: 'e',
    ret: (args) => sumType(args[0] as CHType),
    run: (rows, _p, args) => {
      const rt = sumType(args[0] as CHType)
      // A Decimal sum keeps its exact scaled integer.
      if (isDecimal(rt) && rows.some((r) => r[0] instanceof DecimalValue)) {
        const scale = decimalScale(args[0] as CHType)
        let s = 0n
        for (const r of rows) s += decimalOperand(r[0], scale)
        return new DecimalValue(s, scale)
      }
      if (isFloat(rt) || !(isInt(bare(rt)) || bare(rt).base === 'Bool' || bare(rt).base.startsWith('Enum'))) {
        let s = 0
        for (const r of rows) s += toNumber(r[0])
        return isFloat(rt) ? s : Math.round(s * 1e9) / 1e9
      }
      // The server's integer accumulator is 64-bit (or wider) and wraps on overflow.
      return sumWrap(
        rows.map((r) => r[0]),
        rt
      )
    },
  },
  sumWithOverflow: {
    a: 'n',
    ret: (args) => bare(args[0] as CHType),
    run: (rows, _p, args) => {
      // The accumulator is the argument's own type, so integers wrap at its width.
      const t = bare(args[0] as CHType)
      return isInt(t) || t.base === 'Bool'
        ? sumWrap(
            rows.map((r) => r[0]),
            t
          )
        : rows.reduce((s, r) => s + toNumber(r[0]), 0)
    },
  },
  avg: {
    a: 'n',
    ret: () => F64,
    run: (rows, _p, args) => {
      if (!rows.length) return Number.NaN
      const t = bare(args[0] as CHType)
      // An integer average sums in the server's 64-bit accumulator, which wraps on overflow.
      if (isInt(t) || t.base === 'Bool') {
        let sum = 0n
        for (const r of rows) sum += typeof r[0] === 'bigint' ? (r[0] as bigint) : BigInt(Math.trunc(toNumber(r[0])))
        const wide = (INT_BITS[t.base] ?? 0) > 64
        const bits = wide ? (INT_BITS[t.base] as number) : 64
        const wrapped = isUnsigned(t) || t.base === 'Bool' ? BigInt.asUintN(bits, sum) : BigInt.asIntN(bits, sum)
        return Number(wrapped) / rows.length
      }
      return rows.reduce((s, r) => s + toNumber(r[0]), 0) / rows.length
    },
  },
  min: minmax(-1),
  max: minmax(1),
  any: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[0]?.[0] : defaultOf(args[0] as CHType)) },
  anyLast: { ret: (args) => args[0] as CHType, run: (rows, _p, args) => (rows.length ? rows[rows.length - 1]?.[0] : defaultOf(args[0] as CHType)) },
  anyHeavy: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => {
      // The server keeps a candidate and a counter: a repeat of the candidate raises
      // the counter, anything else lowers it, and a zero counter lets the next value
      // become the candidate. NULLs are skipped.
      let best: unknown
      let bestKey: string | undefined
      let count = 0
      for (const r of rows) {
        const v = r[0]
        if (v === null) continue
        const k = valueKey(v)
        if (count === 0) {
          best = v
          bestKey = k
          count = 1
        } else if (k === bestKey) count++
        else count--
      }
      return count === 0 && best === undefined ? defaultOf(args[0] as CHType) : best
    },
  },
  argMax: {
    a: 'xx',
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args, env) => {
      // 24.x and 25.x keep the last maximum on a tie; 23.3 and 26.x keep the first.
      const major = Number.parseInt(env.version, 10)
      let best: unknown[] | undefined
      for (const r of rows) {
        const c = best ? compareValues(r[1], best[1]) : 1
        if (c > 0 || (c === 0 && major >= 24 && major < 26)) best = r
      }
      return best ? best[0] : defaultOf(args[0] as CHType)
    },
  },
  argMin: {
    a: 'xx',
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => {
      let best: unknown[] | undefined
      for (const r of rows) if (!best || compareValues(r[1], best[1]) < 0) best = r
      return best ? best[0] : defaultOf(args[0] as CHType)
    },
  },
  uniq: { a: 'xx*', ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqExact: { a: 'xx*', ret: () => U64, run: (rows) => new Set(rows.map((r) => rowKey(r))).size, notNullable: true },
  uniqCombined: {
    a: 'xx*',
    ret: () => U64,
    run: (rows, params, args) => uniqCombinedCount(rows, params, args, false),
    notNullable: true,
  },
  uniqCombined64: {
    a: 'xx*',
    ret: () => U64,
    run: (rows, params, args) => uniqCombinedCount(rows, params, args, true),
    notNullable: true,
  },
  uniqHLL12: { a: 'xx*', ret: () => U64, run: (rows, _params, args) => uniqHLL12Count(rows, args), notNullable: true },
  groupArray: {
    ret: (args, params, env, paramTypes) => {
      zeroParam('groupArray', params, paramTypes, env)
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, params) => {
      const all = rows.map((r) => r[0])
      return params.length ? all.slice(0, toNumber(params[0])) : all
    },
    notNullable: true,
  },
  groupUniqArray: {
    ret: (args, params, env, paramTypes) => {
      zeroParam('groupUniqArray', params, paramTypes, env)
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, params, args, env) => {
      // A zero max_elements keeps nothing.
      if (params.length && toNumber(params[0]) === 0) return []
      const t = bare(args[0] as CHType)
      const major = Number.parseInt(env.version, 10)
      const seen = new Map<string, unknown>()
      for (const r of rows) if (!seen.has(valueKey(r[0]))) seen.set(valueKey(r[0]), r[0])
      const values = [...seen.values()]
      // 26.x keeps UInt8 in a bitmap, which iterates in ascending order.
      if (major >= 26 && (t.base === 'UInt8' || t.base === 'Bool')) return values.sort((a, b) => toNumber(a) - toNumber(b))
      if (major >= 26 && t.base === 'Int8') {
        const u8 = (x: unknown) => Number(BigInt.asUintN(8, BigInt(toNumber(x))))
        return values.sort((a, b) => u8(a) - u8(b))
      }
      if (numericSetType(t)) return setIterationOrder(values, (v) => numericSetHash(v, t, major), 16)
      return setIterationOrder(
        values,
        (v) => {
          const bytes = setValueBytes(v, t)
          return bytes.length ? cityHash64Bytes(bytes) : null
        },
        8
      )
    },
    notNullable: true,
  },
  groupArrayDistinct: {
    ret: (args) => ({ base: 'Array', args: [stripNullable(args[0] as CHType)] }),
    run: (rows) => [...new Map(rows.map((r) => [valueKey(r[0]), r[0]])).values()],
    notNullable: true,
  },
  topK: topK(false),

  varPop: moments((m) => variance(m, 0)),
  varSamp: moments((m) => variance(m, 1)),
  stddevPop: moments((m) => Math.sqrt(variance(m, 0))),
  stddevSamp: moments((m) => Math.sqrt(variance(m, 1))),
  skewPop: moments((m) => central(m, 3) / variance(m, 0) ** 1.5),
  skewSamp: moments((m) => central(m, 3) / variance(m, 1) ** 1.5),
  kurtPop: moments((m) => central(m, 4) / variance(m, 0) ** 2),
  kurtSamp: moments((m) => central(m, 4) / variance(m, 1) ** 2),
  varPopStable: welford(([n, c]) => c / n),
  varSampStable: welford(([n, c]) => c / (n - 1)),
  stddevPopStable: welford(([n, c]) => Math.sqrt(c / n)),
  stddevSampStable: welford(([n, c]) => Math.sqrt(c / (n - 1))),
  covarPopStable: welford(([n, c]) => c / n, 2),
  covarSampStable: welford(([n, c]) => c / (n - 1), 2),
  corrStable: welford(([, c, x, y]) => c / Math.sqrt(x * y), 2),
  covarPop: pairs(cov(0)),
  covarSamp: pairs(cov(1)),
  corr: pairs(corr),
  covarPopMatrix: pairs(cov(0), true),
  covarSampMatrix: pairs(cov(1), true),
  corrMatrix: pairs(corr, true),
  simpleLinearRegression: {
    a: 'nn',
    ret: () => T('Tuple(k Float64, b Float64)'),
    run: (rows) => {
      // Least squares fit y = k * x + b.
      const n = rows.length
      let sx = 0
      let sy = 0
      let sxx = 0
      let sxy = 0
      for (const r of rows) {
        const x = toNumber(r[0])
        const y = toNumber(r[1])
        sx += x
        sy += y
        sxx += x * x
        sxy += x * y
      }
      const k = (n * sxy - sx * sy) / (n * sxx - sx * sx)
      return [k, (sy - k * sx) / n]
    },
  },
  sumMap: mapAgg('sum'),
  minMap: mapAgg('min'),
  maxMap: mapAgg('max'),
  avgWeighted: {
    a: 'nn',
    ret: () => F64,
    run: (rows) => {
      let s = 0
      let w = 0
      for (const r of rows) {
        s += toNumber(r[0]) * toNumber(r[1])
        w += toNumber(r[1])
      }
      return s / w
    },
  },
  first_value_respect_nulls: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => (rows.length ? rows[0]?.[0] : defaultOf(args[0] as CHType)),
    nullAware: true,
  },
  last_value_respect_nulls: {
    ret: (args) => args[0] as CHType,
    run: (rows, _p, args) => (rows.length ? rows[rows.length - 1]?.[0] : defaultOf(args[0] as CHType)),
    nullAware: true,
  },
  deltaSum: {
    a: 'n',
    ret: (args) => bare(args[0] as CHType),
    run: (rows) => rows.reduce((s, r, i) => s + Math.max(0, i ? toNumber(r[0]) - toNumber((rows[i - 1] as unknown[])[0]) : 0), 0),
  },
  // deltaSumTimestamp(value, timestamp): the rows are taken in timestamp order.
  deltaSumTimestamp: {
    a: 'nx',
    ret: (args, _p, env) => {
      // From 25.x an 8-bit timestamp (or Bool) is rejected.
      if (env && Number.parseInt(env.version, 10) >= 25) {
        const ts = bare(args[1] as CHType)
        if (ts.base === 'UInt8' || ts.base === 'Bool')
          throw new CHError(43, `Illegal type ${typeToString(ts)} of argument for aggregate function deltaSumTimestamp, this type is not supported.`)
      }
      return bare(args[0] as CHType)
    },
    // Plain aggregation is deltaSum in row order; the timestamp only orders merged states.
    run: (rows) => rows.reduce((s, r, i) => s + Math.max(0, i ? toNumber(r[0]) - toNumber((rows[i - 1] as unknown[])[0]) : 0), 0),
  },
  groupArrayMovingSum: moving(false),
  groupArrayMovingAvg: moving(true),
  groupArrayInsertAt: {
    a: 'xi',
    ret: (args) => ({ base: 'Array', args: [args[0] as CHType] }),
    run: (rows, [dflt, size], args) => {
      // The first value written at a position wins; gaps hold the default (the first parameter).
      const out: unknown[] = []
      for (const [x, pos] of rows) {
        const p = toNumber(pos)
        if ((size === undefined || p < toNumber(size)) && !(p in out)) out[p] = x
      }
      if (size !== undefined) out.length = Math.max(out.length, toNumber(size))
      return Array.from(out, (x) => (x === undefined ? (dflt ?? defaultOf(args[0] as CHType)) : x))
    },
  },
  groupArrayLast: {
    a: 'x;1',
    ret: (args, [n]) => ({ base: 'Array', args: [positive('groupArrayLast', n) && stripNullable(args[0] as CHType)] }),
    run: (rows, [n]) => {
      // A ring buffer: the last n values, by position modulo n.
      const out: unknown[] = []
      rows.forEach((r, i) => {
        out[i % toNumber(n)] = r[0]
      })
      return out
    },
    notNullable: true,
  },
  groupArraySorted: {
    a: 'x;1',
    ret: (args, [n], env, paramTypes) => {
      if (!zeroParam('groupArraySorted', [n], paramTypes, env)) positive('groupArraySorted', n)
      return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    },
    run: (rows, [n]) =>
      rows
        .map((r) => r[0])
        .sort(compareValues)
        .slice(0, toNumber(n)),
    notNullable: true,
  },
  groupConcat: {
    a: 'x?s',
    ret: () => T('String'),
    run: (rows, [sep = '', limit], args) => {
      const t = args[0] as CHType
      return rows
        .slice(0, limit === undefined ? undefined : toNumber(limit))
        .map((r) => valueText(r[0], t, 'UTC'))
        .join(String(sep))
    },
  },
  topKWeighted: topK(true),
  rankCorr: {
    a: 'nn',
    ret: () => F64,
    run: (rows) => {
      // Spearman: 1 - 6 Σd² / (n (n² - 1)) over ranks, ties sharing their mean rank.
      const rank = (j: number) => {
        const order = rows.map((r, i) => [toNumber(r[j]), i] as [number, number]).sort((a, b) => a[0] - b[0])
        const out: number[] = []
        for (let i = 0; i < order.length; ) {
          let k = i
          while (k + 1 < order.length && (order[k + 1] as [number, number])[0] === (order[i] as [number, number])[0]) k++
          for (let q = i; q <= k; q++) out[(order[q] as [number, number])[1]] = (i + k) / 2 + 1
          i = k + 1
        }
        return out
      }
      if (rows.some((r) => Number.isNaN(toNumber(r[0]) + toNumber(r[1])))) return Number.NaN
      const [x, y] = [rank(0), rank(1)]
      const n = rows.length
      const d = x.reduce((s, v, i) => s + (v - (y[i] as number)) ** 2, 0)
      return 1 - (6 * d) / (n * (n * n - 1))
    },
  },
  regr_count: { a: 'nn', ret: () => U64, run: (rows) => rows.length },
  regr_avgx: regr(([n, x]) => x / n),
  regr_avgy: regr(([n, , y]) => y / n),
  regr_sxx: regr(([n, x, , , xx]) => xx - (x * x) / n),
  regr_syy: regr(([n, , y, , , yy]) => yy - (y * y) / n),
  regr_sxy: regr(([n, x, y, xy]) => xy - (x * y) / n),
  regr_slope: regr(([n, x, y, xy, xx]) => (xy - (x * y) / n) / (xx - (x * x) / n)),
  regr_intercept: regr(([n, x, y, xy, xx]) => y / n - ((xy - (x * y) / n) / (xx - (x * x) / n)) * (x / n)),
  regr_r2: regr(([n, x, y, xy, xx, yy]) => (xy - (x * y) / n) ** 2 / ((xx - (x * x) / n) * (yy - (y * y) / n))),
  groupBitmapAnd: bitmapOp('And'),
  groupBitmapOr: bitmapOp('Or'),
  groupBitmapXor: bitmapOp('Xor'),
  argAndMax: argAnd(1),
  argAndMin: argAnd(-1),
  boundingRatio: {
    a: 'nn',
    ret: () => F64,
    run: (rows) => {
      // Slope between the points with the smallest and the largest x.
      let lo: unknown[] | undefined
      let hi: unknown[] | undefined
      for (const r of rows) {
        if (!lo || toNumber(r[0]) < toNumber(lo[0])) lo = r
        if (!hi || toNumber(r[0]) > toNumber(hi[0])) hi = r
      }
      return lo && hi ? (toNumber(hi[1]) - toNumber(lo[1])) / (toNumber(hi[0]) - toNumber(lo[0])) : Number.NaN
    },
  },
  groupBitOr: bits((a, b) => a | b),
  groupBitAnd: bits((a, b) => a & b),
  groupBitXor: bits((a, b) => a ^ b),
  groupBitmap: {
    a: 'i',
    // The element type is the bitmap's: a 128-bit or wider integer is not one.
    ret: (args) => {
      const t = bare(args[0] as CHType)
      if (!/^(U?Int(8|16|32|64)|Bool)$/.test(t.base)) throw new CHError(43, `Illegal type ${typeToString(t)} of argument #1 for aggregate function groupBitmap`)
      return t
    },
    run: (rows) => new Set(rows.map((r) => valueKey(r[0]))).size,
    // -State keeps the serialized bitmap, with the Nullable wrapper's marker byte.
    state: (rows, _params, args) =>
      new AggState(
        rows,
        bitmapStateText(
          rows.map((r) => r[0]),
          args[0] as CHType
        )
      ),
  },
  uniqUpTo: {
    a: 'xx*',
    ret: (_a, [n = 5]) => {
      if (!Number.isInteger(n) || (n as number) < 0 || (n as number) >= 2 ** 64) throw new CHError(70, `Conversion of parameter ${n} of uniqUpTo overflows`)
      if ((n as number) > 100) throw new CHError(69, 'Too large parameter for aggregate function uniqUpTo. Maximum: 100')
      return U64
    },
    run: (rows, [n = 5]) => Math.min(new Set(rows.map((r) => rowKey(r))).size, (n as number) + 1),
    notNullable: true,
  },
  sumKahan: {
    a: 'n',
    ret: () => F64,
    run: (rows) => {
      let s = 0
      let c = 0
      for (const r of rows) {
        const y = toNumber(r[0]) - c
        const t = s + y
        c = t - s - y
        s = t
      }
      return s
    },
  },
  sumCount: {
    a: 'n',
    ret: (args) => ({ base: 'Tuple', args: [sumType(args[0] as CHType), U64] }),
    run: (rows, p, args, env) => [(AGGREGATES.sum as AggDef).run(rows, p, args, env), rows.length],
  },
  entropy: {
    a: 'xx*',
    ret: () => F64,
    run: (rows) => {
      const freq = new Map<string, number>()
      for (const r of rows) freq.set(rowKey(r), (freq.get(rowKey(r)) ?? 0) + 1)
      let h = 0
      for (const f of freq.values()) h -= (f / rows.length) * Math.log2(f / rows.length)
      return h
    },
  },
  gini: {
    a: 'n',
    ret: () => F64,
    // Collects every value (the coefficient needs them sorted), like the server's state.
    run: (rows) => {
      const vals: number[] = []
      for (const r of rows) {
        const x = toNumber(r[0])
        if (Number.isNaN(x)) continue
        if (!Number.isFinite(x)) throw new CHError(36, 'Aggregate function `gini` does not support infinite values')
        if (x < 0) throw new CHError(36, 'Aggregate function `gini` does not support negative values')
        vals.push(x)
      }
      const n = vals.length
      if (n < 2) return Number.NaN
      vals.sort((a, b) => a - b)
      const max = vals[n - 1] as number
      if (max === 0 || !Number.isFinite(max)) return Number.NaN
      // The server accumulates in long double (64-bit significand), so every
      // operation is rounded here too; a plain double sum loses the last bit.
      const maxF = ldFromNumber(max)
      let sum = LD_ZERO
      for (const x of vals) sum = ldAdd(sum, ldDiv(ldFromNumber(x), maxF))
      // Adjacent differences sum the pairwise differences: sum_{i<j}(x_j - x_i) = sum_i i*(n-i)*(x_{i+1} - x_i).
      let pair = LD_ZERO
      for (let i = 0; i + 1 < n; i++) {
        const diff = ldSub(ldFromNumber(vals[i + 1] as number), ldFromNumber(vals[i] as number))
        const term = ldMul(ldMul(ldDiv(diff, maxF), ldFromNumber(i + 1)), ldFromNumber(n - i - 1))
        pair = ldAdd(pair, term)
      }
      return ldToNumber(ldDiv(pair, ldMul(ldFromNumber(n), sum)))
    },
  },
  singleValueOrNull: {
    ret: (args) => makeNullable(args[0] as CHType),
    run: (rows) => (rows.length && rows.every((r) => valueKey(r[0]) === valueKey(rows[0]?.[0])) ? rows[0]?.[0] : null),
  },
  nothing: { a: '?x*', ret: (args) => args[0] ?? T('Nothing'), run: (_r, _p, args) => (args[0] ? defaultOf(args[0]) : null) },
  nothingNull: {
    a: '?x*',
    ret: (_a, _p, env) => {
      // 23.3 lists the name but has no aggregate behind it.
      if (env && Number.parseInt(env.version, 10) < 24) throw new CHError(63, 'Unknown aggregate function nothingNull')
      return T('Nullable(Nothing)')
    },
    run: () => null,
  },
  nothingUInt64: { a: '?x*', ret: () => U64, run: () => 0, notNullable: true },
  categoricalInformationValue: {
    a: 'uuu*',
    rejectsNothing: true,
    ret: (a) => {
      // A NULL-only column has no usable type; NULL among typed values is fine.
      for (const t of a)
        if (bare(t).base === 'Nothing') throw new CHError(43, 'Illegal type Nothing of argument for aggregate function categoricalInformationValue')
      return T('Array(Float64)')
    },
    notNullable: true,
    run: (rows, _p, args) => {
      // Per category, rows with the category set split by the target (the last argument).
      const k = args.length - 1
      const c = Array.from({ length: k + 1 }, (): [number, number] => [0, 0])
      for (const r of rows) {
        const y = truthy(r[k]) ? 1 : 0
        c.forEach((x, i) => {
          if (i === k || truthy(r[i])) x[y]++
        })
      }
      const [n0, n1] = c.pop() as [number, number]
      return c.map(([x0, x1]) => (x0 / n0 - x1 / n1) * (Math.log(x0 / n0) - Math.log(x1 / n1)))
    },
  },
}
AGGREGATES.COUNT = AGGREGATES.count as AggDef
AGGREGATES.uniqTheta = AGGREGATES.uniq as AggDef
for (const [k, v] of Object.entries({ any: 'first', anyLast: 'last' }))
  for (const n of [`${k}_respect_nulls`, `${k}RespectNulls`, `${k === 'any' ? 'anyValue' : k}RespectNulls`, `${v}ValueRespectNulls`])
    AGGREGATES[n] = AGGREGATES[`${v}_value_respect_nulls`] as AggDef

for (const s of (
  '/lin/f64 Deterministic/lin/f64/d Exact/idx/same ExactLow/low/same ExactHigh/high/same ExactInclusive/lin/f64 ExactExclusive/exc/f64 ExactWeighted/cum/same/w ' +
  'Timing/timing/f32//t TimingWeighted/timingW/f32/w/t TDigest/td/f32 TDigestWeighted/td/f32/w BFloat16/cum/f64//b BFloat16Weighted/cum/f64/w/b ' +
  'InterpolatedWeighted/iw/same/w ExactWeightedInterpolated/lin/f64/w'
).split(' ')) {
  const [k, pick, rt, second = '', map = ''] = s.split('/') as string[]
  const picker = PICKS[pick as string] ?? PICKS_TIMING[pick as string]
  AGGREGATES[`quantile${k}`] = AGGREGATES[`median${k}`] = quantileDef(picker as Pick, rt as string, second, MAPS[map], false, k === '')
  AGGREGATES[`quantiles${k}`] = quantileDef(picker as Pick, rt as string, second, MAPS[map], true, k === '')
}

/**
 * exponentialTimeDecayedSum/Count/Avg/Max: a row's weight is exp(-(t_last - t) / alpha),
 * so older rows fade by their time distance from the last one.
 */
function expDecayed(kind: 'sum' | 'count' | 'avg' | 'max'): AggDef {
  const value = (r: unknown[]) => (kind === 'count' ? 1 : toNumber(r[0]))
  const time = (r: unknown[]) => toNumber(kind === 'count' ? r[0] : r[1])
  const fold = (rows: unknown[][], alpha: number) => {
    let [sum, weight, max, last] = [0, 0, 0, 0]
    rows.forEach((r, i) => {
      const x = value(r)
      const t = time(r)
      const decay = i ? Math.exp(-(t - last) / alpha) : 0
      sum = i ? sum * decay + x : x
      weight = i ? weight * decay + 1 : 1
      max = i ? Math.max(max * decay, x) : x
      last = t
    })
    return kind === 'sum' ? sum : kind === 'count' ? weight : kind === 'avg' ? (weight ? sum / weight : Number.NaN) : max
  }
  const def: AggDef = {
    // A missing value/time pair is bad arguments before 24, an arity error after.
    a: 'x?x:0',
    ret: (args, params, env) => {
      const old = Number.parseInt(env?.version ?? '', 10) < 24
      // Before 24 a missing parameter or argument is bad arguments; after, an error 42.
      if (!params.length) throw new CHError(old ? 36 : 42, `Aggregate function exponentialTimeDecayed${kind} requires 1 parameter`)
      // Count weighs each row by 1, so its time is the only argument.
      if (args.length < (kind === 'count' ? 1 : 2))
        throw new CHError(old ? 36 : 42, `Aggregate function exponentialTimeDecayed${kind} requires ${kind === 'count' ? 1 : 2} arguments`)
      return F64
    },
    run: (rows, params) => fold(rows, toNumber(params[0])),
  }
  // Sum, count and average are plain add/remove terms; max has no cheap removal.
  if (kind === 'max') return def
  def.window = (params, _args, ret) => {
    const alpha = toNumber(params[0])
    let [sum, weight, last, n] = [0, 0, 0, 0]
    const live = (r: unknown[]) => !r.some((x) => x === null)
    return {
      add: (r) => {
        if (!live(r)) return
        const t = time(r)
        if (n) {
          const decay = Math.exp(-(t - last) / alpha)
          sum = sum * decay + value(r)
          weight = weight * decay + 1
        } else {
          sum = value(r)
          weight = 1
        }
        last = t
        n++
      },
      // The frame only moves forward, so the row is always the oldest one.
      remove: (r) => {
        if (!live(r)) return
        const decay = Math.exp(-(last - time(r)) / alpha)
        sum -= value(r) * decay
        weight -= decay
        if (--n === 0) [sum, weight] = [0, 0]
      },
      value: () => (kind === 'sum' ? sum : kind === 'count' ? weight : n && weight ? sum / weight : hasNullable(ret) ? null : Number.NaN),
    }
  }
  return def
}
AGGREGATES.exponentialTimeDecayedSum = expDecayed('sum')
AGGREGATES.exponentialTimeDecayedCount = expDecayed('count')
AGGREGATES.exponentialTimeDecayedAvg = expDecayed('avg')
AGGREGATES.exponentialTimeDecayedMax = expDecayed('max')

/** exponentialMovingAverage: y = d*y + (1-d)*x with half-life alpha per time unit (d = 2^(-dt/alpha)). */
AGGREGATES.exponentialMovingAverage = {
  a: 'xx:1',
  ret: () => F64,
  run: (rows, params) => {
    const alpha = toNumber(params[0])
    let y = 0
    let last: number | undefined
    for (const r of rows) {
      const t = toNumber(r[1])
      const d = 2 ** (-(last === undefined ? 1 : t - last) / alpha)
      y = d * y + (1 - d) * toNumber(r[0])
      last = t
    }
    return y
  },
}

/**
 * ClickHouse's pcg32_fast (mcg_xsh_rs_64_32): a 64-bit multiplicative generator
 * whose output is the previous state through XSH-RS.
 */
class Pcg32Fast {
  private state: bigint
  constructor(seed: bigint | number) {
    this.state = (BigInt(seed) | 3n) & M64
  }
  next(): number {
    const old = this.state
    this.state = (old * 6364136223846793005n) & M64
    const rshift = Number(old >> 61n)
    const x = old ^ (old >> 22n)
    return Number((x >> BigInt(22 + rshift)) & 0xffffffffn)
  }
  /** A uniform value below lim, as the sampler's genRandom draws it. */
  bounded(lim: number): number {
    if (lim <= 0xffffffff) return this.next() % lim
    return Number(((BigInt(this.next()) << 32n) + BigInt(this.next())) % BigInt(lim))
  }
  clone(): Pcg32Fast {
    const c = new Pcg32Fast(0)
    c.state = this.state
    return c
  }
}

/**
 * The ReservoirSampler behind quantile/median: keeps 8192 values with a
 * pcg32_fast seeded from 123456, so a result is reproducible and a merge of
 * partial states is faithful. Before 25 the arithmetic on states merged a
 * sampler with itself without the aliasing guard, which corrupted the sample.
 */
class ReservoirSampler {
  static readonly COUNT = 8192
  samples: unknown[] = []
  total = 0
  rng = new Pcg32Fast(123456)
  insert(v: unknown): void {
    if (typeof v === 'number' && Number.isNaN(v)) return
    this.total++
    if (this.samples.length < ReservoirSampler.COUNT) this.samples.push(v)
    else {
      const rnd = this.rng.bounded(this.total)
      if (rnd < ReservoirSampler.COUNT) this.samples[rnd] = v
    }
  }
  clone(): ReservoirSampler {
    const c = new ReservoirSampler()
    c.samples = this.samples.slice()
    c.total = this.total
    c.rng = this.rng.clone()
    return c
  }
  merge(b: ReservoirSampler): void {
    // Merging an object with itself cannot improve the sample.
    if (this === b) return
    this.mergeInto(b)
  }
  /** The pre-25 merge: no self check, so a self-merge reads the array it is still growing. */
  mergeAliased(b: ReservoirSampler): void {
    if (b.total <= ReservoirSampler.COUNT) {
      for (let i = 0; i < b.samples.length; i++) this.insert(b.samples[i])
      return
    }
    this.mergeInto(b)
  }
  private mergeInto(b: ReservoirSampler): void {
    const count = ReservoirSampler.COUNT
    if (b.total <= count) {
      for (let i = 0; i < b.samples.length; i++) this.insert(b.samples[i])
      return
    }
    if (this.total <= count) {
      const from = this.samples.slice()
      this.samples = b.samples.slice()
      this.total = b.total
      for (const x of from) this.insert(x)
      return
    }
    // Replace our reservoir with b's, each element with probability b.total / (a.total + b.total).
    this.total += b.total
    const frequency = this.total / b.total
    if (frequency * 2 >= count) {
      const rnd = this.rng.bounded(Math.trunc(frequency))
      if (rnd < count) this.samples[rnd] = b.samples[rnd]
    } else {
      for (let i = 0; i < count; i += frequency) {
        const idx = Math.trunc(i)
        this.samples[idx] = b.samples[idx]
      }
    }
  }
}

// Every unseeded groupArraySample state gets a different seed, as the server seeds each
// from a thread-local generator. A counter keeps fakehouse deterministic; 23.3 used one
// fixed seed for every group instead.
let sampleSeed = 0

AGGREGATES.groupArraySample = {
  a: 'x:1',
  ret: (args, params, env, paramTypes) => {
    if (params.length > 2) throw new CHError(42, 'Incorrect number of parameters for aggregate function groupArraySample, should be 1 or 2.')
    if (zeroParam('groupArraySample', params, paramTypes, env)) return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
    if (params.length > 1) positive('groupArraySample', params[1])
    return { base: 'Array', args: [stripNullable(args[0] as CHType)] }
  },
  run: (rows, params, _args, env) => {
    const max = toNumber(params[0])
    if (max === 0) return []
    const major = Number.parseInt(env.version, 10)
    // 23.3's sampler kept the fixed ReservoirSampler seed, so every group sampled alike.
    const seed = params.length > 1 ? BigInt(toNumber(params[1])) : major < 24 ? 123456n : (BigInt(sampleSeed++) * 0x9e3779b97f4a7c15n) & M64
    const rng = new Pcg32Fast(seed)
    const out: unknown[] = []
    for (let total = 1; total <= rows.length; total++) {
      const v = (rows[total - 1] as unknown[])[0]
      if (out.length < max) out.push(v)
      else {
        const rnd = rng.bounded(total)
        if (rnd < max) out[rnd] = v
      }
    }
    return out
  },
}

// Contingency-table statistics: cramersV, cramersVBiasCorrected, theilsU and contingency.
function pairTable(rows: unknown[][]) {
  const cells = new Map<string, Map<string, number>>()
  const xs = new Map<string, number>()
  const ys = new Map<string, number>()
  for (const r of rows) {
    const x = valueKey(r[0])
    const y = valueKey(r[1])
    const m = cells.get(x) ?? (cells.set(x, new Map()).get(x) as Map<string, number>)
    m.set(y, (m.get(y) ?? 0) + 1)
    xs.set(x, (xs.get(x) ?? 0) + 1)
    ys.set(y, (ys.get(y) ?? 0) + 1)
  }
  return { cells, xs, ys, n: rows.length }
}
/**
 * A ClickHouse HashTable (initial degree 4, linear probing, four times the
 * cells when half full) holding counters. theilsU reads its cells in memory
 * order, and that order changes the last bits of the floating-point sums.
 */
class CrossTabMap {
  private cap = 16
  private cells: ({ key: bigint; n: number } | undefined)[] = new Array(16)
  private size = 0
  private hasZero = false
  private zeroCount = 0
  constructor(private readonly hash: (key: bigint) => bigint) {}

  add(key: bigint): void {
    if (key === 0n) {
      this.hasZero = true
      this.zeroCount++
      return
    }
    const h = this.hash(key)
    let p = Number(h & BigInt(this.cap - 1))
    while (this.cells[p] && (this.cells[p] as { key: bigint }).key !== key) p = (p + 1) & (this.cap - 1)
    const cell = this.cells[p]
    if (cell) cell.n++
    else {
      this.cells[p] = { key, n: 1 }
      this.size++
      if (this.size > this.cap / 2) this.resize()
    }
  }

  get(key: bigint): number {
    if (key === 0n) return this.zeroCount
    let p = Number(this.hash(key) & BigInt(this.cap - 1))
    while (this.cells[p] && (this.cells[p] as { key: bigint }).key !== key) p = (p + 1) & (this.cap - 1)
    return this.cells[p]?.n ?? 0
  }

  entries(): [bigint, number][] {
    const out: [bigint, number][] = this.hasZero ? [[0n, this.zeroCount]] : []
    for (const c of this.cells) if (c) out.push([c.key, c.n])
    return out
  }

  private resize(): void {
    const oldCap = this.cap
    this.cap = oldCap * 4
    const next: ({ key: bigint; n: number } | undefined)[] = new Array(this.cap)
    for (let i = 0; i < oldCap; i++) next[i] = this.cells[i]
    this.cells = next
    const reinsert = (cell: { key: bigint; n: number }, from: number): void => {
      const home = Number(this.hash(cell.key) & BigInt(this.cap - 1))
      if (home === from) return
      let p = home
      while (this.cells[p] && this.cells[p] !== cell) p = (p + 1) & (this.cap - 1)
      if (this.cells[p]) return
      this.cells[p] = cell
      this.cells[from] = undefined
    }
    let i = 0
    for (; i < oldCap; i++) {
      const cell = this.cells[i]
      if (cell) reinsert(cell, i)
    }
    while (i < this.cap && this.cells[i]) {
      reinsert(this.cells[i] as { key: bigint; n: number }, i)
      i++
    }
  }
}
const statAgg = (f: (t: ReturnType<typeof pairTable>, env: Env) => number): AggDef => ({
  a: 'xx',
  ret: (args) => {
    // Composite arguments are not implemented, as on the server.
    if (args.some((t) => isArray(t) || isTuple(t) || bare(t).base === 'Map')) throw new CHError(48, 'fakehouse does not implement this aggregate function')
    return F64
  },
  run: (rows, _p, _a, env) => f(pairTable(rows), env),
})
/** Before 26.1 the pair statistics ignored empty cells and reported the Theil index negated. */
const newStats = (env: Env) => Number.parseInt(env.version, 10) >= 26
/** Pearson chi-squared: over every cell from 26.1, over the non-empty cells before. */
function chiSquareVersioned(t: ReturnType<typeof pairTable>, all: boolean): number {
  let c = 0
  for (const [x, m] of t.cells)
    for (const [y, o] of m) {
      const e = ((t.xs.get(x) as number) * (t.ys.get(y) as number)) / t.n
      c += (o - e) ** 2 / e
    }
  if (all) for (const [x, rx] of t.xs) for (const [y, cy] of t.ys) if (!t.cells.get(x)?.has(y)) c += (rx * cy) / t.n
  return c
}
AGGREGATES.contingency = statAgg((t, env) => {
  const c = chiSquareVersioned(t, newStats(env))
  // The old code divided the statistic by n before the contingency coefficient.
  return newStats(env) ? Math.sqrt(c / (c + t.n)) : Math.sqrt(c / (c + t.n * t.n))
})
AGGREGATES.cramersV = statAgg((t, env) => Math.sqrt(chiSquareVersioned(t, newStats(env)) / (t.n * Math.min(t.xs.size - 1, t.ys.size - 1))))
AGGREGATES.cramersVBiasCorrected = statAgg((t, env) => {
  const n = t.n
  const r = t.xs.size
  const k = t.ys.size
  // The same chi-squared as cramersV: empty cells count from 26.1 on.
  const phi2 = chiSquareVersioned(t, newStats(env)) / n
  const phi2corr = Math.max(0, phi2 - ((k - 1) * (r - 1)) / (n - 1))
  const rcorr = r - (r - 1) ** 2 / (n - 1)
  const kcorr = k - (k - 1) ** 2 / (n - 1)
  return Math.sqrt(phi2corr / Math.min(kcorr - 1, rcorr - 1))
})
AGGREGATES.theilsU = {
  a: 'xx',
  ret: (args) => {
    if (args.some((t) => isArray(t) || isTuple(t) || bare(t).base === 'Map')) throw new CHError(48, 'fakehouse does not implement this aggregate function')
    return F64
  },
  run: (rows, _p, args, env) => {
    const n = rows.length
    if (n < 2) return Number.NaN
    // The server hashes each argument's native bytes and keeps three HashMaps.
    const ca = new CrossTabMap((k) => k)
    const cb = new CrossTabMap((k) => k)
    const cab = new CrossTabMap((pair) => hash128to64(pair & M64, pair >> 64n))
    for (const r of rows) {
      const h1 = cityHash64Bytes(scalarBytesOf(r[0], args[0] as CHType))
      const h2 = cityHash64Bytes(scalarBytesOf(r[1], args[1] as CHType))
      ca.add(h1)
      cb.add(h2)
      cab.add((h2 << 64n) | h1)
    }
    // The exact operation order of TheilsUData::getResult.
    let hA = 0
    for (const [, c] of ca.entries()) hA += (c / n) * Math.log(c / n)
    let dep = 0
    for (const [pair, c] of cab.entries()) dep += (c / n) * Math.log(c / cb.get(pair >> 64n))
    dep -= hA
    dep /= hA
    return newStats(env) ? -dep : dep
  },
}

// ---------------------------------------------------------------------------
// Two-sample tests. The second argument is the sample index: 0 is one sample,
// every other value the other; the first argument is the measured value.

interface Moments {
  n: number
  mean: number
  m2: number
}
function samples(rows: unknown[][]): [Moments, Moments] {
  const g: [Moments, Moments] = [
    { n: 0, mean: 0, m2: 0 },
    { n: 0, mean: 0, m2: 0 },
  ]
  for (const r of rows) {
    const x = toNumber(r[0])
    const s = g[toNumber(r[1]) === 0 ? 0 : 1] as Moments
    s.n++
    const d = x - s.mean
    s.mean += d / s.n
    s.m2 += d * (x - s.mean)
  }
  return g
}
const sampleVariance = (s: Moments) => (s.n > 1 ? s.m2 / (s.n - 1) : Number.NaN)

/** lgamma via the Lanczos approximation (g = 7, 9 terms). */
function lgamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x)
  x -= 1
  let a = c[0] as number
  const t = x + 7.5
  for (let i = 1; i < 9; i++) a += (c[i] as number) / (x + i)
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a)
}
/** Continued fraction of the incomplete beta function (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300
  let c = 1
  let d = 1 - ((a + b) * x) / (a + 1)
  if (Math.abs(d) < FPMIN) d = FPMIN
  d = 1 / d
  let h = d
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < 1e-16) break
  }
  return h
}
/** Regularized incomplete beta I_x(a, b). */
function incBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b
}
/** Two-sided p-value of Student's t. */
const tPValue = (t: number, df: number) => (t === 0 ? 1 : incBeta(df / 2, 0.5, df / (df + t * t)))

// ---------------------------------------------------------------------------
// Boost 1.90's erf/erfc for double (the 53-bit branch). The server's normal CDF
// is erfc(-x / sqrt(2)) / 2, so these reproduce its p-values bit for bit.

function evalPoly(P: readonly number[], z: number): number {
  let s = P[P.length - 1] as number
  for (let i = P.length - 2; i >= 0; i--) s = s * z + (P[i] as number)
  return s
}

function frexp(x: number): [number, number] {
  if (x === 0 || !Number.isFinite(x)) return [x, 0]
  let e = Math.floor(Math.log2(Math.abs(x))) + 1
  let m = x / 2 ** e
  while (Math.abs(m) >= 1) {
    m /= 2
    e++
  }
  while (Math.abs(m) < 0.5) {
    m *= 2
    e--
  }
  return [m, e]
}

const ldexp = (x: number, e: number) => x * 2 ** e

/** The exp(-z*z) factor of the erfc branches, split so the square stays exact. */
function erfcExp(z: number): number {
  const [frac, expon] = frexp(z)
  let hi = Math.floor(ldexp(frac, 26))
  hi = ldexp(hi, expon - 26)
  const lo = z - hi
  const sq = z * z
  const errSqr = hi * hi - sq + 2 * hi * lo + lo * lo
  return Math.exp(-sq) * Math.exp(-errSqr)
}

function boostErfImp(z: number, invert: boolean): number {
  let prefixMultiplier = 1
  let prefixAdder = 0
  if (z < 0) {
    z = -z
    if (!invert) prefixMultiplier = -1
    else if (z > 0.5) {
      prefixAdder = 2
      prefixMultiplier = -1
    } else {
      invert = false
      prefixAdder = 1
    }
  }
  let result: number
  if (z < 0.5) {
    if (z < 1e-10) {
      result = z === 0 ? 0 : z * 1.125 + z * 0.0033791670955125737
    } else {
      const Y = 1.0449485778808594
      const P = [0.08343058921465318, -0.3381651344593609, -0.050999073514677744, -0.007727583458021333, -0.0003227801209646057]
      const Q = [1, 0.455004033050794, 0.08752226001422525, 0.008585719250744061, 0.000370900071787748]
      const zz = z * z
      result = z * (Y + evalPoly(P, zz) / evalPoly(Q, zz))
    }
  } else if (invert ? z < 28 : z < 5.929999828338623) {
    invert = !invert
    if (z < 1.5) {
      const Y = 0.40593576431274414
      const P = [-0.09809059221628125, 0.17811466584112035, 0.19100369579677542, 0.08889003689678844, 0.01950490012512188, 0.0018042453829701423]
      const Q = [1, 1.8475907098300222, 1.4262800484551132, 0.5780528048899024, 0.12385097467900864, 0.011338523357700142, 3.3751147248309467e-6]
      result = Y + evalPoly(P, z - 0.5) / evalPoly(Q, z - 0.5)
      result *= Math.exp(-z * z) / z
    } else if (z < 2.5) {
      const Y = 0.5067281723022461
      const P = [-0.024350047620769845, 0.03865403750357072, 0.04394818964209516, 0.017567943631180208, 0.0032396240629084215, 0.00023583911559688073]
      const Q = [1, 1.5399149494855244, 0.9824037091579202, 0.3257329247824444, 0.05639218374204782, 0.004103697239789046]
      result = Y + evalPoly(P, z - 1.5) / evalPoly(Q, z - 1.5)
      result *= erfcExp(z) / z
    } else if (z < 4.5) {
      const Y = 0.5405750274658203
      const P = [0.0029527671653097167, 0.013738442589635533, 0.008408076155555853, 0.0021282562091461863, 0.00025026996154479465, 1.1321240664884757e-5]
      const Q = [1, 1.0421781416693843, 0.4425976594815631, 0.09584927263010615, 0.010598290648487654, 0.00047941126952171447]
      result = Y + evalPoly(P, z - 3.5) / evalPoly(Q, z - 3.5)
      result *= erfcExp(z) / z
    } else {
      const Y = 0.5579090118408203
      const P = [
        0.006280571706269649, 0.01753898340524933, -0.21265225287280423, -0.68771768115365, -2.5518551727311523, -3.2272945176414374, -2.817540111451338,
      ]
      const Q = [1, 2.792577509805753, 11.056723792780016, 15.930646027911795, 22.93673765228806, 13.506417019180288, 5.484091822386417]
      result = Y + evalPoly(P, 1 / z) / evalPoly(Q, 1 / z)
      result *= erfcExp(z) / z
    }
  } else {
    result = 0
    invert = !invert
  }
  if (invert) {
    prefixAdder += prefixMultiplier
    prefixMultiplier = -prefixMultiplier
  }
  return prefixAdder + prefixMultiplier * result
}

const boostErfc = (z: number) => boostErfImp(z, true)
const normalCdf = (x: number) => boostErfc(-x / Math.SQRT2) / 2

function tTest(welch: boolean): AggDef {
  return {
    a: 'xx',
    ret: () => T('Tuple(t_statistic Float64, p_value Float64)'),
    run: (rows) => {
      const [x, y] = samples(rows)
      const vx = sampleVariance(x)
      const vy = sampleVariance(y)
      const t = welch
        ? (x.mean - y.mean) / Math.sqrt(vx / x.n + vy / y.n)
        : (x.mean - y.mean) / Math.sqrt((((x.n - 1) * vx + (y.n - 1) * vy) / (x.n + y.n - 2)) * (1 / x.n + 1 / y.n))
      const df = welch ? (vx / x.n + vy / y.n) ** 2 / ((vx / x.n) ** 2 / (x.n - 1) + (vy / y.n) ** 2 / (y.n - 1)) : x.n + y.n - 2
      return [t, tPValue(t, df)]
    },
  }
}
AGGREGATES.studentTTest = tTest(false)
AGGREGATES.welchTTest = tTest(true)

// ---------------------------------------------------------------------------
// The server's students_t CDF evaluates the incomplete beta in 80-bit long
// double, so its answer is the true value rounded to double. These are a small
// binary floating-point type (192-bit significand) used to reach that value
// beyond double precision.

const BF_PREC = 192
interface BF {
  /** value = m * 2^e, |m| has BF_PREC bits (or is zero) */
  m: bigint
  e: number
}

function bfNorm(m: bigint, e: number): BF {
  if (m === 0n) return { m: 0n, e: 0 }
  const neg = m < 0n
  let a = neg ? -m : m
  const bits = a.toString(2).length
  if (bits > BF_PREC) {
    const shift = BigInt(bits - BF_PREC)
    const q = a >> shift
    const rem = a - (q << shift)
    const half = 1n << (shift - 1n)
    let r = q
    if (rem > half || (rem === half && (q & 1n) === 1n)) r++
    a = r
    e += bits - BF_PREC
    if (a.toString(2).length > BF_PREC) {
      a >>= 1n
      e += 1
    }
  } else if (bits < BF_PREC) {
    a <<= BigInt(BF_PREC - bits)
    e -= BF_PREC - bits
  }
  return { m: neg ? -a : a, e }
}

const bfFromInt = (n: number | bigint): BF => bfNorm(BigInt(n), 0)
const BF_ONE = bfFromInt(1)
const BF_TWO = bfFromInt(2)
const BF_EPS = bfFromInt(2n ** 60n)

function bfFromNumber(x: number): BF {
  if (x === 0 || !Number.isFinite(x)) return { m: 0n, e: 0 }
  const dv = new DataView(new ArrayBuffer(8))
  dv.setFloat64(0, x, false)
  const hi = dv.getUint32(0, false)
  const lo = dv.getUint32(4, false)
  const sign = hi >>> 31 ? -1n : 1n
  let exp = (hi >>> 20) & 0x7ff
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo)
  if (exp === 0) exp = 1 - 1023
  else {
    mant |= 1n << 52n
    exp -= 1023
  }
  return bfNorm(sign * mant, exp - 52)
}

/** Exact decimal rendering of m * 2^e, parsed back by the engine's correctly rounded Number(). */
function bfToNumber(a: BF): number {
  if (a.m === 0n) return 0
  const neg = a.m < 0n
  const m = neg ? -a.m : a.m
  let s: string
  if (a.e >= 0) s = (m << BigInt(a.e)).toString()
  else {
    // m / 2^k = (m * 5^k) / 10^k
    const k = -a.e
    let digits = (m * 5n ** BigInt(k)).toString()
    if (digits.length <= k) digits = '0'.repeat(k - digits.length + 1) + digits
    const cut = digits.length - k
    s = `${digits.slice(0, cut)}.${digits.slice(cut)}`
  }
  return Number((neg ? '-' : '') + s)
}

const bfNeg = (a: BF): BF => ({ m: -a.m, e: a.e })
function bfAdd(a: BF, b: BF): BF {
  if (a.m === 0n) return b
  if (b.m === 0n) return a
  const e = Math.min(a.e, b.e)
  return bfNorm((a.m << BigInt(a.e - e)) + (b.m << BigInt(b.e - e)), e)
}
const bfSub = (a: BF, b: BF): BF => bfAdd(a, bfNeg(b))
const bfMul = (a: BF, b: BF): BF => (a.m === 0n || b.m === 0n ? { m: 0n, e: 0 } : bfNorm(a.m * b.m, a.e + b.e))
function bfDiv(a: BF, b: BF): BF {
  if (a.m === 0n) return { m: 0n, e: 0 }
  const shift = BigInt(BF_PREC + 4)
  return bfNorm((a.m << shift) / b.m, a.e - b.e - (BF_PREC + 4))
}
const bfCmp = (a: BF, b: BF): number => {
  const d = bfSub(a, b).m
  return d > 0n ? 1 : d < 0n ? -1 : 0
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1)
  for (;;) {
    const y = (x + n / x) >> 1n
    if (y >= x) return x
    x = y
  }
}

function bfSqrt(a: BF): BF {
  if (a.m === 0n) return { m: 0n, e: 0 }
  let m = a.m
  let e = a.e
  if (e % 2 !== 0) {
    m <<= 1n
    e -= 1
  }
  const N = m << BigInt(BF_PREC)
  let s = isqrt(N)
  const rem = N - s * s
  if (rem > s || (rem === s && (s & 1n) === 1n)) s++
  return bfNorm(s, (e - BF_PREC) / 2)
}

function bfPowInt(base: BF, k: number): BF {
  let r = BF_ONE
  let b = base
  let n = k
  while (n > 0) {
    if (n % 2 === 1) r = bfMul(r, b)
    b = bfMul(b, b)
    n = Math.floor(n / 2)
  }
  return r
}

/** Parse a decimal literal into the binary float (rounded at BF_PREC bits). */
function bfFromDecimal(s: string): BF {
  const [ip, fp = ''] = s.split('.')
  let v = bfFromInt(BigInt(ip || '0'))
  if (fp) v = bfAdd(v, bfDiv(bfFromInt(BigInt(fp)), bfFromInt(10n ** BigInt(fp.length))))
  return v
}

// 60 digits of pi.
const BF_PI = bfFromDecimal('3.14159265358979323846264338327950288419716939937510582097494')

/** base^p for p a non-negative multiple of 1/2. */
function bfPowHalf(base: BF, p: number): BF {
  const k = Math.floor(p)
  const r = bfPowInt(base, k)
  return p === k ? r : bfMul(r, bfSqrt(base))
}

/** Regularized incomplete beta I_x(a, b) for a = df/2, b = 1/2 (or the two swapped), as a binary float. */
function ibetaHalfValueBF(df: number, xd: number, flip: boolean): BF {
  const x = bfFromNumber(xd)
  const aNum = flip ? 0.5 : df / 2
  const bNum = flip ? df / 2 : 0.5
  const a = bfFromNumber(aNum)
  const b = bfFromNumber(bNum)

  // B(a, b) = B(df/2, 1/2): pi * prod (j+1/2)/(j+1) for half-integer, else 2 * prod j/(j+1/2).
  let beta: BF
  if (df % 2 === 0) {
    const k = df / 2
    beta = BF_TWO
    for (let j = 1; j < k; j++) beta = bfMul(beta, bfDiv(bfFromInt(j), bfAdd(bfFromInt(j), bfFromNumber(0.5))))
  } else {
    const k = (df - 1) / 2
    beta = BF_PI
    for (let j = 0; j < k; j++) beta = bfMul(beta, bfDiv(bfAdd(bfFromInt(j), bfFromNumber(0.5)), bfFromInt(j + 1)))
  }

  // Converge on the smaller tail: the same switch the server's ibeta makes.
  let xx = x
  let aa = aNum
  let bb = bNum
  let complement = false
  if (bfCmp(x, bfDiv(bfAdd(a, BF_ONE), bfAdd(bfAdd(a, b), BF_TWO))) >= 0) {
    xx = bfSub(BF_ONE, x)
    aa = bNum
    bb = aNum
    complement = true
  }

  let sum = BF_ONE
  let term = BF_ONE
  for (let n = 0; ; n++) {
    term = bfMul(bfDiv(bfMul(term, bfFromNumber(aa + bb + n)), bfFromNumber(aa + 1 + n)), xx)
    sum = bfAdd(sum, term)
    if (n > 8 && bfCmp(bfMul(term, BF_EPS), sum) < 0) break
  }

  // x^a * (1-x)^b / (a * B(a, b)) * sum, for the direction chosen above.
  const prefix = bfDiv(bfMul(bfPowHalf(xx, aa), bfPowHalf(bfSub(BF_ONE, xx), bb)), bfMul(bfFromNumber(aa), beta))
  let v = bfMul(prefix, sum)
  if (complement) v = bfSub(BF_ONE, v)
  return v
}

/** Two-sided p-value of Student's t with integer degrees of freedom, as the server computes it. */
function studentTPValue(t: number, df: number): number {
  if (t === 0) return 1
  const x2 = t * t
  // The server uses the tail with the smaller incomplete beta; its final subtraction rounds to double.
  let v: BF
  if (df > 2 * x2) v = bfSub(BF_ONE, ibetaHalfValueBF(df, x2 / (df + x2), true))
  else v = ibetaHalfValueBF(df, df / (df + x2), false)
  return Math.min(1, Math.max(0, bfToNumber(v)))
}

/** The two samples of a statistics aggregate: group 0 and every other index, NaN rows skipped. */
function twoSamples(rows: unknown[][]): [number[], number[]] {
  const x: number[] = []
  const y: number[] = []
  for (const r of rows) {
    const v = toNumber(r[0])
    if (Number.isNaN(v)) continue
    if (toNumber(r[1]) === 0) x.push(v)
    else y.push(v)
  }
  return [x, y]
}

// Mann-Whitney U test over the ranks of the joined samples. Before 25.8 the join
// indexed the second sample modulo the first one's length (a server bug we keep),
// and before 26 identical samples were an error and sd was never guarded.
AGGREGATES.mannWhitneyUTest = {
  a: 'xx',
  ret: () => T('Tuple(u_statistic Float64, p_value Float64)'),
  run: (rows, _p, _a, env) => {
    const major = Number.parseInt(env.version, 10)
    const [x, y] = twoSamples(rows)
    if (!x.length || !y.length) throw new CHError(36, 'Aggregate function mannWhitneyUTest require both samples to be non empty')
    const n = x.length + y.length
    const oldJoin = major < 25
    const at = (i: number): number => (i < x.length ? (x[i] as number) : oldJoin ? (y[i % x.length] as number) : (y[i - x.length] as number))
    const indexes = Array.from({ length: n }, (_, i) => i).sort((i, j) => at(i) - at(j))
    const ranks = new Array<number>(n)
    let left = 0
    let tieNumerator = 0
    while (left < n) {
      let right = left
      while (right < n && at(indexes[left] as number) === at(indexes[right] as number)) right++
      const countEqual = right - left
      if (major < 26 && countEqual === n) throw new CHError(36, 'All numbers in both samples are identical')
      tieNumerator += countEqual ** 3 - countEqual
      const adjusted = (left + right + 1) / 2
      for (let it = left; it < right; it++) ranks[indexes[it] as number] = adjusted
      left = right
    }
    const tieCorrection = major < 26 ? 1 - tieNumerator / (n ** 3 - n) : n > 1 ? 1 - tieNumerator / (n ** 3 - n) : 1
    let r1 = 0
    for (let i = 0; i < x.length; i++) r1 += ranks[i] as number
    const n1 = x.length
    const n2 = y.length
    const u1 = n1 * n2 + (n1 * (n1 + 1)) / 2 - r1
    const u2 = n1 * n2 - u1
    const meanrank = (n1 * n2) / 2 + 0.5
    let sd = Math.sqrt((tieCorrection * n1 * n2 * (n1 + n2 + 1)) / 12)
    if (major >= 26 && !(Math.abs(tieCorrection) > Number.EPSILON)) sd = 0
    let z = sd > Number.EPSILON ? (Math.max(u1, u2) - meanrank) / sd : 0
    if (!Number.isFinite(z)) return [Number.NaN, Number.NaN]
    z = Math.abs(z)
    const p = Math.min(1, Math.max(0, 2 - 2 * normalCdf(z)))
    return [u2, p]
  },
}

// Kolmogorov-Smirnov two-sample test. The statistic walks the sorted samples; the
// p-value is exact (a dynamic program) for samples up to 10000, asymptotic after.
AGGREGATES.kolmogorovSmirnovTest = {
  a: 'xx',
  ret: () => T('Tuple(d_statistic Float64, p_value Float64)'),
  run: (rows) => {
    const [x, y] = twoSamples(rows)
    if (!x.length || !y.length) throw new CHError(36, 'Aggregate function kolmogorovSmirnovTest require both samples to be non empty')
    x.sort((a, b) => a - b)
    y.sort((a, b) => a - b)
    const tol = 1e-7
    let maxS = 2.2250738585072014e-308
    let minS = Number.MAX_VALUE
    let nowS = 0
    let posX = 0
    let posY = 0
    const n1 = x.length
    const n2 = y.length
    const n1d = 1 / n1
    const n2d = 1 / n2
    while (posX < x.length && posY < y.length) {
      if (Math.abs((x[posX] as number) - (y[posY] as number)) >= tol) {
        if ((x[posX] as number) < (y[posY] as number)) {
          nowS += n1d
          posX++
        } else {
          nowS -= n2d
          posY++
        }
      } else {
        let posTmp = posX + 1
        while (posTmp < x.length && Math.abs((x[posTmp] as number) - (x[posX] as number)) <= tol) posTmp++
        nowS += n1d * (posTmp - posX)
        posX = posTmp
        posTmp = posY + 1
        while (posTmp < y.length && Math.abs((y[posTmp] as number) - (y[posY] as number)) <= tol) posTmp++
        nowS -= n2d * (posTmp - posY)
        posY = posTmp
      }
      maxS = Math.max(maxS, nowS)
      minS = Math.min(minS, nowS)
    }
    nowS += n1d * (x.length - posX) - n2d * (y.length - posY)
    minS = Math.min(minS, nowS)
    maxS = Math.max(maxS, nowS)
    const d = Math.max(Math.abs(maxS), Math.abs(minS))

    let pValue = Number.POSITIVE_INFINITY
    const method = Math.max(n1, n2) <= 10000 ? 'exact' : 'asymptotic'
    if (method === 'exact') {
      let m = n1
      let k = n2
      if (k > m) [m, k] = [k, m]
      const fm = m
      const fk = k
      const kd = (0.5 + Math.floor(d * fk * fm - tol)) / (fk * fm)
      const c = new Array<number>(m + 1).fill(0)
      const check = (q: number, r: number, s: number) => Math.abs(r - s) >= q
      c[0] = 0
      for (let j = 1; j <= m; j++) c[j] = check(kd, 0, j / fm) ? 1 : (c[j - 1] as number)
      for (let i = 1; i <= k; i++) {
        if (check(kd, i / fk, 0)) c[0] = 1
        for (let j = 1; j <= m; j++) {
          if (check(kd, i / fk, j / fm)) c[j] = 1
          else {
            const v = i / (i + j)
            const w = j / (i + j)
            c[j] = v * (c[j] as number) + w * (c[j - 1] as number)
          }
        }
      }
      pValue = c[m] as number
    } else {
      const n = Math.min(n1, n2)
      const m = Math.max(n1, n2)
      let p = Math.sqrt((n * m) / (n + m)) * d
      let z = 0
      let s = 0
      let w = 0
      const kMax = Math.trunc(Math.sqrt(2 - Math.log(tol)))
      if (p < 1) {
        z = -((Math.PI / 2) * (Math.PI / 4)) / (p * p)
        w = Math.log(p)
        s = 0
        for (let q = 1; q < kMax; q += 2) s += Math.exp(q * q * z - w)
        p = s / 0.3989422804014327
      } else {
        z = -2 * p * p
        s = -1
        let q = 1
        let oldVal = 0
        let newVal = 1
        while (Math.abs(oldVal - newVal) > tol) {
          oldVal = newVal
          newVal += 2 * s * Math.exp(z * q * q)
          s *= -1
          q++
        }
        p = newVal
      }
      pValue = 1 - p
    }
    return [d, Math.min(1, Math.max(0, pValue))]
  },
}

// Stochastic regression aggregates: target and at least one feature. Before 24 a short argument
// list is a plain count mismatch (42), later it is TOO_FEW_ARGUMENTS_FOR_FUNCTION (35).
// The server trains Adam on mini-batches of 15 rows (defaults: learning rate 1, L2 0.5) and
// leaves a trailing partial batch untrained; the result is the weights followed by the bias.
function stochasticRegression(logistic: boolean): AggDef {
  const name = logistic ? 'stochasticLogisticRegression' : 'stochasticLinearRegression'
  const params = (p: unknown[]): [number, number, number, string] => {
    const num = (v: unknown): number => {
      if (typeof v === 'string') throw new CHError(70, 'Cannot convert String to double')
      return Number(v)
    }
    const lr = p.length > 0 ? num(p[0]) : 1
    const l2 = p.length > 1 ? num(p[1]) : 0.5
    const batch = p.length > 2 ? Number(p[2]) : 15
    const method = p.length > 3 ? p[3] : 'Adam'
    if (typeof method !== 'string') throw new CHError(170, `Bad get: has ${typeof method === 'number' ? 'UInt64' : 'Field'}, requested String`)
    if (method !== 'SGD' && method !== 'Momentum' && method !== 'Nesterov' && method !== 'Adam')
      throw new CHError(43, "Invalid parameter for weights updater. The only supported are 'SGD', 'Momentum' and 'Nesterov'.")
    return [lr, l2, batch, method]
  }
  return {
    a: 'xx*',
    ret: (args, p, env) => {
      const major = Number.parseInt(env?.version ?? '', 10) || 0
      if (p.length > 4)
        throw new CHError(
          major >= 24 ? 34 : 42,
          `Aggregate function ${name} requires at most four parameters: learning_rate, l2_regularization_coef, mini-batch size and weights_updater method`
        )
      if (args.length < 2) throw new CHError(major < 24 ? 42 : 35, `Aggregate function ${name} requires at least two arguments: target and model's parameters`)
      params(p)
      return T('Array(Float64)')
    },
    run: (rows, p, args) => {
      const [lr, l2, capacity, method] = params(p)
      const nf = args.length - 1
      const weights = new Array<number>(nf).fill(0)
      let bias = 0
      const beta1 = 0.9
      const beta2 = 0.999
      let beta1Pow = beta1
      let beta2Pow = beta2
      // Momentum/Nesterov/SGD keep their own accumulated gradient; Adam its two moments.
      const acc = new Array<number>(nf + 1).fill(0)
      const avg = new Array<number>(nf + 1).fill(0)
      const avg2 = new Array<number>(nf + 1).fill(0)
      let gradient = new Array<number>(nf + 1).fill(0)
      let batch = 0
      const update = (): void => {
        const bs = batch
        if (bs === 0) return
        if (method === 'Adam') {
          for (let i = 0; i <= nf; i++) {
            const normed = (gradient[i] as number) / bs
            avg[i] = beta1 * (avg[i] as number) + (1 - beta1) * normed
            avg2[i] = beta2 * (avg2[i] as number) + (1 - beta2) * normed * normed
          }
          for (let i = 0; i < nf; i++)
            weights[i] = (weights[i] as number) + (lr * (avg[i] as number)) / ((1 - beta1Pow) * (Math.sqrt((avg2[i] as number) / (1 - beta2Pow)) + 1e-6))
          bias += (lr * (avg[nf] as number)) / ((1 - beta1Pow) * (Math.sqrt((avg2[nf] as number) / (1 - beta2Pow)) + 1e-6))
          beta1Pow *= beta1
          beta2Pow *= beta2
        } else {
          const alpha = method === 'Momentum' ? 0.1 : 0.9
          if (method === 'SGD') {
            for (let i = 0; i <= nf; i++) acc[i] = (lr * (gradient[i] as number)) / bs
          } else {
            for (let i = 0; i <= nf; i++) acc[i] = (acc[i] as number) * alpha + (lr * (gradient[i] as number)) / bs
          }
          for (let i = 0; i < nf; i++) weights[i] = (weights[i] as number) + (acc[i] as number)
          bias += acc[nf] as number
        }
        gradient = new Array<number>(nf + 1).fill(0)
        batch = 0
      }
      for (const r of rows) {
        const target = toNumber(r[0])
        const values: number[] = []
        for (let i = 1; i <= nf; i++) values.push(toNumber(r[i]))
        // Nesterov looks ahead along the accumulated gradient when it computes each gradient.
        const shift = method === 'Nesterov' ? 0.9 : 0
        const wAt = (i: number) => (weights[i] as number) + (shift ? (acc[i] as number) * shift : 0)
        const bAt = bias + (shift ? (acc[nf] as number) * shift : 0)
        if (logistic) {
          let derivative = bAt
          for (let i = 0; i < nf; i++) derivative += wAt(i) * (values[i] as number)
          derivative *= target
          derivative = Math.exp(derivative)
          gradient[nf] = (gradient[nf] as number) + target / (derivative + 1)
          for (let i = 0; i < nf; i++) gradient[i] = (gradient[i] as number) + ((target * (values[i] as number)) / (derivative + 1) - 2 * l2 * wAt(i))
        } else {
          let derivative = target - bAt
          for (let i = 0; i < nf; i++) derivative -= wAt(i) * (values[i] as number)
          derivative *= 2
          gradient[nf] = (gradient[nf] as number) + derivative
          for (let i = 0; i < nf; i++) gradient[i] = (gradient[i] as number) + (derivative * (values[i] as number) - 2 * l2 * wAt(i))
        }
        batch++
        if (batch === capacity) update()
      }
      return [...weights, bias]
    },
  }
}
AGGREGATES.stochasticLinearRegression = stochasticRegression(false)
AGGREGATES.stochasticLogisticRegression = stochasticRegression(true)

AGGREGATES.studentTTestOneSample = {
  a: 'x*',
  ret: (args) => {
    if (args.length > 2) throw new CHError(42, 'Aggregate function studentTTestOneSample requires one or two arguments.')
    if (args.length < 2) throw new CHError(36, 'Aggregate function studentTTestOneSample requires two arguments: sample_data and population_mean')
    return T('Tuple(t_statistic Float64, p_value Float64)')
  },
  run: (rows) => {
    let n = 0
    let x1 = 0
    let x2 = 0
    let popMean = 0
    for (const r of rows) {
      if (n === 0) popMean = toNumber(r[1])
      const v = toNumber(r[0])
      n++
      x1 += v
      x2 += v * v
    }
    if (!(n > 1)) return [Number.NaN, Number.NaN]
    const mean = x1 / n
    const variance = (x2 + n * mean * mean - 2 * mean * x1) / (n - 1)
    const se = Math.sqrt(variance / n)
    if (se < 10 * Number.EPSILON * Math.abs(mean)) return [Number.NaN, Number.NaN]
    const t = (mean - popMean) / se
    if (!Number.isFinite(t)) return [Number.NaN, Number.NaN]
    return [t, studentTPValue(t, n - 1)]
  },
}

AGGREGATES.analysisOfVariance = {
  a: 'xx',
  ret: (args) => {
    // The group key must be a native unsigned integer (up to 64 bits).
    const g = bare(args[1] as CHType)
    if (!isInt(g) || !isUnsigned(g) || (INT_BITS[g.base] ?? 64) > 64)
      throw new CHError(36, 'Second argument of aggregate function analysisOfVariance should be a native unsigned integer')
    return T('Tuple(f_statistic Float64, p_value Float64)')
  },
  run: (rows) => {
    // The server keeps per-group count, sum and sum of squares and does the variance in one
    // pass, so huge values cancel to zero rather than to the true small F.
    const groups = new Map<number, [number, number, number]>()
    let sum = 0
    for (const r of rows) {
      const x = toNumber(r[0])
      const k = toNumber(r[1])
      if (!(k >= 0 && k < 1048576))
        throw new CHError(36, 'Too many groups for analysis of variance (should be no more than 1048576, got at least one group with a bigger index)')
      sum += x
      const g = groups.get(k) ?? [0, 0, 0]
      g[0]++
      g[1] += x
      g[2] += x * x
      groups.set(k, g)
    }
    if (groups.size < 2) throw new CHError(36, 'There should be more than one group to calculate f-statistics')
    let ssb = 0
    let ssw = 0
    for (const [c, s, q] of groups.values()) {
      ssb += (s * s) / c
      ssw += q - (s * s) / c
    }
    ssb -= (sum * sum) / rows.length
    const d1 = groups.size - 1
    const d2 = rows.length - groups.size
    const f = ssb / d1 / (ssw / d2)
    // The F CDF is I_{d1 f/(d1 f + d2)}(d1/2, d2/2).
    const p = 1 - incBeta(d1 / 2, d2 / 2, (d1 * f) / (d1 * f + d2))
    return [f, p]
  },
}

// intervalLengthSum(x, y): the length of the union of the [min(x, y), max(x, y)] intervals. Both
// arguments share one template type on the server.
AGGREGATES.intervalLengthSum = {
  a: 'xx',
  ret: (args) => {
    for (const [i, t] of args.entries()) {
      const b = bare(t)
      if (!isNumber(b) && !isTimeLike(b))
        throw new CHError(43, `Illegal type ${typeToString(t)} of argument #${i + 1} for aggregate function intervalLengthSum`)
      if (i && typeToString(b) !== typeToString(bare(args[0] as CHType)))
        throw new CHError(43, `Illegal type ${typeToString(t)} of argument #2 for aggregate function intervalLengthSum`)
    }
    return T('UInt64')
  },
  run: (rows) => {
    const ivs = rows
      .map((r) => [toNumber(r[0]), toNumber(r[1])] as [number, number])
      .map(([x, y]) => [Math.min(x, y), Math.max(x, y)] as [number, number])
      .sort((p, q) => p[0] - q[0])
    let total = 0
    let start = 0
    let end = 0
    let open = false
    for (const [s, e] of ivs) {
      if (!open) {
        ;[start, end, open] = [s, e, true]
      } else if (s <= end) end = Math.max(end, e)
      else {
        total += end - start
        ;[start, end] = [s, e]
      }
    }
    if (open) total += end - start
    return total
  },
}

// sumMapFiltered(keys)(arrays...): sumMap that keeps only the keys named in its parameter.
function mapFiltered(overflow: boolean): AggDef {
  const base = mapAgg('sum', overflow)
  const filterOf = (params: unknown[]) => {
    if (!params.length || !Array.isArray(params[0]))
      throw new CHError(43, 'Aggregate function sumMapFiltered requires a constant array of keys as its parameter')
    return params[0] as unknown[]
  }
  return {
    ...base,
    ret: (args, params, env) => {
      filterOf(params)
      return base.ret(args, [], env)
    },
    run: (rows, params, args, env) => {
      const keys = new Set(filterOf(params).map(valueKey))
      const filtered = rows.map((r) => {
        const [ks, ...vs] = (r.length === 1 ? r[0] : r) as unknown[][]
        const idx: number[] = []
        ;(ks ?? []).forEach((k, i) => {
          if (keys.has(valueKey(k))) idx.push(i)
        })
        return [idx.map((i) => (ks as unknown[])[i]), ...vs.map((v) => idx.map((i) => v[i]))]
      })
      return base.run(filtered, [], args, env)
    },
  }
}
AGGREGATES.sumMapWithOverflow = mapAgg('sum', true)
AGGREGATES.sumMapFiltered = mapFiltered(false)
AGGREGATES.sumMapFilteredWithOverflow = mapFiltered(true)

// Aggregates fakehouse does not compute: the server's argument checks, then error 48 (or the code after =).
for (const s of (
  'MVTEncode groupFormat hierarchicalKMeans groupArraySample histogram meanZTest sequenceCount sequenceMatch sequenceMatchEvents ' +
  'sparkbar windowFunnel largestTriangleThreeBuckets ' +
  'timeSeriesAvgToGrid timeSeriesChangesToGrid timeSeriesCountToGrid timeSeriesFirstToGrid timeSeriesIncreaseToGrid timeSeriesLinearRegressionToGrid ' +
  'timeSeriesMadToGrid timeSeriesMaxToGrid timeSeriesMinToGrid timeSeriesPresentToGrid timeSeriesQuantileToGrid timeSeriesResetsToGrid timeSeriesStddevToGrid ' +
  'timeSeriesStdvarToGrid timeSeriesSumToGrid timeSeriesTimestampOfFirstToGrid timeSeriesTimestampOfLastToGrid timeSeriesTimestampOfMaxToGrid ' +
  'timeSeriesTimestampOfMinToGrid timeSeriesDeltaToGrid timeSeriesDerivToGrid timeSeriesInstantDeltaToGrid timeSeriesInstantRateToGrid timeSeriesLastToGrid ' +
  'timeSeriesPredictLinearToGrid timeSeriesRateToGrid'
)
  .split(' ')
  .map((n) => `${n}/x*:1`)
  .concat(
    (
      'analysisOfVariance/xx contingency/xx cramersV/xx cramersVBiasCorrected/xx mannWhitneyUTest/xx studentTTest/xx theilsU/xx ' +
      'welchTTest/xx ' +
      'kolmogorovSmirnovTest/xx ' +
      'retention/uuu* intervalLengthSum/xs maxIntersections/xs maxIntersectionsPosition/xs ' +
      'distinctDynamicTypes/d distinctJSONPaths/d ' +
      'distinctJSONPathsAndTypes/d groupArrayIntersect/a sumMapFiltered/mm* sumMapFilteredWithOverflow/mm* sumMapWithOverflow/mm* sumMappedArrays/mm* ' +
      'minMappedArrays/mm* maxMappedArrays/mm* lagInFrame/x*# leadInFrame/x*# row_number/x*# lag/x*# lead/x*# cume_dist/x*# percentRank/x*# ntile/x# nth_value/xx# ' +
      'nonNegativeDerivative/xx# rank/# denseRank/# deltaSumTimestamp/nx gini/n ' +
      '' +
      '' +
      '' +
      'quantileDD/!q:1 ' +
      'quantileGK/!q:1 quantilesDD/!q:1 quantilesGK/!q:1 quantilePrometheusHistogram/xs quantilesPrometheusHistogram/xs mergedJSONPatch/xs groupNumericIndexedVector/xs ' +
      'sequenceNextNode/x*=63 timeSeriesBottomKMasks/x*=63 timeSeriesLimitKMasks/x*=63 timeSeriesTopKMasks/x*=63 timeSeriesGroupArray/x*=63 ' +
      'timeSeriesLastTwoSamples/x*=63 flameGraph/x*=446 aggThrow/x*=503'
    ).split(' ')
  )) {
  const [name, a, code] = s.split(/[/=]/) as [string, string?, string?]
  AGGREGATES[name] ??= {
    a,
    ret: () => {
      throw new CHError(Number(code ?? 48), `fakehouse does not implement aggregate function ${name}`)
    },
    run: () => null,
  }
}

/** One weighted point of the histogram: a mean and the mass it stands for. */
interface HistPoint {
  mean: number
  weight: number
}

const HIST_LIMIT = 250
const fuse = (a: HistPoint, b: HistPoint): HistPoint => ({
  mean: a.mean + (b.weight * (b.mean - a.mean)) / (b.weight + a.weight),
  weight: a.weight + b.weight,
})

/**
 * The server's adaptive histogram: Ben-Haim's distance-compression algorithm.
 * Points accumulate until twice the bin limit, then the closest neighbours fuse
 * down to the limit. The reported bins interpolate between the surviving means.
 */
class HistogramData {
  private size = 0
  private lower = Number.POSITIVE_INFINITY
  private upper = Number.NEGATIVE_INFINITY
  private sortedPrefix = 0
  private lastInserted = Number.NEGATIVE_INFINITY
  private points: HistPoint[] = []

  add(value: number, weight: number, maxBins: number): void {
    if (!Number.isFinite(value)) throw new CHError(117, "Invalid value (inf or nan) for aggregation by 'histogram' function")
    this.points[this.size++] = { mean: value, weight }
    // The common case is an already increasing input: only the tail needs sorting.
    if (this.sortedPrefix === this.size - 1 && this.lastInserted <= value) this.sortedPrefix++
    this.lastInserted = value
    this.lower = Math.min(this.lower, value)
    this.upper = Math.max(this.upper, value)
    if (this.size >= maxBins * 2) this.compress(maxBins)
  }

  private compress(maxBins: number): void {
    const cmp = (a: HistPoint, b: HistPoint) => a.mean - b.mean
    if (this.sortedPrefix === 0) {
      this.points.length = this.size
      this.points.sort(cmp)
    } else if (this.sortedPrefix < this.size) {
      const head = this.points.slice(0, this.sortedPrefix)
      const tail = this.points.slice(this.sortedPrefix, this.size).sort(cmp)
      const merged: HistPoint[] = []
      let i = 0
      let j = 0
      while (i < head.length && j < tail.length)
        merged.push(cmp(head[i] as HistPoint, tail[j] as HistPoint) <= 0 ? (head[i++] as HistPoint) : (tail[j++] as HistPoint))
      while (i < head.length) merged.push(head[i++] as HistPoint)
      while (j < tail.length) merged.push(tail[j++] as HistPoint)
      this.points = merged
    }
    this.sortedPrefix = this.size
    this.lastInserted = this.size ? (this.points[this.size - 1] as HistPoint).mean : Number.NEGATIVE_INFINITY
    if (this.size <= maxBins) return

    let newSize = this.size
    const previous: number[] = []
    const next: number[] = []
    const active: boolean[] = []
    for (let i = 0; i <= this.size; i++) {
      previous[i] = i - 1
      next[i] = i + 1
      active[i] = true
    }
    active[this.size] = false
    next[this.size] = 0
    previous[0] = this.size

    const remove = (i: number) => {
      previous[next[i] as number] = previous[i] as number
      next[previous[i] as number] = next[i] as number
      active[i] = false
    }
    const quality = (i: number) => (this.points[next[i] as number] as HistPoint).mean - (this.points[i] as HistPoint).mean

    // std::priority_queue<pair<Mean, UInt32>, ..., greater<>>: smallest distance, then smallest index.
    const heap: [number, number][] = []
    const less = (a: [number, number], b: [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
    const push = (item: [number, number]) => {
      heap.push(item)
      let i = heap.length - 1
      while (i > 0) {
        const p = (i - 1) >> 1
        if (!less(heap[i] as [number, number], heap[p] as [number, number])) break
        ;[heap[i], heap[p]] = [heap[p] as [number, number], heap[i] as [number, number]]
        i = p
      }
    }
    const pop = (): [number, number] => {
      const top = heap[0] as [number, number]
      const last = heap.pop()
      if (heap.length && last) {
        heap[0] = last
        let i = 0
        for (;;) {
          const l = 2 * i + 1
          const r = l + 1
          let small = i
          if (l < heap.length && less(heap[l] as [number, number], heap[small] as [number, number])) small = l
          if (r < heap.length && less(heap[r] as [number, number], heap[small] as [number, number])) small = r
          if (small === i) break
          ;[heap[i], heap[small]] = [heap[small] as [number, number], heap[i] as [number, number]]
          i = small
        }
      }
      return top
    }
    for (let i = 0; i + 1 < this.size; i++) push([quality(i), i])

    while (newSize > maxBins && heap.length) {
      const [distance, left] = pop()
      const right = next[left] as number
      if (!active[left] || !active[right] || quality(left) > distance) continue
      this.points[left] = fuse(this.points[left] as HistPoint, this.points[right] as HistPoint)
      remove(right)
      if (active[next[left] as number]) push([quality(left), left])
      if (active[previous[left] as number]) push([quality(previous[left] as number), previous[left] as number])
      newSize--
    }

    let left = 0
    for (let right = 0; right < this.size; right++) {
      if (active[right]) this.points[left++] = this.points[right] as HistPoint
    }
    this.size = newSize
    this.points.length = newSize
    this.sortedPrefix = newSize
    this.lastInserted = newSize ? (this.points[newSize - 1] as HistPoint).mean : Number.NEGATIVE_INFINITY
  }

  /** Fuse points whose text output would differ only in the last digit. */
  private unique(): void {
    if (!this.size) return
    let left = 0
    for (let right = 1; right < this.size; right++) {
      const minDiff = 10 * ((this.points[left] as HistPoint).mean + (this.points[right] as HistPoint).mean) * Number.EPSILON
      if ((this.points[left] as HistPoint).mean + Math.abs(minDiff) >= (this.points[right] as HistPoint).mean) {
        this.points[left] = fuse(this.points[left] as HistPoint, this.points[right] as HistPoint)
      } else {
        left++
        this.points[left] = this.points[right] as HistPoint
      }
    }
    this.size = left + 1
  }

  result(maxBins: number): [number, number, number][] {
    this.compress(maxBins)
    this.unique()
    const out: [number, number, number][] = []
    for (let i = 0; i < this.size; i++) {
      const point = this.points[i] as HistPoint
      const prev = this.points[i - 1]
      const next = this.points[i + 1]
      const lower = i === 0 ? this.lower : (point.mean + (prev as HistPoint).mean) / 2
      const upper = i + 1 === this.size ? this.upper : (point.mean + (next as HistPoint).mean) / 2
      const lowerWeight = i === 0 ? point.weight : ((prev as HistPoint).weight + point.weight * 3) / 4
      const upperWeight = i + 1 === this.size ? point.weight : ((next as HistPoint).weight + point.weight * 3) / 4
      out.push([lower, upper, (lowerWeight + upperWeight) / 2])
    }
    return out
  }
}

const histogramBins = (params: unknown[]): number => {
  if (params.length !== 1) throw new CHError(42, "Number of arguments for aggregate function histogram doesn't match: the bucket count is required")
  const n = toNumber(params[0])
  if (!Number.isInteger(n)) throw new CHError(36, 'Bin count should be an integer')
  if (n === 0) throw new CHError(36, 'Bin count should be positive')
  if (n > HIST_LIMIT) throw new CHError(69, `Unsupported bins count. Should not be greater than ${HIST_LIMIT}`)
  return n
}

AGGREGATES.histogram = {
  a: 'x',
  ret: (_args, params) => {
    histogramBins(params)
    return T('Array(Tuple(Float64, Float64, Float64))')
  },
  run: (rows, params) => {
    const maxBins = histogramBins(params)
    const data = new HistogramData()
    for (const row of rows) data.add(toNumber(row[0]), 1, maxBins)
    return data.result(maxBins)
  },
}

// ---------------------------------------------------------------------------
// The SpaceSaving sketch behind topK, topKWeighted, approx_top_k and approx_top_sum.

/** One SpaceSaving counter: the value, its estimated count and how much may be overcount. */
interface SSCounter {
  key: unknown
  keyId: string
  hash: number
  count: number
  error: number
  slot: number
}

/** Before 26: the count, and on a tie the smaller error first. */
const ssGreaterOld = (a: SSCounter, b: SSCounter): boolean => a.count > b.count || (a.count === b.count && a.error < b.error)
/** 26.x compares count - error first, then the raw count. */
const ssGreater26 = (a: SSCounter, b: SSCounter): boolean =>
  a.count - a.error > b.count - b.error || (a.count - a.error === b.count - b.error && a.count > b.count)

/** nextAlphaSize: six alpha cells per counter, rounded up to a power of two. */
function alphaSize(capacity: number): number {
  const x = capacity * 6
  return x <= 0 ? 1 : 2 ** (Math.floor(Math.log2(x)) + 1)
}

/** StringRefHash (CRC32Hash) over a key's serialized bytes, as ClickHouse hashes String keys. */
function crcHashString(bytes: Uint8Array): number {
  const size = bytes.length
  if (size === 0) return 0
  const K2 = 0x9ae16a3b2f90404fn
  const K3 = 0xc949d7c7509e6557n
  const load32 = (i: number) =>
    ((bytes[i] as number) | ((bytes[i + 1] as number) << 8) | ((bytes[i + 2] as number) << 16) | ((bytes[i + 3] as number) << 24)) >>> 0
  const load64 = (i: number) => leValue(bytes.subarray(i, i + 8))
  const shiftMix = (x: bigint) => x ^ (x >> 47n)
  if (size < 8) {
    if (size >= 4) return Number(hash128to64(BigInt(size) + (BigInt(load32(0)) << 3n), BigInt(load32(size - 4))) & 0xffffffffn)
    const a = bytes[0] as number
    const b = bytes[size >> 1] as number
    const c = bytes[size - 1] as number
    const y = BigInt(a + (b << 8))
    const z = BigInt(size + (c << 2))
    return Number((shiftMix(((y * K2) ^ (z * K3)) & M64) * K2) & 0xffffffffn)
  }
  let res = 0xffffffff
  let pos = 0
  do {
    res = crc32c(res, u64Bytes(load64(pos)))
    pos += 8
  } while (pos + 8 < size)
  res = crc32c(res, u64Bytes(load64(size - 8)))
  return res >>> 0
}

/** The hash SpaceSaving indexes its alpha filter with. Only the low bits matter. */
function ssHash(v: unknown, t: CHType): number {
  const b = bare(t)
  if (numericSetType(b)) {
    // HashCRC32: the value's bytes widened to 64 bits, hashed with the hardware CRC32C.
    const raw = leValue(scalarBytesOf(v, b)) & M64
    return Number(crc32c(0xffffffff, u64Bytes(raw)))
  }
  return crcHashString(setValueBytes(v, b))
}

/** The 25.8 SpaceSaving: a sorted counter list, percolated on every insert, with eviction. */
class SpaceSavingOld {
  private list: SSCounter[] = []
  private map = new Map<string, SSCounter>()
  private alpha = new Map<number, number>()
  private mask: number
  constructor(
    private capacity: number,
    private hashOf: (v: unknown) => number
  ) {
    this.mask = alphaSize(capacity) - 1
  }
  private percolate(c: SSCounter): void {
    while (c.slot > 0) {
      const prev = this.list[c.slot - 1] as SSCounter
      if (!ssGreaterOld(c, prev)) break
      const s = prev.slot
      prev.slot = c.slot
      c.slot = s
      this.list[prev.slot] = prev
      this.list[c.slot] = c
    }
  }
  private push(v: unknown, id: string, hash: number, count: number, error: number): void {
    const c: SSCounter = { key: v, keyId: id, hash, count, error, slot: this.list.length }
    this.list.push(c)
    this.map.set(id, c)
    this.percolate(c)
  }
  private destroyLast(): void {
    const l = this.list.pop() as SSCounter
    this.map.delete(l.keyId)
  }
  insert(v: unknown, increment = 1, error = 0): void {
    const id = valueKey(v)
    const hash = this.hashOf(v)
    const c = this.map.get(id)
    if (c) {
      c.count += increment
      c.error += error
      this.percolate(c)
      return
    }
    if (this.list.length < this.capacity) {
      this.push(v, id, hash, increment, error)
      return
    }
    const min = this.list[this.list.length - 1] as SSCounter
    if (increment > min.count) {
      this.destroyLast()
      this.push(v, id, hash, increment, error)
      return
    }
    const at = hash & this.mask
    const alpha = this.alpha.get(at) ?? 0
    if (alpha + increment < min.count) {
      this.alpha.set(at, alpha + increment)
      return
    }
    this.alpha.set(min.hash & this.mask, min.count)
    this.destroyLast()
    this.push(v, id, hash, alpha + increment, alpha + error)
  }
  topK(k: number): SSCounter[] {
    return this.list.slice(0, k)
  }
}

/**
 * The 26.x SpaceSaving: counters are appended without eviction and the list is
 * truncated (nth_element) whenever it reaches twice the requested capacity.
 */
class SpaceSavingNew {
  private list: SSCounter[] = []
  private map = new Map<string, SSCounter>()
  private alpha = new Map<number, number>()
  private mask = 0
  private requested = -1
  private target = 0
  constructor(private hashOf: (v: unknown) => number) {}
  resize(capacity: number): void {
    if (this.requested === capacity) return
    this.alpha = new Map()
    this.mask = alphaSize(capacity) - 1
    this.requested = capacity
    this.target = Math.max(64, capacity * 2)
  }
  private push(v: unknown, id: string, hash: number, count: number, error: number): void {
    const c: SSCounter = { key: v, keyId: id, hash, count, error, slot: this.list.length }
    if (!this.map.has(id)) this.map.set(id, c)
    this.list.push(c)
    this.truncate(false)
  }
  private truncate(force: boolean): void {
    if (this.list.length >= this.target) {
      floydRivestSelect(this.list, 0, this.list.length - 1, this.requested, ssGreater26)
      for (let i = this.requested; i < this.list.length; i++) {
        const c = this.list[i] as SSCounter
        const at = c.hash & this.mask
        this.alpha.set(at, Math.min((this.alpha.get(at) ?? 0) + c.count - c.error, 0xffffffff))
      }
      this.list.length = this.requested
      force = true
    }
    if (force) {
      this.map.clear()
      this.list.forEach((c, i) => {
        c.slot = i
        this.map.set(c.keyId, c)
      })
    }
  }
  insert(v: unknown, increment = 1, error = 0): void {
    const id = valueKey(v)
    const hash = this.hashOf(v)
    const c = this.map.get(id)
    if (c) {
      c.count += increment
      c.error += error
      return
    }
    if (this.list.length < this.requested) {
      this.push(v, id, hash, increment, error)
      return
    }
    const alpha = this.alpha.get(hash & this.mask) ?? 0
    this.push(v, id, hash, alpha + increment, alpha + error)
  }
  topK(k: number): SSCounter[] {
    const copy = this.list.slice()
    const n = Math.min(copy.length, k)
    floydRivestPartialSort(copy, n, ssGreater26)
    copy.length = n
    return copy
  }
}

/**
 * miniselect's Floyd-Rivest selection, the nth_element ClickHouse's base/sort.h uses.
 * k is the index that ends up in place; the elements before it are not ordered.
 */
function floydRivestSelect<T>(a: T[], left: number, right: number, k: number, comp: (x: T, y: T) => boolean): void {
  while (right > left) {
    const size = right - left
    if (size > 600) {
      const n = right - left + 1
      const i = k - left + 1
      const z = Math.log(n)
      const s = 0.5 * Math.exp((2 * z) / 3)
      let sd = 0.5 * Math.sqrt((z * s * (n - s)) / n)
      if (i < n / 2) sd *= -1
      floydRivestSelect(a, Math.max(left, Math.trunc(k - (i * s) / n + sd)), Math.min(right, Math.trunc(k + ((n - i) * s) / n + sd)), k, comp)
    }
    let i = left
    let j = right
    ;[a[left], a[k]] = [a[k] as T, a[left] as T]
    const toSwap = comp(a[left] as T, a[right] as T)
    if (toSwap) [a[left], a[right]] = [a[right] as T, a[left] as T]
    // t is a reference to a slot in C++, so it reads whatever the swaps put there.
    const tAt = toSwap ? left : right
    const swap = (x: number, y: number) => {
      ;[a[x], a[y]] = [a[y] as T, a[x] as T]
    }
    while (i < j) {
      swap(i, j)
      i++
      j--
      while (comp(a[i] as T, a[tAt] as T)) i++
      while (comp(a[tAt] as T, a[j] as T)) j--
    }
    if (toSwap) [a[left], a[j]] = [a[j] as T, a[left] as T]
    else {
      j++
      ;[a[right], a[j]] = [a[j] as T, a[right] as T]
    }
    if (j <= k) left = j + 1
    if (k <= j) right = j - 1
  }
}

/** libstdc++'s insertion sort, which std::sort uses for the short ranges here. */
function insertionSort<T>(a: T[], first: number, last: number, comp: (x: T, y: T) => boolean): void {
  for (let i = first + 1; i < last; i++) {
    const val = a[i] as T
    if (comp(val, a[first] as T)) {
      for (let j = i; j > first; j--) a[j] = a[j - 1] as T
      a[first] = val
    } else {
      let j = i
      while (j > first && comp(val, a[j - 1] as T)) {
        a[j] = a[j - 1] as T
        j--
      }
      a[j] = val
    }
  }
}

/** miniselect's Floyd-Rivest partial sort: select the first `mid`, then sort them. */
function floydRivestPartialSort<T>(a: T[], mid: number, comp: (x: T, y: T) => boolean): void {
  if (!a.length || mid === 0) return
  floydRivestSelect(a, 0, a.length - 1, mid - 1, comp)
  insertionSort(a, 0, mid, comp)
}

/** The top-K aggregates: SpaceSaving, with counts (and errors) for the approx_ forms. */
function topKAgg(weighted: boolean, approx: boolean): AggDef {
  const name = approx ? (weighted ? 'approx_top_sum' : 'approx_top_k') : weighted ? 'topKWeighted' : 'topK'
  return {
    a: weighted ? 'xi' : 'x',
    ret: (args, params, _env) => {
      if (weighted && !isInt(bare(args[1] as CHType))) throw new CHError(43, `The second argument for aggregate function '${name}' must have integer type`)
      if (params.some((p) => toNumber(p) < 1 || toNumber(p) > 0xffffff)) throw new CHError(69, `Too large parameter for aggregate function ${name}`)
      const item = stripNullable(args[0] as CHType)
      const counts = approx || params.some((p) => p === 'counts')
      if (!counts) return { base: 'Array', args: [item] }
      // 26.x prints the tuple element names; earlier versions have them too for topK 'counts'.
      return {
        base: 'Array',
        args: [
          {
            base: 'Tuple',
            args: [
              { field: 'item', type: item },
              { field: 'count', type: U64 },
              { field: 'error', type: U64 },
            ],
          },
        ],
      }
    },
    run: (rows, params, args, env) => {
      const major = Number.parseInt(env.version, 10)
      const threshold = params.length ? toNumber(params[0]) : 10
      // approx_top_k takes `reserved`; topK takes a load factor. Both default to three times K.
      const reserved = params.length > 1 ? toNumber(params[1]) : threshold * 3
      const hashOf = (v: unknown) => ssHash(v, args[0] as CHType)
      const set = major >= 26 ? new SpaceSavingNew(hashOf) : new SpaceSavingOld(reserved, hashOf)
      if (set instanceof SpaceSavingNew) set.resize(reserved)
      for (const r of rows) {
        if (weighted) set.insert(r[0], toNumber(r[1]))
        else set.insert(r[0])
      }
      const counters = set.topK(threshold)
      const counts = approx || params.some((p) => p === 'counts')
      return counters.map((c) => (counts ? [c.key, c.count, c.error] : c.key))
    },
    notNullable: true,
  }
}

/** topK and topKWeighted: the most frequent values (by count or summed weight), ties in first-seen order. */
function topK(weighted: boolean): AggDef {
  const withCounts = (params: unknown[]) => params.some((p) => p === 'counts')
  return {
    a: weighted ? 'xi' : 'x',
    ret: (args, params, env) => {
      // Before 24 topK takes at most two parameters, so a 'counts' parameter is a count error.
      if (env && Number.parseInt(env.version, 10) < 24 && params.length > 2) throw new CHError(42, "Aggregate function 'topK' requires two parameters or less.")
      if (params.some((p) => toNumber(p) < 1 || toNumber(p) > 0xffffff)) throw new CHError(69, 'Too large parameter for aggregate function topK')
      const item = stripNullable(args[0] as CHType)
      if (withCounts(params))
        return {
          base: 'Array',
          args: [
            {
              base: 'Tuple',
              args: [
                { field: 'item', type: item },
                { field: 'count', type: U64 },
                { field: 'error', type: U64 },
              ],
            },
          ],
        }
      return { base: 'Array', args: [item] }
    },
    run: (rows, params, args, env) => {
      const n = params.length ? toNumber(params[0]) : 10
      const counts = withCounts(params)
      // The second parameter is the load factor: the sketch holds that many times K counters.
      const load = params.length > 1 && typeof params[1] === 'number' ? toNumber(params[1]) : 3
      // 26.x emits the sketch's own order (a Floyd-Rivest partial sort), not a stable one.
      if (Number.parseInt(env.version, 10) >= 26) {
        const set = new SpaceSavingNew((v) => ssHash(v, args[0] as CHType))
        set.resize(n * load)
        for (const r of rows) set.insert(r[0], weighted ? toNumber(r[1]) : 1)
        return set.topK(n).map((c) => (counts ? [c.key, c.count, c.error] : c.key))
      }
      // With counts the answer is the sketch's, errors included.
      if (counts) {
        const set = new SpaceSavingOld(n * load, (v) => ssHash(v, args[0] as CHType))
        for (const r of rows) set.insert(r[0], weighted ? toNumber(r[1]) : 1)
        return set.topK(n).map((c) => [c.key, c.count, c.error])
      }
      const tally = new Map<string, [unknown, number]>()
      for (const r of rows) {
        const k = valueKey(r[0])
        const c = tally.get(k) ?? (tally.set(k, [r[0], 0]).get(k) as [unknown, number])
        c[1] += weighted ? toNumber(r[1]) : 1
      }
      return [...tally.values()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, toNumber(n))
        .map((x) => x[0])
    },
    notNullable: true,
  }
}

AGGREGATES.approx_top_k = topKAgg(false, true)
AGGREGATES.approx_top_sum = topKAgg(true, true)
// The server registers approx_top_count as an alias of approx_top_k.
AGGREGATES.approx_top_count = AGGREGATES.approx_top_k as AggDef

// ---------------------------------------------------------------------------
// estimateCompressionRatio: serialize the values and measure the compressed size.

const u64le = (x: number): number[] => {
  const out: number[] = []
  let v = BigInt(x)
  for (let i = 0; i < 8; i++) {
    out.push(Number(v & 0xffn))
    v >>= 8n
  }
  return out
}

/**
 * The bytes serializeBinaryBulkWithMultipleStreams writes for a block. Every
 * substream shares the same output buffer, so the order matters: Array offsets
 * first, then elements; Tuple element by element; Nullable's null map first.
 */
function bulkBytes(values: unknown[], t: CHType): number[] {
  if (t.base === 'Nullable') {
    const nulls = values.map((v) => (v === null ? 1 : 0))
    const nested = values.map((v) => (v === null ? defaultValue(inner(t)) : v))
    return [...nulls, ...bulkBytes(nested, inner(t))]
  }
  const b = bare(t)
  if (b.base === 'Array') {
    const nested: unknown[] = []
    const sizes: number[] = []
    for (const v of values) {
      const xs = v as unknown[]
      // The ArraySizes substream holds each row's length, not a running offset.
      sizes.push(xs.length)
      for (const x of xs) nested.push(x)
    }
    return [...sizes.flatMap(u64le), ...bulkBytes(nested, inner(b))]
  }
  if (b.base === 'Tuple') {
    const els = tupleElements(b)
    // An empty tuple writes the text '0' per row.
    if (!els.length) return values.map(() => 0x30)
    return els.flatMap((e, i) =>
      bulkBytes(
        values.map((v) => (v as unknown[])?.[i]),
        e.type
      )
    )
  }
  if (b.base === 'Map') {
    const keys: unknown[] = []
    const vals: unknown[] = []
    const sizes: number[] = []
    for (const v of values) {
      const m = v as Map<unknown, unknown>
      sizes.push(m.size)
      for (const [k, x] of m) {
        keys.push(k)
        vals.push(x)
      }
    }
    return [...sizes.flatMap(u64le), ...bulkBytes(keys, b.args[0] as CHType), ...bulkBytes(vals, b.args[1] as CHType)]
  }
  if (b.base === 'String') {
    const out: number[] = []
    for (const v of values) {
      const str = stringBytes(String(v))
      out.push(...varUInt(str.length), ...str)
    }
    return out
  }
  // Single-stream types (numbers, dates, fixed strings, enums...) write one value after another.
  return values.flatMap((v) => [...scalarBytesOf(v, b)])
}

/** LZ4_compress_default's output size, ported from the lz4.c ClickHouse vendors. */
function lz4CompressedSize(src: Uint8Array): number {
  const n = src.length
  const MINMATCH = 4
  const MFLIMIT = 12
  const LASTLITERALS = 5
  const ML_MASK = 15
  const RUN_MASK = 15
  const read32 = (i: number): number =>
    ((src[i] as number) | ((src[i + 1] as number) << 8) | ((src[i + 2] as number) << 16) | ((src[i + 3] as number) << 24)) >>> 0
  const read64 = (i: number): bigint => leValue(src.subarray(i, i + 8))
  // Small inputs use byU16 (13-bit hash of 4 bytes); larger ones byU32 (12-bit hash of 5 bytes).
  const u16 = n < 65547
  const hash = u16
    ? (i: number): number => Math.imul(read32(i), 2654435761) >>> 19
    : (i: number): number => Number(((((read64(i) << 24n) & M64) * 889523592379n) & M64) >> 52n)
  const matchLength = (a: number, b: number, limit: number): number => {
    let c = 0
    while (a + c < limit && src[a + c] === src[b + c]) c++
    return c
  }
  let out = 0
  let anchor = 0
  const table = u16 ? new Uint16Array(8192) : new Uint32Array(4096)
  const iend = n
  const mflimitPlusOne = iend - MFLIMIT + 1
  const matchlimit = iend - LASTLITERALS

  const body = (): void => {
    if (n < MFLIMIT + 1) return
    table[hash(0)] = 0
    let ip = 1
    let forwardH = hash(ip)
    for (;;) {
      // Find a match.
      let matchIndex = 0
      let forwardIp = ip
      let step = 1
      let searchMatchNb = 1 << 6
      for (;;) {
        const h = forwardH
        ip = forwardIp
        forwardIp += step
        step = searchMatchNb++ >> 6
        if (forwardIp > mflimitPlusOne) return
        matchIndex = table[h] as number
        forwardH = hash(forwardIp)
        table[h] = ip
        // A match further than the 16-bit offset limit is unusable.
        if (!u16 && matchIndex + 65535 < ip) continue
        if (read32(matchIndex) === read32(ip)) break
      }
      // Catch up.
      let match = matchIndex
      if (match > 0 && src[ip - 1] === src[match - 1]) {
        do {
          ip--
          match--
        } while (ip > anchor && match > 0 && src[ip - 1] === src[match - 1])
      }
      // Encode literals.
      const litLength = ip - anchor
      out++ // token
      out += litLength
      if (litLength >= RUN_MASK) out += 1 + Math.floor((litLength - RUN_MASK) / 255)
      // Sequences.
      for (;;) {
        out += 2 // offset
        let matchCode = matchLength(ip + MINMATCH, match + MINMATCH, matchlimit)
        ip += matchCode + MINMATCH
        if (matchCode >= ML_MASK) {
          matchCode -= ML_MASK
          out += Math.floor(matchCode / 255) + 1
        }
        anchor = ip
        if (ip >= mflimitPlusOne) return
        table[hash(ip - 2)] = ip - 2
        const h = hash(ip)
        const current = ip
        matchIndex = table[h] as number
        table[h] = current
        if ((u16 || matchIndex + 65535 >= current) && read32(matchIndex) === read32(ip)) {
          out++ // the token of the next sequence, with no literals
          match = matchIndex
          continue
        }
        forwardH = hash(++ip)
        break
      }
    }
  }
  body()
  // Last literals.
  const lastRun = iend - anchor
  out += lastRun + 1 + (lastRun >= RUN_MASK ? 1 + Math.floor((lastRun - RUN_MASK) / 255) : 0)
  return out
}

/** The 25 bytes CompressedWriteBuffer adds per block: a 16-byte checksum and the codec header. */
const COMPRESSED_BLOCK_OVERHEAD = 25

// ---------------------------------------------------------------------------
// ZSTD: the frame size ZSTD_compress2 emits at level 3, which is the default
// codec of 26.x. Each CompressedWriteBuffer block becomes one frame.

const ZSTD_PRIME4 = 2654435761
const ZSTD_PRIME8 = 0xcf1bbcdcb7a56463n
const zstdHighbit = (x: number): number => 31 - Math.clz32(x)
const zsHash4 = (u: number, h: number): number => Math.imul(u >>> 0, ZSTD_PRIME4) >>> (32 - h)
const zsHash8 = (u: bigint, h: number): number => Number(((u * ZSTD_PRIME8) & M64) >> BigInt(64 - h))

interface ZSeq {
  litLength: number
  offBase: number
  mlBase: number
}

/**
 * ZSTD_compressBlock_doubleFast_noDict_generic (minMatch 4), the level-3 match
 * finder, for one block. Returns the sequences and the literal bytes between them.
 */
function zstdDoubleFast(src: Uint8Array, hashLog: number, chainLog: number, minMatch: number): { seqs: ZSeq[]; lits: number[]; lastLL: number } {
  const n = src.length
  const rd32 = (i: number): number => (src[i] as number) | ((src[i + 1] as number) << 8) | ((src[i + 2] as number) << 16) | ((src[i + 3] as number) << 24)
  const rd64 = (i: number): bigint => {
    let x = 0n
    for (let k = 7; k >= 0; k--) x = (x << 8n) | BigInt(src[i + k] ?? 0)
    return x
  }
  const count = (a: number, b: number, limit: number): number => {
    let c = 0
    while (a + c < limit && src[a + c] === src[b + c]) c++
    return c
  }
  const hashLong = new Uint32Array(1 << hashLog)
  const hashSmall = new Uint32Array(1 << chainLog)
  // ZSTD_hashPtr for the short table: minMatch selects the hash width.
  const shortPrimes = [0n, 0n, 0n, 0n, 0n, 889523592379n, 227718039650203n, 58295818150454627n, ZSTD_PRIME8]
  const hashShort = (i: number): number => {
    if (minMatch === 4) return zsHash4(rd32(i), chainLog)
    const u = rd64(i)
    if (minMatch === 8) return zsHash8(u, chainLog)
    return Number((((u << BigInt(64 - 8 * minMatch)) * (shortPrimes[minMatch] as bigint)) & M64) >> BigInt(64 - chainLog))
  }
  const seqs: ZSeq[] = []
  const lits: number[] = []
  let anchor = 0
  // The first position is skipped: it can have no earlier match.
  let ip = 1
  let offset1 = 1
  let offset2 = 4
  const store = (litLen: number, offBase: number, matchLength: number): void => {
    for (let i = 0; i < litLen; i++) lits.push(src[anchor + i] as number)
    seqs.push({ litLength: litLen, offBase, mlBase: matchLength - 3 })
  }
  const ilimit = n - 8
  while (true) {
    let step = 1
    let nextStep = ip + (1 << 8)
    let ip1 = ip + step
    if (ip1 > ilimit) break
    let hl0 = zsHash8(rd64(ip), hashLog)
    let idxl0 = hashLong[hl0] as number
    let matchl0 = idxl0
    let curr = 0
    let matched = false
    do {
      const hs0 = hashShort(ip)
      const idxs0 = hashSmall[hs0] as number
      let matchs0 = idxs0
      curr = ip
      hashLong[hl0] = hashSmall[hs0] = curr
      // A repeat offset match costs no offset bits.
      if (offset1 > 0 && rd32(ip + 1 - offset1) === rd32(ip + 1)) {
        const mLength = count(ip + 5, ip + 5 - offset1, n) + 4
        ip++
        store(ip - anchor, 1, mLength)
        matched = true
        break
      }
      const hl1 = zsHash8(rd64(ip1), hashLog)
      if (idxl0 > 0 && rd64(matchl0) === rd64(ip)) {
        let mLength = count(ip + 8, matchl0 + 8, n) + 8
        const off = ip - matchl0
        while (ip > anchor && matchl0 > 0 && src[ip - 1] === src[matchl0 - 1]) {
          ip--
          matchl0--
          mLength++
        }
        offset2 = offset1
        offset1 = off
        if (step < 4) hashLong[hl1] = ip1
        store(ip - anchor, off + 3, mLength)
        matched = true
        break
      }
      const idxl1 = hashLong[hl1] as number
      let matchl1 = idxl1
      if (idxs0 > 0 && rd32(matchs0) === rd32(ip)) {
        if (idxl1 > 0 && rd64(matchl1) === rd64(ip1)) {
          ip = ip1
          let mLength = count(ip + 8, matchl1 + 8, n) + 8
          const off = ip - matchl1
          while (ip > anchor && matchl1 > 0 && src[ip - 1] === src[matchl1 - 1]) {
            ip--
            matchl1--
            mLength++
          }
          offset2 = offset1
          offset1 = off
          if (step < 4) hashLong[hl1] = ip1
          store(ip - anchor, off + 3, mLength)
        } else {
          let mLength = count(ip + 4, matchs0 + 4, n) + 4
          const off = ip - matchs0
          while (ip > anchor && matchs0 > 0 && src[ip - 1] === src[matchs0 - 1]) {
            ip--
            matchs0--
            mLength++
          }
          offset2 = offset1
          offset1 = off
          if (step < 4) hashLong[hl1] = ip1
          store(ip - anchor, off + 3, mLength)
        }
        matched = true
        break
      }
      if (ip1 >= nextStep) {
        step++
        nextStep += 1 << 8
      }
      ip = ip1
      ip1 += step
      hl0 = hl1
      idxl0 = idxl1
      matchl0 = matchl1
    } while (ip1 <= ilimit)
    if (!matched) break
    ip += (seqs[seqs.length - 1] as ZSeq).mlBase + 3
    anchor = ip
    if (ip > ilimit) continue
    // Complementary hash insertions, then immediate repeat matches.
    const indexToInsert = curr + 2
    hashLong[zsHash8(rd64(indexToInsert), hashLog)] = indexToInsert
    hashLong[zsHash8(rd64(ip - 2), hashLog)] = ip - 2
    hashSmall[hashShort(indexToInsert)] = indexToInsert
    hashSmall[hashShort(ip - 1)] = ip - 1
    while (ip <= ilimit && offset2 > 0 && rd32(ip) === rd32(ip - offset2)) {
      const rLength = count(ip + 4, ip + 4 - offset2, n) + 4
      const tmp = offset2
      offset2 = offset1
      offset1 = tmp
      hashSmall[hashShort(ip)] = ip
      hashLong[zsHash8(rd64(ip), hashLog)] = ip
      store(0, 1, rLength)
      ip += rLength
      anchor = ip
    }
  }
  for (let i = anchor; i < n; i++) lits.push(src[i] as number)
  return { seqs, lits, lastLL: n - anchor }
}

const ZSTD_LL_CODE = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 17, 17, 18, 18, 19, 19, 20, 20, 20, 20, 21, 21, 21, 21, 22, 22, 22, 22, 22, 22, 22, 22, 23, 23,
  23, 23, 23, 23, 23, 23, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24,
]
const ZSTD_ML_CODE = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 32, 33, 33, 34, 34, 35, 35, 36, 36,
  36, 36, 37, 37, 37, 37, 38, 38, 38, 38, 38, 38, 38, 38, 39, 39, 39, 39, 39, 39, 39, 39, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 41,
  41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 41, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42,
  42, 42, 42, 42, 42, 42, 42, 42,
]
const zstdLLcode = (l: number): number => (l > 63 ? zstdHighbit(l) + 19 : (ZSTD_LL_CODE[l] as number))
const zstdMLcode = (m: number): number => (m > 127 ? zstdHighbit(m) + 36 : (ZSTD_ML_CODE[m] as number))
const ZSTD_LL_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
const ZSTD_ML_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14,
  15, 16,
]
const ZSTD_LL_DEFAULT = [4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1]
const ZSTD_ML_DEFAULT = [
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
  -1, -1,
]
const ZSTD_OF_DEFAULT = [1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1]

interface ZSymbolTransform {
  deltaFindState: number
  deltaNbBits: number
}
interface ZFseTable {
  tableLog: number
  stateTable: Uint16Array
  symbolTT: ZSymbolTransform[]
}

/** FSE_buildCTable_wksp for a normalized count table. */
function zstdBuildCTable(norm: number[], maxSymbolValue: number, tableLog: number): ZFseTable {
  const tableSize = 1 << tableLog
  const tableMask = tableSize - 1
  const maxSV1 = maxSymbolValue + 1
  const cumul = new Uint16Array(maxSV1 + 2)
  const tableSymbol = new Uint8Array(tableSize)
  let highThreshold = tableSize - 1
  const step = (tableSize >> 1) + (tableSize >> 3) + 3
  for (let u = 1; u <= maxSV1; u++) {
    if (norm[u - 1] === -1) {
      cumul[u] = cumul[u - 1]! + 1
      tableSymbol[highThreshold--] = u - 1
    } else cumul[u] = cumul[u - 1]! + (norm[u - 1] as number)
  }
  cumul[maxSV1] = tableSize + 1
  if (highThreshold === tableSize - 1) {
    const spread: number[] = []
    for (let s = 0; s < maxSV1; s++) for (let i = 0; i < (norm[s] as number); i++) spread.push(s)
    let position = 0
    for (let s = 0; s < tableSize; s += 2) {
      tableSymbol[(position + 0 * step) & tableMask] = spread[s] as number
      tableSymbol[(position + 1 * step) & tableMask] = spread[s + 1] as number
      position = (position + 2 * step) & tableMask
    }
  } else {
    let position = 0
    for (let symbol = 0; symbol < maxSV1; symbol++) {
      const freq = norm[symbol] as number
      for (let k = 0; k < freq; k++) {
        tableSymbol[position] = symbol
        position = (position + step) & tableMask
        while (position > highThreshold) position = (position + step) & tableMask
      }
    }
  }
  const stateTable = new Uint16Array(tableSize)
  const cum = Uint16Array.from(cumul)
  for (let u = 0; u < tableSize; u++) {
    const s = tableSymbol[u] as number
    stateTable[cum[s]!] = (tableSize + u) & 0xffff
    cum[s] = cum[s]! + 1
  }
  const symbolTT: ZSymbolTransform[] = []
  let total = 0
  for (let s = 0; s <= maxSymbolValue; s++) {
    const f = norm[s] as number
    if (f === 0) symbolTT[s] = { deltaNbBits: (((tableLog + 1) << 16) - (1 << tableLog)) >>> 0, deltaFindState: 0 }
    else if (f === -1 || f === 1) {
      symbolTT[s] = { deltaNbBits: ((tableLog << 16) - (1 << tableLog)) >>> 0, deltaFindState: total - 1 }
      total++
    } else {
      const maxBitsOut = tableLog - zstdHighbit(f - 1)
      const minStatePlus = (f << maxBitsOut) >>> 0
      symbolTT[s] = { deltaNbBits: ((maxBitsOut << 16) - minStatePlus) >>> 0, deltaFindState: total - f }
      total += f
    }
  }
  return { tableLog, stateTable, symbolTT }
}

/** FSE_buildCTable_rle: a table with one symbol and no bits. */
function zstdRleTable(symbol: number): ZFseTable {
  const symbolTT: ZSymbolTransform[] = []
  for (let i = 0; i <= symbol; i++) symbolTT[i] = { deltaNbBits: 0, deltaFindState: 0 }
  return { tableLog: 0, stateTable: Uint16Array.from([0, 0]), symbolTT }
}

interface ZFseState {
  value: number
  tableLog: number
  ct: ZFseTable
}

/** FSE_initCState2: prime the state with the last symbol of the stream. */
function zstdInitState(ct: ZFseTable, symbol: number): ZFseState {
  const tt = ct.symbolTT[symbol] as ZSymbolTransform
  const nbBitsOut = Math.floor((tt.deltaNbBits + (1 << 15)) / 65536)
  // The server computes this in signed 64-bit arithmetic; keep the shift signed.
  const v = (BigInt(nbBitsOut) << 16n) - BigInt(tt.deltaNbBits)
  const idx = (v >> BigInt(nbBitsOut)) + BigInt(tt.deltaFindState)
  return { value: ct.stateTable[Number(idx)] as number, tableLog: ct.tableLog, ct }
}

/** FSE_encodeSymbol: returns the bits this symbol writes and advances the state. */
function zstdEncodeSymbol(st: ZFseState, symbol: number): number {
  const tt = st.ct.symbolTT[symbol] as ZSymbolTransform
  const nbBitsOut = Math.floor((st.value + tt.deltaNbBits) / 65536)
  st.value = st.ct.stateTable[(st.value >>> nbBitsOut) + tt.deltaFindState] as number
  return nbBitsOut
}

/** ZSTD_selectEncodingType's heuristic for strategy < lazy, plus the table bytes it writes. */
const FSE_RTB = [0, 473195, 504333, 520860, 550000, 700000, 750000, 830000]

/** FSE_minTableLog. */
function fseMinTableLog(srcSize: number, maxSymbolValue: number): number {
  const minBitsSrc = zstdHighbit(srcSize) + 1
  const minBitsSymbols = zstdHighbit(maxSymbolValue) + 2
  return Math.min(minBitsSrc, minBitsSymbols)
}

/** FSE_optimalTableLog_internal. */
function fseOptimalTableLog(maxTableLog: number, srcSize: number, maxSymbolValue: number, minus = 1): number {
  const maxBitsSrc = zstdHighbit(srcSize - 1) - minus
  let tableLog = maxTableLog
  const minBits = fseMinTableLog(srcSize, maxSymbolValue)
  if (tableLog === 0) tableLog = 11
  if (maxBitsSrc < tableLog) tableLog = maxBitsSrc
  if (minBits > tableLog) tableLog = minBits
  if (tableLog < 5) tableLog = 5
  if (tableLog > 12) tableLog = 12
  return tableLog
}

/** FSE_normalizeM2, the fallback when the largest count would swallow the remainder. */
function fseNormalizeM2(norm: number[], tableLog: number, count: number[], total0: number, maxSymbolValue: number, lowProbCount: number): void {
  const NOT_YET = -2
  let total = total0
  let distributed = 0
  const lowThreshold = total >>> tableLog
  let lowOne = (total * 3) >>> (tableLog + 1)
  for (let s = 0; s <= maxSymbolValue; s++) {
    if (count[s] === 0) {
      norm[s] = 0
      continue
    }
    if ((count[s] as number) <= lowThreshold) {
      norm[s] = lowProbCount
      distributed++
      total -= count[s] as number
      continue
    }
    if ((count[s] as number) <= lowOne) {
      norm[s] = 1
      distributed++
      total -= count[s] as number
      continue
    }
    norm[s] = NOT_YET
  }
  let toDistribute = (1 << tableLog) - distributed
  if (toDistribute === 0) return
  if (total / toDistribute > lowOne) {
    lowOne = (total * 3) / (toDistribute * 2)
    for (let s = 0; s <= maxSymbolValue; s++)
      if (norm[s] === NOT_YET && (count[s] as number) <= lowOne) {
        norm[s] = 1
        distributed++
        total -= count[s] as number
      }
    toDistribute = (1 << tableLog) - distributed
  }
  if (distributed === maxSymbolValue + 1) {
    let maxV = 0
    let maxC = 0
    for (let s = 0; s <= maxSymbolValue; s++)
      if ((count[s] as number) > maxC) {
        maxV = s
        maxC = count[s] as number
      }
    norm[maxV] = (norm[maxV] as number) + toDistribute
    return
  }
  if (total === 0) {
    for (let s = 0; toDistribute > 0; s = (s + 1) % (maxSymbolValue + 1))
      if ((norm[s] as number) > 0) {
        toDistribute--
        norm[s] = (norm[s] as number) + 1
      }
    return
  }
  const vStepLog = 62 - tableLog
  const mid = (1n << BigInt(vStepLog - 1)) - 1n
  const rStep = ((1n << BigInt(vStepLog)) * BigInt(toDistribute) + mid) / BigInt(total)
  let tmpTotal = mid
  for (let s = 0; s <= maxSymbolValue; s++) {
    if (norm[s] === NOT_YET) {
      const end = tmpTotal + BigInt(count[s] as number) * rStep
      const sStart = Number(tmpTotal >> BigInt(vStepLog))
      const sEnd = Number(end >> BigInt(vStepLog))
      norm[s] = Math.max(1, sEnd - sStart)
      tmpTotal = end
    }
  }
}

/** FSE_normalizeCount. */
function fseNormalizeCount(tableLog: number, count: number[], total: number, maxSymbolValue: number, useLowProb: boolean): number[] {
  const lowProbCount = useLowProb ? -1 : 1
  const scale = BigInt(62 - tableLog)
  const step = 2n ** 62n / BigInt(total)
  const vStep = 2n ** BigInt(62 - tableLog - 20)
  let stillToDistribute = 2 ** tableLog
  let largest = 0
  let largestP = 0
  const lowThreshold = total >>> tableLog
  const norm = new Array<number>(maxSymbolValue + 1).fill(0)
  for (let s = 0; s <= maxSymbolValue; s++) {
    if (count[s] === total) return norm
    if (count[s] === 0) continue
    if ((count[s] as number) <= lowThreshold) {
      norm[s] = lowProbCount
      stillToDistribute--
    } else {
      const product = BigInt(count[s] as number) * step
      let proba = Number(product >> scale)
      if (proba < 8) {
        const restToBeat = vStep * BigInt(FSE_RTB[proba] as number)
        if (product - (BigInt(proba) << scale) > restToBeat) proba++
      }
      if (proba > largestP) {
        largestP = proba
        largest = s
      }
      norm[s] = proba
      stillToDistribute -= proba
    }
  }
  if (-stillToDistribute >= (norm[largest] as number) >> 1) fseNormalizeM2(norm, tableLog, count, total, maxSymbolValue, lowProbCount)
  else norm[largest] = (norm[largest] as number) + stillToDistribute
  return norm
}

/** FSE_writeNCount_generic: the table description bytes. */
function fseWriteNCount(normalizedCounter: number[], maxSymbolValue: number, tableLog: number): number {
  let out = 0
  let nbBits = tableLog + 1
  const tableSize = 1 << tableLog
  let remaining = tableSize + 1
  let threshold = tableSize
  let bitStream = 0
  let bitCount = 0
  let symbol = 0
  const alphabetSize = maxSymbolValue + 1
  let previousIs0 = false
  bitStream += (tableLog - 5) << bitCount
  bitCount += 4
  while (symbol < alphabetSize && remaining > 1) {
    if (previousIs0) {
      let start = symbol
      while (symbol < alphabetSize && !normalizedCounter[symbol]) symbol++
      if (symbol === alphabetSize) break
      while (symbol >= start + 24) {
        start += 24
        bitStream = (bitStream + (0xffff << bitCount)) >>> 0
        out += 2
        bitStream >>>= 16
      }
      while (symbol >= start + 3) {
        start += 3
        bitStream = (bitStream + (3 << bitCount)) >>> 0
        bitCount += 2
      }
      bitStream = (bitStream + ((symbol - start) << bitCount)) >>> 0
      bitCount += 2
      if (bitCount > 16) {
        out += 2
        bitStream >>>= 16
        bitCount -= 16
      }
    }
    let c = normalizedCounter[symbol++] as number
    const max = 2 * threshold - 1 - remaining
    remaining -= c < 0 ? -c : c
    c++
    if (c >= threshold) c += max
    bitStream = (bitStream + (c << bitCount)) >>> 0
    bitCount += nbBits
    if (c < max) bitCount--
    previousIs0 = c === 1
    while (remaining < threshold) {
      nbBits--
      threshold >>= 1
    }
    if (bitCount > 16) {
      out += 2
      bitStream >>>= 16
      bitCount -= 16
    }
  }
  return out + ((bitCount + 7) >> 3)
}

/** The bitstream size of FSE_compress_usingCTable (the bytes actually written). */
function fseCompressedSize(ct: ZFseTable, symbols: number[]): number {
  const n = symbols.length
  if (n <= 2) return 0
  const encode = (st: ZFseState, symbol: number): number => zstdEncodeSymbol(st, symbol)
  let bits = 0
  let ip = n
  let c1: ZFseState
  let c2: ZFseState
  if (n & 1) {
    c1 = zstdInitState(ct, symbols[--ip] as number)
    c2 = zstdInitState(ct, symbols[--ip] as number)
    bits += encode(c1, symbols[--ip] as number)
  } else {
    c2 = zstdInitState(ct, symbols[--ip] as number)
    c1 = zstdInitState(ct, symbols[--ip] as number)
  }
  const rest = n - 2
  if (rest & 2) {
    bits += encode(c2, symbols[--ip] as number)
    bits += encode(c1, symbols[--ip] as number)
  }
  while (ip > 0) {
    bits += encode(c2, symbols[--ip] as number)
    bits += encode(c1, symbols[--ip] as number)
    bits += encode(c2, symbols[--ip] as number)
    bits += encode(c1, symbols[--ip] as number)
  }
  bits += c2.tableLog + c1.tableLog
  return Math.ceil((bits + 1) / 8)
}

// Huffman literals: HUF_buildCTable_wksp and the 1X/4X bitstream sizes.

interface ZHufNode {
  count: number
  parent: number
  byte: number
  nbBits: number
}
interface ZHufElt {
  nbBits: number
  value: number
}

const HUF_SYMBOL_MAX = 255
const HUF_TABLELOG_MAX = 12
const HUF_STARTNODE = HUF_SYMBOL_MAX + 1
const HUF_RANK_CUTOFF = 166

/** HUF_getIndex: the bucket a symbol's count sorts into. */
const hufIndex = (count: number): number => (count < HUF_RANK_CUTOFF ? count : zstdHighbit(count) + 158)

/** HUF_sort: symbols by descending count, in the server's bucket order. */
function zstdHufSort(count: number[], maxSymbolValue: number): ZHufNode[] {
  const alphabet = maxSymbolValue + 1
  const rank = Array.from({ length: 192 }, () => ({ base: 0, curr: 0 }))
  for (let n = 0; n < alphabet; n++) (rank[hufIndex(count[n] as number)] as { base: number }).base++
  for (let n = 191; n > 0; n--) {
    ;(rank[n - 1] as { base: number }).base += (rank[n] as { base: number }).base
    ;(rank[n - 1] as { curr: number }).curr = (rank[n - 1] as { base: number }).base
  }
  const nodes: ZHufNode[] = Array.from({ length: 2 * (HUF_SYMBOL_MAX + 1) }, () => ({ count: 0, parent: 0, byte: 0, nbBits: 0 }))
  for (let n = 0; n < alphabet; n++) {
    const c = count[n] as number
    const pos = rank[hufIndex(c) + 1]!.curr++
    nodes[pos + 1] = { count: c, parent: 0, byte: n, nbBits: 0 }
  }
  // Buckets below the cutoff hold one distinct count each; the rest are sorted.
  for (let n = HUF_RANK_CUTOFF; n < 191; n++) {
    const base = rank[n]!.base
    const size = rank[n]!.curr - base
    if (size > 1) {
      // The real nodes start at index 1 (index 0 is the tree's barrier entry).
      const seg = nodes.slice(base + 1, base + 1 + size)
      hufQuickSort(seg, 0, size - 1)
      for (let i = 0; i < size; i++) nodes[base + 1 + i] = seg[i] as ZHufNode
    }
  }
  return nodes
}

function hufInsertionSort(a: ZHufNode[], low: number, high: number): void {
  for (let i = low + 1; i <= high; i++) {
    const key = a[i] as ZHufNode
    let j = i - 1
    while (j >= low && (a[j] as ZHufNode).count < key.count) {
      a[j + 1] = a[j] as ZHufNode
      j--
    }
    a[j + 1] = key
  }
}

function hufQuickSort(a: ZHufNode[], low0: number, high0: number): void {
  if (high0 - low0 < 8) {
    hufInsertionSort(a, low0, high0)
    return
  }
  let low = low0
  let high = high0
  while (low < high) {
    const pivot = (a[high] as ZHufNode).count
    let i = low - 1
    for (let j = low; j < high; j++)
      if ((a[j] as ZHufNode).count > pivot) {
        i++
        ;[a[i], a[j]] = [a[j] as ZHufNode, a[i] as ZHufNode]
      }
    ;[a[i + 1], a[high]] = [a[high] as ZHufNode, a[i + 1] as ZHufNode]
    const idx = i + 1
    if (idx - low < high - idx) {
      hufQuickSort(a, low, idx - 1)
      low = idx + 1
    } else {
      hufQuickSort(a, idx + 1, high)
      high = idx - 1
    }
  }
}

/** HUF_buildTree: the unlimited-depth Huffman tree, returning the smallest non-null rank. */
function zstdHufBuildTree(h: ZHufNode[], maxSymbolValue: number): number {
  const at = (i: number): ZHufNode => h[i + 1] as ZHufNode
  let nonNullRank = maxSymbolValue
  while (at(nonNullRank).count === 0) nonNullRank--
  let lowS = nonNullRank
  let nodeNb = HUF_STARTNODE
  const nodeRoot = nodeNb + lowS - 1
  let lowN = nodeNb
  at(nodeNb).count = at(lowS).count + at(lowS - 1).count
  at(lowS).parent = at(lowS - 1).parent = nodeNb
  nodeNb++
  lowS -= 2
  for (let n = nodeNb; n <= nodeRoot; n++) at(n).count = 1 << 30
  h[0] = { count: 2 ** 31, parent: 0, byte: 0, nbBits: 0 }
  while (nodeNb <= nodeRoot) {
    const n1 = at(lowS).count < at(lowN).count ? lowS-- : lowN++
    const n2 = at(lowS).count < at(lowN).count ? lowS-- : lowN++
    at(nodeNb).count = at(n1).count + at(n2).count
    at(n1).parent = at(n2).parent = nodeNb
    nodeNb++
  }
  at(nodeRoot).nbBits = 0
  for (let n = nodeRoot - 1; n >= HUF_STARTNODE; n--) at(n).nbBits = at(at(n).parent).nbBits + 1
  for (let n = 0; n <= nonNullRank; n++) at(n).nbBits = at(at(n).parent).nbBits + 1
  return nonNullRank
}

/** HUF_setMaxHeight: cap the tree depth and repair the rank distribution. */
function zstdHufSetMaxHeight(h: ZHufNode[], lastNonNull: number, target: number): number {
  const at = (i: number): ZHufNode => h[i + 1] as ZHufNode
  const largest = at(lastNonNull).nbBits
  if (largest <= target) return largest
  let totalCost = 0
  const baseCost = 1 << (largest - target)
  let n = lastNonNull
  while (at(n).nbBits > target) {
    totalCost += baseCost - (1 << (largest - at(n).nbBits))
    at(n).nbBits = target
    n--
  }
  while (at(n).nbBits === target) n--
  totalCost >>= largest - target
  const noSymbol = 0xf0f0f0f0
  const rankLast = new Array<number>(HUF_TABLELOG_MAX + 2).fill(noSymbol)
  {
    let current = target
    for (let pos = n; pos >= 0; pos--) {
      if (at(pos).nbBits >= current) continue
      current = at(pos).nbBits
      rankLast[target - current] = pos
    }
  }
  while (totalCost > 0) {
    let nBits = zstdHighbit(totalCost) + 1
    for (; nBits > 1; nBits--) {
      const highPos = rankLast[nBits] as number
      const lowPos = rankLast[nBits - 1] as number
      if (highPos === noSymbol) continue
      if (lowPos === noSymbol) break
      if (at(highPos).count <= 2 * at(lowPos).count) break
    }
    while (nBits <= HUF_TABLELOG_MAX && rankLast[nBits] === noSymbol) nBits++
    totalCost -= 1 << (nBits - 1)
    at(rankLast[nBits] as number).nbBits++
    if (rankLast[nBits - 1] === noSymbol) rankLast[nBits - 1] = rankLast[nBits] as number
    if (rankLast[nBits] === 0) rankLast[nBits] = noSymbol
    else {
      rankLast[nBits] = (rankLast[nBits] as number) - 1
      if (at(rankLast[nBits] as number).nbBits !== target - nBits) rankLast[nBits] = noSymbol
    }
  }
  while (totalCost < 0) {
    if (rankLast[1] === noSymbol) {
      while (at(n).nbBits === target) n--
      at(n + 1).nbBits--
      rankLast[1] = n + 1
      totalCost++
      continue
    }
    at((rankLast[1] as number) + 1).nbBits--
    rankLast[1] = (rankLast[1] as number) + 1
    totalCost++
  }
  return target
}

/** HUF_buildCTableFromTree: canonical code lengths and values per symbol. */
function zstdHufCTableFromTree(h: ZHufNode[], nonNullRank: number, maxSymbolValue: number, maxNbBits: number): ZHufElt[] {
  const at = (i: number): ZHufNode => h[i + 1] as ZHufNode
  const ct: ZHufElt[] = Array.from({ length: maxSymbolValue + 1 }, () => ({ nbBits: 0, value: 0 }))
  const nbPerRank = new Array<number>(HUF_TABLELOG_MAX + 1).fill(0)
  const valPerRank = new Array<number>(HUF_TABLELOG_MAX + 1).fill(0)
  for (let n = 0; n <= nonNullRank; n++) nbPerRank[at(n).nbBits] = (nbPerRank[at(n).nbBits] as number) + 1
  let min = 0
  for (let n = maxNbBits; n > 0; n--) {
    valPerRank[n] = min
    min += nbPerRank[n] as number
    min >>= 1
  }
  for (let n = 0; n <= maxSymbolValue; n++) ct[at(n).byte] = { nbBits: at(n).nbBits, value: 0 }
  for (let n = 0; n <= maxSymbolValue; n++) {
    const el = ct[n] as ZHufElt
    el.value = valPerRank[el.nbBits] as number
    valPerRank[el.nbBits] = (valPerRank[el.nbBits] as number) + 1
  }
  return ct
}

/** HIST_count_simple: counts and the largest symbol and count. */
function hufHist(src: number[], from: number, size: number): { count: number[]; maxSymbol: number; largest: number } {
  const count = new Array<number>(256).fill(0)
  for (let i = from; i < from + size; i++) count[src[i] as number] = (count[src[i] as number] as number) + 1
  let maxSymbol = 0
  let largest = 0
  for (let s = 0; s < 256; s++) {
    if (count[s]) maxSymbol = s
    if ((count[s] as number) > largest) largest = count[s] as number
  }
  return { count, maxSymbol, largest }
}

/** HUF_compressWeights: the FSE-compressed weight table, or 0/1 when it is not worth it. */
function zstdHufCompressWeights(weights: number[], maxSymbolValue: number): number {
  const wtSize = maxSymbolValue
  if (wtSize <= 1) return 0
  const { count, maxSymbol, largest } = hufHist(weights, 0, wtSize)
  if (largest === wtSize) return 1
  if (largest === 1) return 0
  const tableLog = fseOptimalTableLog(6, wtSize, maxSymbol, 2)
  const norm = fseNormalizeCount(tableLog, count, wtSize, maxSymbol, false)
  const ct = zstdBuildCTable(norm, maxSymbol, tableLog)
  const cSize = fseCompressedSize(ct, weights)
  if (cSize === 0) return 0
  return fseWriteNCount(norm, maxSymbol, tableLog) + cSize
}

/** HUF_writeCTable_wksp: the weight-table header bytes. */
function zstdHufWriteCTable(ct: ZHufElt[], maxSymbolValue: number, huffLog: number): number {
  const weights: number[] = []
  for (let n = 0; n < maxSymbolValue; n++) weights[n] = (ct[n] as ZHufElt).nbBits === 0 ? 0 : huffLog + 1 - (ct[n] as ZHufElt).nbBits
  const hSize = zstdHufCompressWeights(weights, maxSymbolValue)
  if (hSize > 1 && hSize < maxSymbolValue / 2) return hSize + 1
  return ((maxSymbolValue + 1) >> 1) + 1
}

/** HUF_compress1X_usingCTable_internal: the stream's bytes. */
const hufStreamSize = (ct: ZHufElt[], lits: number[], from: number, size: number): number => {
  let bits = 0
  for (let i = from; i < from + size; i++) bits += (ct[lits[i] as number] as ZHufElt).nbBits
  return Math.ceil((bits + 1) / 8)
}

/** HUF_compress_internal for the first block: the compressed literals size, or 0. */
function zstdHufCompress(lits: number[], nbSeq: number, suspectUncompressible: boolean): number {
  const srcSize = lits.length
  if (!srcSize) return 0
  if (suspectUncompressible && srcSize >= 40960) {
    const a = hufHist(lits, 0, 4096)
    const b = hufHist(lits, srcSize - 4096, 4096)
    if (a.largest + b.largest <= ((2 * 4096) >> 7) + 4) return 0
  }
  const { count, maxSymbol, largest } = hufHist(lits, 0, srcSize)
  if (largest === srcSize) return 1
  if (largest <= (srcSize >> 7) + 4) return 0
  let huffLog = fseOptimalTableLog(11, srcSize, maxSymbol, 1)
  const nodes = zstdHufSort(count, maxSymbol)
  const nonNullRank = zstdHufBuildTree(nodes, maxSymbol)
  huffLog = zstdHufSetMaxHeight(nodes, nonNullRank, huffLog)
  const ct = zstdHufCTableFromTree(nodes, nonNullRank, maxSymbol, huffLog)
  const hSize = zstdHufWriteCTable(ct, maxSymbol, huffLog)
  if (hSize + 12 >= srcSize) return 0
  let cSize: number
  if (srcSize < 256) cSize = hufStreamSize(ct, lits, 0, srcSize)
  else {
    if (srcSize < 12) return 0
    const segment = (srcSize + 3) >> 2
    cSize = 6
    for (let i = 0; i < 3; i++) cSize += hufStreamSize(ct, lits, i * segment, segment)
    cSize += hufStreamSize(ct, lits, 3 * segment, srcSize - 3 * segment)
  }
  const total = hSize + cSize
  return total >= srcSize - 1 ? 0 : total
}

function zstdChooseTable(codes: number[], norm: number[], maxCode: number, normLog: number): { ct: ZFseTable; bytes: number; compressed: boolean } {
  const count = new Array<number>(maxCode + 1).fill(0)
  let max = 0
  for (const c of codes) {
    count[c] = (count[c] as number) + 1
    if (c > max) max = c
  }
  let mostFrequent = 0
  for (const c of count) if (c > mostFrequent) mostFrequent = c
  const defaultAllowed = maxCode === 28 ? max <= 28 : true
  if (mostFrequent === codes.length) {
    // Two or fewer symbols are cheaper with the default table, which writes no table bytes.
    if (defaultAllowed && codes.length <= 2) return { ct: zstdBuildCTable(norm, maxCode, normLog), bytes: 0, compressed: false }
    return { ct: zstdRleTable(codes[0] as number), bytes: 1, compressed: false }
  }
  const dynMin = (((1 << normLog) * (10 - 2)) >> 3) as number
  if (defaultAllowed && (codes.length < dynMin || mostFrequent < codes.length >> (normLog - 1)))
    return { ct: zstdBuildCTable(norm, maxCode, normLog), bytes: 0, compressed: false }
  const fseLog = maxCode === 28 ? 8 : 9
  const tableLog = fseOptimalTableLog(fseLog, codes.length, max, 2)
  let nbSeq1 = codes.length
  const last = codes[codes.length - 1] as number
  if ((count[last] as number) > 1) {
    count[last] = (count[last] as number) - 1
    nbSeq1--
  }
  const normalized = fseNormalizeCount(tableLog, count, nbSeq1, max, nbSeq1 >= 2048)
  return { ct: zstdBuildCTable(normalized, max, tableLog), bytes: fseWriteNCount(normalized, max, tableLog), compressed: true }
}

/**
 * The size of the ZSTD frame ZSTD_compress2 writes for one block at level 3:
 * frame header, one block header, and the block's literals and sequences.
 * Only the parts the estimator's small inputs reach are implemented.
 */
function zstdFrameSize(src: Uint8Array): number {
  const n = src.length
  // ZSTD_getCParams(3, n, 0) after ZSTD_adjustCParams_internal.
  const row = n <= 16384 ? [14, 14, 15, 4] : n <= 131072 ? [17, 15, 16, 5] : n <= 262144 ? [18, 16, 16, 4] : [21, 16, 17, 5]
  let windowLog = row[0] as number
  let chainLog = row[1] as number
  let hashLog = row[2] as number
  const minMatch = row[3] as number
  const srcLog = n < 64 ? 6 : zstdHighbit(n - 1) + 1
  if (windowLog > srcLog) windowLog = srcLog
  if (hashLog > windowLog + 1) hashLog = windowLog + 1
  if (chainLog > windowLog) chainLog = windowLog
  if (windowLog < 10) windowLog = 10
  if (n > 131072) throw new CHError(48, 'fakehouse does not implement multi-block ZSTD frames')
  // Frame header: a single segment when the window holds the source, content size included.
  const windowSize = 2 ** windowLog
  const singleSegment = windowSize >= n
  const fcsCode = n >= 256 ? (n >= 65536 + 256 ? 2 : 1) : 0
  const frame = 4 + 1 + (singleSegment ? 0 : 1) + (fcsCode === 0 ? (singleSegment ? 1 : 0) : fcsCode === 1 ? 2 : 4)
  const { seqs, lits } = zstdDoubleFast(src, hashLog, chainLog, minMatch)
  const litSize = lits.length
  const nbSeq = seqs.length
  // ZSTD_compressLiterals: raw below 64 literals at this strategy, then Huffman if it pays.
  const litHeader = 1 + (litSize > 31 ? 1 : 0) + (litSize > 4095 ? 1 : 0)
  let litSection = litHeader + litSize
  if (litSize >= 64) {
    const cLit = zstdHufCompress(lits, nbSeq, nbSeq === 0)
    const minGain = (litSize >> 6) + 2
    if (cLit === 1) litSection = litHeader + 1
    else if (cLit !== 0 && cLit < litSize - minGain) litSection = 3 + (litSize >= 1024 ? 1 : 0) + (litSize >= 16384 ? 1 : 0) + cLit
  }
  // Even with no sequences the server writes the nbSeq byte before returning.
  let seqSection = 1
  if (nbSeq > 0) {
    const ll = seqs.map((s) => zstdLLcode(s.litLength))
    const ml = seqs.map((s) => zstdMLcode(s.mlBase))
    const of = seqs.map((s) => zstdHighbit(s.offBase))
    const LL = zstdChooseTable(ll, ZSTD_LL_DEFAULT, 35, 6)
    const OF = zstdChooseTable(of, ZSTD_OF_DEFAULT, 28, 5)
    const ML = zstdChooseTable(ml, ZSTD_ML_DEFAULT, 52, 6)
    // The server remembers the header size of the last compressed table.
    let lastCountSize = 0
    for (const table of [LL, OF, ML]) if (table.compressed) lastCountSize = table.bytes
    let bits = 0
    const sML = zstdInitState(ML.ct, ml[nbSeq - 1] as number)
    const sOF = zstdInitState(OF.ct, of[nbSeq - 1] as number)
    const sLL = zstdInitState(LL.ct, ll[nbSeq - 1] as number)
    bits += ZSTD_LL_BITS[ll[nbSeq - 1] as number] as number
    bits += ZSTD_ML_BITS[ml[nbSeq - 1] as number] as number
    bits += of[nbSeq - 1] as number
    for (let i = nbSeq - 2; i >= 0; i--) {
      bits += zstdEncodeSymbol(sOF, of[i] as number)
      bits += zstdEncodeSymbol(sML, ml[i] as number)
      bits += zstdEncodeSymbol(sLL, ll[i] as number)
      bits += ZSTD_LL_BITS[ll[i] as number] as number
      bits += ZSTD_ML_BITS[ml[i] as number] as number
      bits += of[i] as number
    }
    bits += sML.tableLog + sOF.tableLog + sLL.tableLog
    const bitstream = Math.ceil((bits + 1) / 8)
    // A 1.3.4 decoder bug: a 2-byte table plus a tiny bitstream is emitted raw instead.
    if (lastCountSize && lastCountSize + bitstream < 4) return frame + 3 + n
    seqSection = (nbSeq < 128 ? 1 : nbSeq < 0x7f00 ? 2 : 3) + 1 + LL.bytes + OF.bytes + ML.bytes + bitstream
  }
  const cSize = litSection + seqSection
  // A block that does not shrink enough is stored raw.
  if (cSize >= n - ((n >> 6) + 2)) return frame + 3 + n
  return frame + 3 + cSize
}

/** The compressed size of one block of serialized values under the aggregate's codec. */
function compressedSize(bytes: number[], codec: string): number {
  const data = Uint8Array.from(bytes)
  const payload = codec === 'NONE' ? data.length : codec === 'ZSTD' ? zstdFrameSize(data) : lz4CompressedSize(data)
  return COMPRESSED_BLOCK_OVERHEAD + payload
}

AGGREGATES.estimateCompressionRatio = {
  a: 'x',
  nullAware: true,
  rawArgs: true,
  ret: (_args, params, env) => {
    if (params.length > 2) throw new CHError(47, 'Aggregate function estimateCompressionRatio accepts at most two parameters')
    for (const p of params) {
      if (typeof p !== 'string' && !(typeof p === 'number' && Number.isInteger(p) && p > 0))
        throw new CHError(47, 'Invalid parameter type for estimateCompressionRatio. Expected String (codec) and/or UInt64 (block_size_bytes)')
    }
    // 26.x defaults to the ZSTD(3) server codec; an explicit codec is LZ4, NONE or ZSTD(1),
    // and only the default ZSTD level is modelled.
    const given = params.find((p) => typeof p === 'string') as string | undefined
    const codec = given ?? (Number.parseInt(env?.version ?? '', 10) >= 26 ? 'ZSTD' : 'LZ4')
    if (codec !== 'LZ4' && codec !== 'NONE' && !(codec === 'ZSTD' && given === undefined))
      throw new CHError(48, 'fakehouse does not implement this codec of aggregate function estimateCompressionRatio')
    return F64
  },
  run: (rows, params, args, env) => {
    const given = params.find((p) => typeof p === 'string') as string | undefined
    const codec = given ?? (Number.parseInt(env.version, 10) >= 26 ? 'ZSTD' : 'LZ4')
    const blockSize = params.find((p) => typeof p === 'number') ?? 1048576
    const stream = bulkBytes(
      rows.map((r) => r[0]),
      args[0] as CHType
    )
    // CompressedWriteBuffer compresses each full buffer; a large write splits at its capacity.
    let compressed = 0
    for (let at = 0; at < stream.length; at += blockSize) compressed += compressedSize(stream.slice(at, at + blockSize), codec)
    return compressed > 0 ? stream.length / compressed : 0
  },
}

/** groupArrayMovingSum and groupArrayMovingAvg over a window of the last N values (all of them by default). */
function moving(avg: boolean): AggDef {
  const name = avg ? 'groupArrayMovingAvg' : 'groupArrayMovingSum'
  return {
    ret: (args, params, env, paramTypes) => {
      // 23.3 accepted a signed zero (and kept nothing); 24.8 and later reject any zero.
      if (Number.parseInt(env?.version ?? '', 10) < 24) {
        if (!zeroParam(name, params, paramTypes, env) && params.length) positive(name, params[0])
      } else if (params.length) positive(name, params[0])
      const t = sumType(args[0] as CHType)
      return { base: 'Array', args: [avg && !isDecimal(t) ? F64 : t] }
    },
    run: (rows, params, args) => {
      const w = params.length ? toNumber(params[0]) : rows.length
      // A zero window keeps no element: a sum of nothing is 0, an average of nothing is NULL.
      if (w === 0) return rows.map(() => (avg ? null : 0))
      const v = rows.map((r) => toNumber(r[0]))
      // Decimal averages divide the scaled integer and truncate, as the server does.
      const k = isDecimal(args[0] as CHType) ? 10 ** decimalScale(args[0] as CHType) : 0
      let s = 0
      return v.map((x, i) => {
        s += x - (i >= w ? (v[i - w] as number) : 0)
        return !avg ? s : k ? Math.trunc(Math.round(s * k) / w) / k : s / w
      })
    },
  }
}

function positive(name: string, n: unknown): true {
  if (!(Number.isInteger(n) && (n as number) > 0)) throw new CHError(36, `Parameter for aggregate function ${name} should be a positive integer`)
  return true
}

/**
 * A max_elements parameter, including zero. Before 25.8 an unsigned zero errors but a signed
 * one is accepted and keeps nothing; 25.8 and later reject zero whatever its type.
 * Returns true when the parameter is a (signed, pre-25.8) zero.
 */
function zeroParam(name: string, params: unknown[], paramTypes?: CHType[], env?: Env): boolean {
  if (!params.length) return false
  if (toNumber(params[0]) !== 0) {
    positiveParam(name, params, env)
    return false
  }
  const t = paramTypes?.[0] === undefined ? undefined : bare(paramTypes[0] as CHType)
  const signedInt = t !== undefined && isInt(t) && !isUnsigned(t)
  if (Number.parseInt(env?.version ?? '', 10) >= 25 || !signedInt) positive(name, params[0])
  return true
}

/** A max_elements parameter: 25.8 and later reject a non-positive one whatever its type; older servers did not. */
function positiveParam(name: string, params: unknown[], env?: Env): void {
  if (params.length && !(Number.parseInt(env?.version ?? '', 10) < 25)) positive(name, params[0])
}

/** regr_*(y, x) from the sums n, Σx, Σy, Σxy, Σx², Σy². */
function regr(f: (m: N6) => number): AggDef {
  return { a: 'nn', ret: () => F64, run: (rows) => f(pairSums(rows, 1, 0)) }
}

/** argAndMax(x, y), argAndMin(x, y): the tuple (x, y) at the extreme y. */
function argAnd(dir: 1 | -1): AggDef {
  return {
    a: 'xx',
    ret: (args) => ({ base: 'Tuple', args: [args[0] as CHType, args[1] as CHType] }),
    run: (rows, _p, args) => {
      let best: unknown[] | undefined
      for (const r of rows) if (!best || compareValues(r[1], best[1]) * dir > 0) best = r
      return best ? [best[0], best[1]] : args.map(defaultOf)
    },
  }
}

/** groupBitmapAnd, -Or, -Xor: the cardinality of the combined bitmaps of groupBitmap (or groupBitmapAnd...) states. */
function bitmapOp(op: string): AggDef {
  const chain = (t: CHType): CHType => {
    const st = stateOf(t)
    if (!st || !/^groupBitmap(And|Or|Xor)?$/.test(st.r.base))
      throw new CHError(43, `Illegal type ${typeToString(t)} of argument for aggregate function groupBitmap${op}`)
    return st.r.base === 'groupBitmap' ? bare(st.args[0] as CHType) : chain(st.args[0] as CHType)
  }
  const combine = (o: string, [first, ...sets]: Set<string>[]) => {
    let a = first as Set<string>
    for (const s of sets) {
      const prev = a
      a = new Set(o === 'Or' ? [...prev, ...s] : o === 'And' ? [...prev].filter((k) => s.has(k)) : [...prev, ...s].filter((k) => !(prev.has(k) && s.has(k))))
    }
    return a
  }
  const bitmap = (v: unknown, t: CHType): Set<string> => {
    const st = stateOf(t) as NonNullable<ReturnType<typeof stateOf>>
    const rows = stateRows(v)
    if (st.r.base === 'groupBitmap') return new Set(rows.map((r) => valueKey(r[0])))
    return rows.length
      ? combine(
          st.r.base.slice(11),
          rows.map((r) => bitmap(r[0], st.args[0] as CHType))
        )
      : new Set()
  }
  return {
    a: 'g',
    ret: (args) => chain(args[0] as CHType),
    run: (rows, _p, args) =>
      rows.length
        ? combine(
            op,
            rows.map((r) => bitmap(r[0], args[0] as CHType))
          ).size
        : 0,
  }
}

/** groupBitOr, groupBitAnd, groupBitXor in BigInt, so 64-bit values keep every bit. */
function bits(op: (a: bigint, b: bigint) => bigint): AggDef {
  return {
    a: 'i',
    ret: (args) => bare(args[0] as CHType),
    run: (rows) => {
      if (!rows.length) return 0
      const acc = rows.map((r) => BigInt(r[0] as number)).reduce(op)
      return typeof rows[0]?.[0] === 'bigint' ? acc : Number(acc)
    },
  }
}

/** sumMap, minMap, maxMap over (keys, values...) arrays or one tuple of them: per key, sorted by key. */
function mapAgg(op: 'sum' | 'min' | 'max', overflow = false): AggDef {
  const parts = (args: CHType[]) => (args.length === 1 && isTuple(args[0] as CHType) ? tupleElements(bare(args[0] as CHType)).map((e) => e.type) : args)
  return {
    nullAware: true,
    a: 'xx*',
    ret: (args) => {
      const ts = parts(args)
      if (ts.length < 2 || !ts.every(isArray) || ts.some((t) => isNothing(inner(bare(t)))))
        throw new CHError(43, `Aggregate function ${op}Map requires an array of keys and arrays of values`)
      return {
        base: 'Tuple',
        args: ts.map((t, i) => {
          const el = stripNullable(inner(bare(t)))
          return { base: 'Array', args: [i && op === 'sum' && !overflow ? sumType(el) : el] }
        }),
      }
    },
    run: (rows, _p, args, env) => {
      const old = Number.parseInt(env.version, 10) < 24
      const zero = parts(args)
        .slice(1)
        .map((t) => defaultValue(stripNullable(inner(bare(t)))))
      const acc = new Map<string, [unknown, unknown[]]>()
      for (const r of rows) {
        const [ks, ...vs] = (r.length === 1 ? r[0] : r) as unknown[][]
        ;(ks ?? []).forEach((k, i) => {
          const key = valueKey(k)
          const e = acc.get(key) ?? (acc.set(key, [k, vs.map(() => undefined)]).get(key) as [unknown, unknown[]])
          vs.forEach((col, j) => {
            // 23.3 resets the value on NULL; later servers ignore it, keeping the default for a
            // key that only ever saw NULL.
            if (col[i] === null) {
              if (old && op !== 'sum') e[1][j] = zero[j]
              return
            }
            const x = col[i]
            const cur = e[1][j]
            if (cur === undefined) e[1][j] = x
            else if (op === 'sum')
              e[1][j] = overflow ? wrapInt(toNumber(cur) + toNumber(x), inner(bare(parts(args)[j + 1] as CHType))) : toNumber(cur) + toNumber(x)
            else if (compareValues(x, cur) * (op === 'min' ? -1 : 1) > 0) e[1][j] = x
          })
        })
      }
      // sumMap drops keys whose sums are all zero, unless the values are Nullable.
      const keep = parts(args).map((t) => op !== 'sum' || hasNullable(inner(bare(t))))
      const entries = [...acc.values()]
        .filter((e) => op !== 'sum' || e[1].some((x, j) => x !== undefined && (keep[j + 1] || toNumber(x) !== 0)))
        .sort((a, b) => compareValues(a[0], b[0]))
      return [entries.map((e) => e[0]), ...zero.map((z, j) => entries.map((e) => e[1][j] ?? z))]
    },
  }
}

// The plain statistics accumulate power sums and the *Stable ones Welford's running means, as on the
// server: the two round differently and results are compared to the last bit.
function moments(f: (m: N5) => number): AggDef {
  return {
    a: 'n',
    ret: () => F64,
    run: (rows) => {
      const m: N5 = [0, 0, 0, 0, 0]
      for (const r of rows) {
        const x = toNumber(r[0])
        m[0]++
        m[1] += x
        m[2] += x * x
        m[3] += x * x * x
        m[4] += x * x * x * x
      }
      return f(m)
    },
  }
}

type N5 = [number, number, number, number, number]
type N6 = [...N5, number]

function variance([n, s1, s2]: N5, samp: number): number {
  return Math.max(0, (s2 - (s1 * s1) / n) / (n - samp))
}

function central([n, s1, s2, s3, s4]: N5, k: number): number {
  const u = s1 / n
  return (k === 3 ? s3 - (3 * s2 - 2 * s1 * u) * u : s4 - (4 * s3 - (6 * s2 - 3 * s1 * u) * u) * u) / n
}

function welford(f: (s: [number, number, number, number]) => number, arity = 1): AggDef {
  return {
    a: arity === 2 ? 'xx' : 'x',
    ret: (args, _p, env) => {
      // 23.3 reports a non-numeric argument as an illegal type; later versions as unimplemented.
      if (args.some((t) => !isNumber(t) && !isNothing(t)))
        throw new CHError(env && Number.parseInt(env.version, 10) < 24 ? 43 : 48, `Statistics are not implemented for ${typeToString(args[0] as CHType)}`)
      return F64
    },
    run: (rows) => {
      let [n, mx, my, co, sx, sy] = [0, 0, 0, 0, 0, 0]
      for (const r of rows) {
        const x = toNumber(r[0])
        const y = toNumber(r[arity - 1])
        const dx = x - mx
        const dy = y - my
        n++
        mx += dx / n
        my += dy / n
        co += (x - mx) * dy
        sx += dx * (x - mx)
        sy += dy * (y - my)
      }
      return f([n, co, sx, sy])
    },
  }
}

/** Sums n, Σx, Σy, Σxy, Σx², Σy² of two columns. */
function pairSums(rows: unknown[][], i: number, j: number): N6 {
  const m: N6 = [0, 0, 0, 0, 0, 0]
  for (const r of rows) {
    const x = toNumber(r[i])
    const y = toNumber(r[j])
    m[0]++
    m[1] += x
    m[2] += y
    m[3] += x * y
    m[4] += x * x
    m[5] += y * y
  }
  return m
}
function cov(samp: number) {
  return ([n, x, y, xy]: N6) => (xy - (x * y) / n) / (n - samp)
}
function corr([n, x, y, xy, xx, yy]: N6): number {
  return (n * xy - x * y) / Math.sqrt((n * xx - x * x) * (n * yy - y * y))
}

/** covarPop, corr...; the *Matrix forms take any number of columns and answer every pair. */
function pairs(f: (m: N6) => number, matrix = false): AggDef {
  return {
    a: matrix ? 'nn*' : 'nn',
    ret: () => (matrix ? T('Array(Array(Float64))') : F64),
    run: (rows, _p, args) => (matrix ? args.map((_, i) => args.map((_, j) => f(pairSums(rows, i, j)))) : f(pairSums(rows, 0, 1))),
  }
}

const CI_AGG = new Set(['count', 'sum', 'avg', 'min', 'max', 'any', 'median'])
const ALIASES: Record<string, string> = { countDistinct: 'uniqExact', COUNTDISTINCT: 'uniqExact', first_value: 'any', last_value: 'anyLast', any_value: 'any' }

export interface ResolvedAgg {
  base: string
  def: AggDef
  combinators: string[]
}

function baseAgg(name: string): AggDef | undefined {
  if (Object.hasOwn(AGGREGATES, name)) return AGGREGATES[name]
  const lower = name.toLowerCase()
  if (CI_AGG.has(lower)) return AGGREGATES[lower]
  return undefined
}

/** Resolve `sumIf`, `uniqExactArray`, `minOrNull`, `countDistinctIf`... */
export function resolveAggregate(name: string): ResolvedAgg | null {
  const combos: string[] = []
  let rest = name
  for (let guard = 0; guard < 6; guard++) {
    const alias =
      (Object.hasOwn(ALIASES, rest) ? ALIASES[rest] : undefined) ??
      (Object.hasOwn(ALIASES, rest.toLowerCase()) ? ALIASES[rest.toLowerCase()] : undefined) ??
      (rest.toLowerCase() === 'countdistinct' ? 'uniqExact' : undefined)
    const def = baseAgg(alias ?? rest)
    if (def) {
      const ordered = combos.reverse()
      // A combinator applied twice in a row (-IfIf, -ArrayArray) is an illegal aggregation.
      for (let i = 1; i < ordered.length; i++)
        if (ordered[i] === ordered[i - 1]) throw new CHError(184, `Illegal aggregate function combinator ${ordered[i]} for function ${alias ?? rest}`)
      return { base: alias ?? rest, def, combinators: ordered }
    }
    const m = /(If|Distinct|OrNull|OrDefault|Array|ForEach|State|Merge|SimpleState|Resample|ArgMin|ArgMax)$/.exec(rest)
    if (!m || m.index === 0) return null
    combos.push(m[1] as string)
    rest = rest.slice(0, m.index)
  }
  return null
}

export const isAggregateName = (name: string) => resolveAggregate(name) !== null

/** An aggregate function state (-State): the argument rows it has seen, so -Merge and finalizeAggregation can finish it later. */
export class AggState {
  /** text is the state's serialized bytes (as binary string text), what toString and hex print. */
  constructor(
    readonly rows: unknown[][],
    readonly text = '',
    /** The reservoir behind a quantile state, carried so merges stay faithful. */
    readonly sampler?: ReservoirSampler,
    /** The counters of a topK state read from bytes: counts and errors are the state's, not recounted. */
    readonly counters?: StateCounter[]
  ) {}
  toString(): string {
    return this.text
  }
}

/** state + state: samplers merge as the server merges them, everything else concatenates rows. */
export function mergeStates(a: unknown, b: unknown): AggState {
  if (a instanceof AggState && b instanceof AggState && a.sampler && b.sampler) {
    const s = a.sampler.clone()
    s.merge(b.sampler)
    return new AggState(
      s.samples.map((v) => [v]),
      '',
      s
    )
  }
  return new AggState([...stateRows(a), ...stateRows(b)])
}

/**
 * state * k: the server uses exponentiation by squaring on the state. Before 25
 * the squaring step merged the sampler with itself, corrupting the sample.
 */
export function multiplyState(v: unknown, k: number, env: Env): AggState {
  const m0 = Math.trunc(k)
  if (!(v instanceof AggState) || !v.sampler) return new AggState(Array.from({ length: Math.max(0, m0) }, () => stateRows(v)).flat())
  const old = Number.parseInt(env.version, 10) < 25
  const to = new ReservoirSampler()
  const from = v.sampler.clone()
  let m = m0
  while (m > 0) {
    if (m % 2) {
      to.merge(from)
      m--
    } else {
      if (old) from.mergeAliased(from)
      else {
        const temp = from.clone()
        from.merge(temp)
      }
      m /= 2
    }
  }
  return new AggState(
    to.samples.map((v) => [v]),
    '',
    to
  )
}

/** Bytes as binary string text: bytes above 0x7f become lone low surrogates that stringBytes turns back. */
const byteText = (bytes: number[]): string => bytes.map((b) => (b < 0x80 ? String.fromCharCode(b) : String.fromCharCode(0xdc00 + b))).join('')
const varUInt = (n: number): number[] => {
  const out: number[] = []
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0))
    n = Math.floor(n / 128)
  } while (n)
  return out
}
const le = (n: number, width: number): number[] => Array.from({ length: width }, (_, i) => Math.floor(n / 2 ** (8 * i)) & 0xff)

/** Native bytes of one scalar value (integers and strings), for states that embed values. */
function serializeScalarText(v: unknown, t: CHType): string {
  const b = bare(t)
  if (isStringLike(b)) return String(v)
  const bits = INT_BITS[b.base] ?? 64
  const n = BigInt.asUintN(bits, BigInt(typeof v === 'boolean' ? +v : Math.trunc(toNumber(v))))
  return byteText(Array.from({ length: bits / 8 }, (_, i) => Number((n >> BigInt(8 * i)) & 255n)))
}
const isStringLike = (t: CHType) => t.base === 'String' || t.base === 'FixedString'

/**
 * Serialized bytes of an aggregate state, for toString/hex. Only the functions whose
 * format the oracle pins down are written; anything else has no text.
 */
function serializeStateText(r: ResolvedAgg, rows: unknown[][], params: unknown[], args: CHType[], env: Env, n = r.combinators.length): string {
  if (n === 0) return serializeBaseText(r.base, rows, params, args, env)
  const outer = r.combinators[n - 1]
  switch (outer) {
    case 'State':
      return serializeStateText(r, rows, params, args, env, n - 1)
    case 'ForEach': {
      const width = Math.max(0, ...rows.map((row) => ((row[0] as unknown[]) ?? []).length))
      const types = args.map((t) => inner(bare(t)))
      const out = le(width, 8)
      for (let i = 0; i < width; i++) {
        const sub = rows.map((row) => (row as unknown[][]).map((a) => a[i])).filter((x) => x[0] !== undefined)
        out.push(...Array.from(serializeStateText(r, sub, params, types, env, n - 1), (c) => c.charCodeAt(0) & 0xff))
      }
      return byteText(out)
    }
    default:
      return serializeStateText(r, rows, params, args, env, n - 1)
  }
}

function serializeBaseText(base: string, rows: unknown[][], params: unknown[], args: CHType[], env: Env): string {
  const major = Number.parseInt(env.version, 10)
  if (base === 'count') return byteText(varUInt(rows.length))
  if (base === 'avg') {
    // Avg keeps the sum then the count: the sum in the argument's accumulator type, the count as a varint.
    const t = bare(args[0] as CHType)
    if (!(isInt(t) || t.base === 'Bool')) return ''
    let sum = 0n
    for (const row of rows) if (row[0] !== null) sum += typeof row[0] === 'bigint' ? (row[0] as bigint) : BigInt(Math.trunc(toNumber(row[0])))
    const bits = (INT_BITS[t.base] ?? 64) > 64 ? (INT_BITS[t.base] as number) : 64
    const wrapped = isUnsigned(t) || t.base === 'Bool' ? BigInt.asUintN(bits, sum) : BigInt.asIntN(bits, sum)
    const out: number[] = []
    for (let n = wrapped, i = 0; i < bits / 8; i++, n >>= 8n) out.push(Number(n & 255n))
    out.push(...varUInt(rows.length))
    return byteText(out)
  }
  if (base === 'sumMap' || base === 'sumMapFiltered' || base === 'sumMapWithOverflow' || base === 'sumMapFilteredWithOverflow') {
    // The sums as a Map: varint size then each key and its summed value, keys in order.
    const filter = base.startsWith('sumMapFiltered') ? (params[0] as unknown[]) : null
    const keyType = inner(bare(args[0] as CHType))
    const valType = sumType(inner(bare(args[1] as CHType)))
    const sums = new Map<string, { k: unknown; v: number }>()
    for (const row of rows) {
      const keys = row[0] as unknown[]
      const vals = row[1] as unknown[]
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        if (filter && !filter.some((f) => valueKey(f) === valueKey(k))) continue
        const id = valueKey(k)
        const hit = sums.get(id)
        if (hit) hit.v += toNumber(vals[i])
        else sums.set(id, { k, v: toNumber(vals[i]) })
      }
    }
    const entries = [...sums.values()].sort((a, b) => compareValues(a.k, b.k))
    const out: number[] = [...varUInt(entries.length)]
    for (const e of entries) {
      out.push(...Array.from(serializeScalarText(e.k, keyType), (c) => c.charCodeAt(0) & 0xff))
      out.push(...Array.from(serializeScalarText(e.v, valType), (c) => c.charCodeAt(0) & 0xff))
    }
    return byteText(out)
  }
  if (base === 'uniq') {
    const arg = args[0]
    const nullable = arg !== undefined && hasNullable(arg)
    const hashes: number[] = []
    for (const row of rows) {
      if (row[0] === null) continue
      const h = uniqHash(row[0])
      // A value hashed another way (strings, floats) is not reproduced: leave the state without text.
      if (h === null) return ''
      hashes.push(h)
    }
    const distinct = [...new Set(hashes)]
    // uniq keeps a set of 32-bit hashes: [version 0 from 26.x][flag 0][varint size][hashes].
    const out: number[] = nullable ? [1] : []
    if (major >= 26) out.push(0)
    out.push(0, ...varUInt(distinct.length))
    for (const h of distinct) out.push(...le(h, 4))
    return byteText(out)
  }
  return ''
}

/**
 * Rows of every merged state. deltaSumTimestamp sorts them by timestamp here:
 * a plain aggregation stays in row order, and only a merge reorders.
 */
function mergedRows(base: string, rows: unknown[][]): unknown[][] {
  const flat = rows.flatMap((row) => stateRows(row[0]))
  if (base !== 'deltaSumTimestamp') return flat
  return flat
    .map((r, i) => [r, i] as const)
    .sort((p, q) => compareValues((p[0] as unknown[])[1], (q[0] as unknown[])[1]) || p[1] - q[1])
    .map(([r]) => r as unknown[])
}

/** The rows of a state; anything else (a state cast from bytes) is unreadable to fakehouse. */
export function stateRows(v: unknown): unknown[][] {
  if (!(v instanceof AggState)) throw new CHError(33, 'Cannot read all data of the aggregate function state')
  return v.rows
}

/**
 * bitmapBuild(array): the groupBitmap state, the values as a bitmap (a small
 * insertion-ordered set up to 32 values, then the roaring serialization).
 */
export function bitmapBuildState(values: unknown[], el: CHType): AggState {
  const seen = new Set<string>()
  const uniq: unknown[] = []
  for (const v of values) {
    const k = valueKey(v)
    if (seen.has(k)) continue
    seen.add(k)
    uniq.push(v)
  }
  return new AggState(
    uniq.map((v) => [v]),
    bitmapBuildText(uniq, el)
  )
}

/**
 * Reject state bytes a cast cannot hold, for the functions whose format is known: a
 * short fixed-width read is CANNOT_READ_ALL_DATA (33) and a huge container size is
 * TOO_LARGE_ARRAY_SIZE (128), as the server reports them.
 */
export function checkStateBytes(v: string, name: string): void {
  const bytes = stringBytes(v)
  if (/^topK/.test(name)) {
    // A version byte and a 64-bit capacity come first.
    if (bytes.length < 9) throw new CHError(33, 'Cannot read all data of the aggregate function state')
    return
  }
  if (/^minDistinct/.test(name)) {
    // -Distinct keeps a set: a varint size, then the values. A size past any real array is refused.
    let n = 0
    let shift = 1
    for (let i = 0; i < bytes.length && i < 10; i++) {
      const b = bytes[i] as number
      n += (b & 0x7f) * shift
      shift *= 128
      if (!(b & 0x80)) break
    }
    if (n > 2 ** 32) throw new CHError(128, 'Too large array size')
    return
  }
  if (/^minForEach/.test(name)) {
    // -ForEach keeps an Array of nested states: its UInt64 size comes first.
    let n = 0n
    for (let i = 0; i < Math.min(8, bytes.length); i++) n |= BigInt(bytes[i] as number) << BigInt(8 * i)
    if (n > 2n ** 32n) throw new CHError(128, 'Too large array size')
  }
}

/** A counter of a SpaceSaving state: the value, its count and how much may be overcount. */
export interface StateCounter {
  key: unknown
  count: number
  error: number
}

/** Read a varint from state bytes; running out is CANNOT_READ_ALL_DATA, as the server's ReadBuffer reports it. */
function stateVarint(bytes: Uint8Array, pos: { i: number }): number {
  let n = 0
  let shift = 1
  while (true) {
    if (pos.i >= bytes.length) throw new CHError(33, 'Cannot read all data')
    const b = bytes[pos.i++] as number
    n += (b & 0x7f) * shift
    shift *= 128
    if (!(b & 0x80)) return n
  }
}

/** Read a little-endian UInt64 from state bytes; a short read is CANNOT_READ_ALL_DATA. */
function stateUInt64(bytes: Uint8Array, pos: { i: number }): number {
  if (pos.i + 8 > bytes.length) throw new CHError(33, 'Cannot read all data')
  let n = 0n
  for (let k = 7; k >= 0; k--) n = (n << 8n) | BigInt(bytes[pos.i + k] as number)
  pos.i += 8
  return Number(n)
}

/**
 * One value of an aggregation-state key, as the arena serializes it: per level, the
 * element sizes (UInt64) come first, then the nested data. A String ends with a NUL.
 */
function decodeStateValue(bytes: Uint8Array, pos: { i: number }, t: CHType): unknown {
  const b = stripLC(stripNullable(t))
  if (b.base === 'String' || b.base === 'FixedString') {
    const size = stateUInt64(bytes, pos)
    if (pos.i + size > bytes.length) throw new CHError(33, 'Cannot read all data')
    const raw = bytes.subarray(pos.i, pos.i + size)
    pos.i += size
    const end = raw.length && raw[raw.length - 1] === 0 ? raw.length - 1 : raw.length
    return bytesString(raw.subarray(0, end))
  }
  if (b.base === 'Array') {
    const n = stateUInt64(bytes, pos)
    const el = inner(b)
    const out: unknown[] = []
    for (let i = 0; i < n; i++) out.push(decodeStateValue(bytes, pos, el))
    return out
  }
  if (b.base === 'Tuple') return tupleElements(b).map((e) => decodeStateValue(bytes, pos, e.type))
  if (b.base === 'Bool') {
    if (pos.i >= bytes.length) throw new CHError(33, 'Cannot read all data')
    return bytes[pos.i++] !== 0
  }
  if (isInt(b) || isDate(b) || isDateTime(b) || isDateTime64(b)) {
    const width = isInt(b) ? ((INT_BITS[b.base] as number) / 8) | 0 : b.base === 'Date' ? 2 : b.base === 'Date32' ? 4 : b.base === 'DateTime' ? 4 : 8
    if (pos.i + width > bytes.length) throw new CHError(33, 'Cannot read all data')
    let n = 0n
    for (let k = width - 1; k >= 0; k--) n = (n << 8n) | BigInt(bytes[pos.i + k] as number)
    pos.i += width
    const v = isInt(b) && !isUnsigned(b) ? BigInt.asIntN(width * 8, n) : n
    return width > 6 ? narrow(v) : Number(v)
  }
  if (isFloat(b)) {
    const width = b.base === 'Float32' ? 4 : 8
    if (pos.i + width > bytes.length) throw new CHError(33, 'Cannot read all data')
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos.i, width)
    pos.i += width
    return width === 4 ? view.getFloat32(0, true) : view.getFloat64(0, true)
  }
  // A type the key decoder does not know cannot be read from the state.
  throw new CHError(33, 'Cannot read all data')
}

/**
 * A topK/approx_top_k state cast from bytes (SpaceSaving::read): the counter list,
 * the alpha vector, and the checks each version adds around them.
 */
export function topKStateFromBytes(text: string, st: { name: string; params: unknown[]; args: CHType[] }, env: Env): AggState {
  const bytes = stringBytes(text)
  const pos = { i: 0 }
  const major = Number.parseInt(env.version, 10)
  const counters: StateCounter[] = []
  const n = stateVarint(bytes, pos)
  const keys: string[] = []
  for (let i = 0; i < n; i++) {
    const len = stateVarint(bytes, pos)
    if (pos.i + len > bytes.length) throw new CHError(33, 'Cannot read all data')
    keys.push(bytesString(bytes.subarray(pos.i, pos.i + len)))
    pos.i += len
    counters.push({ key: null, count: stateVarint(bytes, pos), error: stateVarint(bytes, pos) })
  }
  const alphaCount = stateVarint(bytes, pos)
  for (let i = 0; i < alphaCount; i++) stateVarint(bytes, pos)
  // 26.x checks the alpha vector against the sketch's capacity and that the whole state was consumed.
  const k = st.params.length ? toNumber(st.params[0]) : 10
  const reserved = st.params.length > 1 ? toNumber(st.params[1]) : k * 3
  // A smaller alpha vector than the capacity is corruption; a larger one is drained (states
  // written by older versions grew it), and an empty counter list skips the map entirely.
  if (major >= 26 && n > 0 && alphaCount < alphaSize(reserved))
    throw new CHError(190, `Found incorrect alpha vector size (Passed: ${alphaCount}. Expected: ${alphaSize(reserved)})`)
  if (major >= 26 && pos.i < bytes.length)
    throw new CHError(36, `AggregateFunction state for \`${st.name}\` has ${bytes.length - pos.i} trailing byte(s) after deserialization`)
  for (let i = 0; i < counters.length; i++) {
    const key = stringBytes(keys[i] as string)
    const kp = { i: 0 }
    const value = decodeStateValue(key, kp, st.args[0] as CHType)
    // 25.x refuses a key with bytes left over; earlier versions ignore them.
    if (major >= 25 && kp.i < key.length) throw new CHError(117, `Extra bytes (${key.length - kp.i}) found after deserializing aggregation state`)
    ;(counters[i] as StateCounter).key = value
  }
  return new AggState(
    counters.map((c) => [c.key]),
    text,
    undefined,
    counters
  )
}

/** The topK answer for counters read from a state: the sketch's own order, counts and errors. */
export function finalizeTopKState(counters: StateCounter[], st: { name: string; params: unknown[] }, env: Env): unknown {
  const k = st.params.length ? toNumber(st.params[0]) : 10
  const counts = /^approx_top/.test(st.name) || st.params.some((p) => p === 'counts')
  const list: SSCounter[] = counters.map((c, i) => ({ key: c.key, keyId: String(i), hash: 0, count: c.count, error: c.error, slot: i }))
  let top: SSCounter[]
  if (Number.parseInt(env.version, 10) >= 26) {
    const copy = list.slice()
    const m = Math.min(copy.length, k)
    floydRivestPartialSort(copy, m, ssGreater26)
    copy.length = m
    top = copy
  } else top = list.slice(0, k)
  return top.map((c) => (counts ? [c.key, c.count, c.error] : c.key))
}

const stateName = (r: ResolvedAgg, n: number, params: unknown[]) =>
  r.base + r.combinators.slice(0, n).join('') + (params.length ? `(${params.map((p) => (typeof p === 'string' ? `'${p}'` : String(p))).join(', ')})` : '')

/** The function, parameters and argument types an AggregateFunction(...) type describes. */
export function stateOf(t: CHType): { r: ResolvedAgg; name: string; params: unknown[]; args: CHType[] } | null {
  const b = bare(t)
  if (b.base !== 'AggregateFunction') return null
  const [head = '', ...rest] = b.args.map((a) => ('lit' in a ? a.lit : typeToString(a as CHType)))
  const m = /^(\w+)(?:\((.*)\))?$/s.exec(head)
  const r = m && resolveAggregate(m[1] as string)
  if (!r) return null
  const params = m[2] ? m[2].split(',').map((p) => (Number.isNaN(Number(p)) ? p.trim().replace(/^'|'$/g, '') : Number(p))) : []
  return { r, name: m[1] as string, params, args: rest.map((x) => parseType(x)) }
}

/** The state argument of -Merge: an AggregateFunction of the same function and parameters, else error 43. */
function mergeSource(r: ResolvedAgg, n: number, args: CHType[], params: unknown[]) {
  const st = args.length === 1 ? stateOf(args[0] as CHType) : null
  const want = r.base + r.combinators.slice(0, n - 1).join('')
  // The parameters are part of a topK state's type: topK(4, 2, 'counts') cannot merge into topK(4, 3).
  // Quantile levels, in contrast, may differ: the server's Merge only needs the same state shape.
  const sameParams =
    !/^(topK|approx_top)/i.test(want) || (st && st.params.length === params.length && st.params.every((p, i) => String(p) === String(params[i])))
  if (!st || st.name !== want || !sameParams)
    throw new CHError(
      43,
      `Illegal type ${args[0] ? typeToString(args[0]) : 'nothing'} of argument for aggregate function ${want}Merge, expected AggregateFunction(${want}, ...)`
    )
  return st
}

/** Return type of an aggregate call; combinators apply from the outermost (last) one in. */
/** A Nullable anywhere inside a Tuple makes the whole value nullable. */
const nullableDeep = (t: CHType): boolean => hasNullable(t) || (bare(t).base === 'Tuple' && tupleElements(bare(t)).some((e) => nullableDeep(e.type)))

export function aggregateType(r: ResolvedAgg, args: CHType[], params: unknown[], n = r.combinators.length, env?: Env, paramTypes?: CHType[]): CHType {
  const outer = r.combinators[n - 1]
  const next = (a: CHType[], p = params) => aggregateType(r, a, p, n - 1, env, paramTypes)
  switch (outer) {
    case undefined: {
      // An argument that is only NULL makes every aggregate but count and uniq NULL.
      if (!r.def.rejectsNothing && !/^(count|uniq)/.test(r.base) && args.some((t) => hasNullable(t) && isNothing(t))) return T('Nullable(Nothing)')
      checkArgs(r.base, r.def.a ?? 'x', args.map(stripLC), params, env?.version)
      const ret = r.def.ret(
        args.map((t) => (r.def.nullAware ? t : stripNullable(t))),
        params,
        env,
        paramTypes
      )
      // From 26.x a Nullable inside a Tuple makes the whole result Nullable; earlier only a top-level one does.
      const major = Number.parseInt(env?.version ?? '', 10)
      const nullableArg = major >= 26 ? args.some((t) => nullableDeep(t)) : args.some((t) => hasNullable(t))
      if (nullableArg && !r.def.notNullable && !r.def.nullAware) {
        const wrapped = makeNullable(ret)
        // 26.x wraps a Tuple whose elements are all Nullable (the tuple itself can be NULL); -If does not.
        const allNullableTuple = ret.base === 'Tuple' && tupleElements(ret).every((e) => hasNullable(e.type))
        return major >= 26 && allNullableTuple && !r.combinators.includes('If') && wrapped === ret ? { base: 'Nullable', args: [ret] } : wrapped
      }
      return ret
    }
    case 'If':
      if (!args.length) throw new CHError(42, `Aggregate function ${r.base}If requires at least one argument`)
      return next(args.slice(0, -1))
    case 'ArgMin':
    case 'ArgMax': {
      // The ArgMin/ArgMax combinators arrived in 24.1.
      if (Number.parseInt(env?.version ?? '', 10) < 24) throw new CHError(46, `Aggregate function ${r.base}${outer} does not exist`)
      // The last argument is the key: the aggregate runs on the rows holding its extreme value.
      if (args.length < 2) throw new CHError(42, `Aggregate function ${r.base}${outer} requires at least two arguments`)
      if (stateOf(args[args.length - 1] as CHType))
        throw new CHError(43, `Illegal type ${typeToString(args[args.length - 1] as CHType)} of argument for aggregate function ${r.base}${outer}`)
      return next(args.slice(0, -1))
    }
    case 'Array':
    case 'ForEach': {
      const bad = args.find((t) => !isArray(t))
      if (bad) throw new CHError(43, `Illegal type ${typeToString(bad)} of argument for aggregate function with ${outer} suffix. Must be array.`)
      const ret = next(args.map((t) => inner(bare(t))))
      return outer === 'ForEach' ? { base: 'Array', args: [ret] } : ret
    }
    case 'OrNull': {
      const ret = next(args)
      return isNothing(ret) ? ret : makeNullable(ret)
    }
    case 'State':
      if (r.combinators[n - 2] === 'Merge') return mergeSource(r, n - 1, args, params) && (args[0] as CHType)
      next(args)
      return { base: 'AggregateFunction', args: [{ lit: stateName(r, n - 1, params) }, ...args] }
    case 'SimpleState':
      return { base: 'SimpleAggregateFunction', args: [{ lit: stateName(r, n - 1, []) }, next(args)] }
    case 'Merge': {
      const st = mergeSource(r, n, args, params)
      return aggregateType(st.r, st.args, st.params, st.r.combinators.length, env)
    }
    case 'Resample':
      if (params.length < 3 || args.length < 2)
        throw new CHError(42, `Aggregate function ${r.base}Resample needs start, end and step parameters and a key argument`)
      return { base: 'Array', args: [next(args.slice(0, -1), params.slice(0, -3))] }
    default:
      return next(args)
  }
}

export function runAggregate(r: ResolvedAgg, rows: unknown[][], params: unknown[], args: CHType[], ret: CHType, env: Env, n = r.combinators.length): unknown {
  const outer = r.combinators[n - 1]
  const next = (data: unknown[][], types = args, rt = ret, p = params) => runAggregate(r, data, p, types, rt, env, n - 1)
  switch (outer) {
    case undefined: {
      if (typeToString(ret) === 'Nullable(Nothing)') return null
      const data = r.def.nullAware ? rows : rows.filter((row) => row.every((x) => x !== null))
      if (data.length === 0 && stripLC(ret).base === 'Nullable' && r.base !== 'count') return null
      return r.def.run(data, params, r.def.rawArgs ? args : args.map((t) => stripNullable(t)), env)
    }
    case 'If':
      return next(
        rows.filter((row) => truthy(row[row.length - 1] ?? 0)).map((row) => row.slice(0, -1)),
        args.slice(0, -1)
      )
    case 'ArgMin':
    case 'ArgMax': {
      const dir = outer === 'ArgMax' ? 1 : -1
      let best: unknown
      for (const row of rows) {
        const k = row[row.length - 1]
        if (best === undefined || compareValues(k, best) * dir > 0) best = k
      }
      const kept = best === undefined ? [] : rows.filter((row) => compareValues(row[row.length - 1], best) === 0)
      return next(
        kept.map((row) => row.slice(0, -1)),
        args.slice(0, -1)
      )
    }
    case 'Array':
      return next(
        rows.flatMap((row) => {
          const arrs = row as unknown[][]
          if (arrs.some((a) => a.length !== (arrs[0] as unknown[]).length))
            throw new CHError(190, 'All arrays in an aggregate function with Array suffix must be of the same size')
          return (arrs[0] as unknown[]).map((_, i) => arrs.map((a) => a[i]))
        }),
        args.map((t) => inner(bare(t)))
      )
    case 'ForEach': {
      const width = Math.max(0, ...rows.map((row) => ((row[0] as unknown[]) ?? []).length))
      const types = args.map((t) => inner(bare(t)))
      return Array.from({ length: width }, (_, i) =>
        next(
          rows.map((row) => (row as unknown[][]).map((a) => a[i])).filter((x) => x[0] !== undefined),
          types,
          inner(ret)
        )
      )
    }
    case 'OrNull':
      return rows.length ? next(rows) : null
    case 'OrDefault':
      return rows.length ? next(rows) : defaultOf(ret)
    case 'Resample': {
      // One result per key range [start + i * step, min(start + (i + 1) * step, end)): the last range stops at end.
      const [start, end, step] = params.slice(-3).map(toNumber) as [number, number, number]
      const key = rows.map((row) => toNumber(row[row.length - 1]))
      return Array.from({ length: Math.max(0, Math.ceil((end - start) / step)) }, (_, i) =>
        next(
          rows
            .filter((_, j) => (key[j] as number) >= start + i * step && (key[j] as number) < Math.min(start + (i + 1) * step, end))
            .map((row) => row.slice(0, -1)),
          args.slice(0, -1),
          inner(bare(ret)),
          params.slice(0, -3)
        )
      )
    }
    case 'Distinct': {
      const seen = new Set<string>()
      return next(rows.filter((row) => !seen.has(rowKey(row)) && Boolean(seen.add(rowKey(row)))))
    }
    case 'State': {
      const data = r.combinators[n - 2] === 'Merge' ? rows.flatMap((row) => stateRows(row[0])) : rows
      // A sampler state keeps its reservoir, not every row, so a later merge can stay faithful.
      if (r.combinators[n - 2] !== 'Merge' && r.def.state) return r.def.state(data, params, args, env)
      return new AggState(data, serializeStateText(r, data, params, args, env, n))
    }
    case 'Merge': {
      const st = mergeSource(r, n, args, params)
      // States carrying a sampler merge as samplers, not as one long stream of rows.
      const states = rows.map((row) => row[0]).filter((v): v is AggState => v instanceof AggState)
      if (states.length === rows.length && states.length > 0 && states.every((v) => v.sampler)) {
        const s = (states[0] as AggState).sampler as ReservoirSampler
        const merged = s.clone()
        for (const other of states.slice(1)) merged.merge((other as AggState).sampler as ReservoirSampler)
        return runAggregate(
          st.r,
          merged.samples.map((v) => [v]),
          st.params,
          st.args,
          ret,
          env
        )
      }
      return runAggregate(st.r, mergedRows(st.r.base, rows), st.params, st.args, ret, env)
    }
    default:
      return next(rows)
  }
}

export function assertAggregate(name: string): ResolvedAgg {
  const r = resolveAggregate(name)
  if (!r) throw new CHError(63, `Unknown aggregate function ${name}`)
  return r
}

export { isInt }
