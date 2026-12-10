// Hash functions: xxHash*, murmurHash*, intHash*, ... Every function hashes the little-endian bytes of each argument (strings: their UTF-8 bytes),
// then folds the per-argument hashes with hash128to64, like ClickHouse's FunctionAnyHash.
// Import values only from ../../types and ../values; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { bare, type CHType, decimalScale, dt64Precision, enumValues, INT_BITS, inner, T, tupleElements } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { enc, U32, U64 } from './util'

type Bytes = Uint8Array
/** Hash of one byte run; 32-bit hashes come back as bigint too, so one folding loop serves every width. */
type Impl = (b: Bytes) => bigint

const M = (1n << 64n) - 1n
const rotl = (x: bigint, r: bigint) => ((x << r) | (x >> (64n - r))) & M
const rotl32 = (x: number, r: number) => (x << r) | (x >>> (32 - r))
const mul = (a: bigint, b: bigint) => (a * b) & M
const view = (b: Bytes) => new DataView(b.buffer, b.byteOffset, b.length)

/** CityHash's Hash128to64: how ClickHouse folds the hashes of consecutive arguments. */
function fold64(a: bigint, b: bigint): bigint {
  const k = 0x9ddfea08eb382d69n
  let x = mul(a ^ b, k)
  x ^= x >> 47n
  let y = mul(b ^ x, k)
  y ^= y >> 47n
  return mul(y, k)
}

function fmix64(k: bigint): bigint {
  k ^= k >> 33n
  k = mul(k, 0xff51afd7ed558ccdn)
  k ^= k >> 33n
  k = mul(k, 0xc4ceb9fe1a85ec53n)
  return k ^ (k >> 33n)
}

const int64 = (x: bigint) => fmix64(x ^ 0x4cf2d2baae6da887n)

function int32(x: bigint): bigint {
  let k = x ^ 0x75d9543de018bf45n
  k = (~k + (k << 18n)) & M
  k ^= (k >> 31n) | ((k << 33n) & M)
  k = mul(k, 21n)
  k ^= (k >> 11n) | ((k << 53n) & M)
  k = (k + (k << 6n)) & M
  k ^= (k >> 22n) | ((k << 42n) & M)
  return k & 0xffffffffn
}

const XP = [11400714785074694791n, 14029467366897019727n, 1609587929392839161n, 9650029242287828579n, 2870177450012600261n] as const
const xxRound = (a: bigint, v: bigint) => mul(rotl((a + v * (XP[1] as bigint)) & M, 31n), XP[0])

const xxHash64: Impl = (b) => {
  const d = view(b)
  const n = b.length
  let i = 0
  let h: bigint
  if (n >= 32) {
    const v = [XP[0] + XP[1], XP[1], 0n, -XP[0]].map((x) => BigInt.asUintN(64, x))
    for (; i + 32 <= n; i += 32) for (let k = 0; k < 4; k++) v[k] = xxRound(v[k] as bigint, d.getBigUint64(i + 8 * k, true))
    h = (rotl(v[0] as bigint, 1n) + rotl(v[1] as bigint, 7n) + rotl(v[2] as bigint, 12n) + rotl(v[3] as bigint, 18n)) & M
    for (const x of v) h = (mul(h ^ xxRound(0n, x), XP[0]) + XP[3]) & M
  } else h = XP[4]
  h = (h + BigInt(n)) & M
  for (; i + 8 <= n; i += 8) h = (mul(rotl(h ^ xxRound(0n, d.getBigUint64(i, true)), 27n), XP[0]) + XP[3]) & M
  if (i + 4 <= n) {
    h = (mul(rotl(h ^ mul(BigInt(d.getUint32(i, true)), XP[0]), 23n), XP[1]) + XP[2]) & M
    i += 4
  }
  for (; i < n; i++) h = mul(rotl(h ^ mul(BigInt(b[i] as number), XP[4]), 11n), XP[0])
  h = mul(h ^ (h >> 33n), XP[1])
  h = mul(h ^ (h >> 29n), XP[2])
  return h ^ (h >> 32n)
}

const XQ = [2654435761, 2246822519, 3266489917, 668265263, 374761393] as const
const xxHash32: Impl = (b) => {
  const d = view(b)
  const n = b.length
  const r = (a: number, v: number) => Math.imul(rotl32((a + Math.imul(v, XQ[1])) | 0, 13), XQ[0])
  let i = 0
  let h: number
  if (n >= 16) {
    const v = [(XQ[0] + XQ[1]) | 0, XQ[1], 0, -XQ[0] | 0]
    for (; i + 16 <= n; i += 16) for (let k = 0; k < 4; k++) v[k] = r(v[k] as number, d.getUint32(i + 4 * k, true))
    h = (rotl32(v[0] as number, 1) + rotl32(v[1] as number, 7) + rotl32(v[2] as number, 12) + rotl32(v[3] as number, 18)) | 0
  } else h = XQ[4]
  h = (h + n) | 0
  for (; i + 4 <= n; i += 4) h = Math.imul(rotl32((h + Math.imul(d.getUint32(i, true), XQ[2])) | 0, 17), XQ[3])
  for (; i < n; i++) h = Math.imul(rotl32((h + Math.imul(b[i] as number, XQ[4])) | 0, 11), XQ[0])
  h = Math.imul(h ^ (h >>> 15), XQ[1])
  h = Math.imul(h ^ (h >>> 13), XQ[2])
  return BigInt((h ^ (h >>> 16)) >>> 0)
}

const murmur2 =
  (seed: number, mask = -1): Impl =>
  (b) => {
    const m = 0x5bd1e995
    const d = view(b)
    const n = b.length
    let h = seed ^ n
    let i = 0
    for (; i + 4 <= n; i += 4) {
      let k = Math.imul(d.getUint32(i, true), m)
      k = Math.imul(k ^ (k >>> 24), m)
      h = Math.imul(h, m) ^ k
    }
    for (let j = n & 3; j > 0; j--) h ^= (b[i + j - 1] as number) << (8 * (j - 1))
    if (n & 3) h = Math.imul(h, m)
    h ^= h >>> 13
    h = Math.imul(h, m)
    return BigInt((h ^ (h >>> 15)) & mask) & 0xffffffffn
  }

const murmur64 =
  (seed: bigint): Impl =>
  (b) => {
    const m = 0xc6a4a7935bd1e995n
    const d = view(b)
    const n = b.length
    let h = seed ^ mul(BigInt(n), m)
    let i = 0
    for (; i + 8 <= n; i += 8) {
      let k = mul(d.getBigUint64(i, true), m)
      k = mul(k ^ (k >> 47n), m)
      h = mul(h ^ k, m)
    }
    if (n & 7) {
      for (let j = (n & 7) - 1; j >= 0; j--) h ^= BigInt(b[i + j] as number) << BigInt(8 * j)
      h = mul(h, m)
    }
    h = mul(h ^ (h >> 47n), m)
    return h ^ (h >> 47n)
  }

const wyHash: Impl = (b) => {
  const [s0, s1, s2, s3] = [0xa0761d6478bd642fn, 0xe7037ed1a0b428dbn, 0x8ebc6af09c88c6e3n, 0x589965cc75374cc3n]
  const mix = (x: bigint, y: bigint) => ((m) => (m & M) ^ (m >> 64n))(x * y)
  const d = view(b)
  const n = b.length
  const r8 = (i: number) => d.getBigUint64(i, true)
  const r4 = (i: number) => BigInt(d.getUint32(i, true))
  let seed = s0
  let i = 0
  let x = 0n
  let y = 0n
  if (n >= 4 && n <= 16) {
    const q = (n >> 3) << 2
    x = (r4(0) << 32n) | r4(q)
    y = (r4(n - 4) << 32n) | r4(n - 4 - q)
  } else if (n > 16) {
    let see1 = seed
    let see2 = seed
    for (; n - i > 48; i += 48) {
      seed = mix(r8(i) ^ s1, r8(i + 8) ^ seed)
      see1 = mix(r8(i + 16) ^ s2, r8(i + 24) ^ see1)
      see2 = mix(r8(i + 32) ^ s3, r8(i + 40) ^ see2)
    }
    seed ^= see1 ^ see2
    for (; n - i > 16; i += 16) seed = mix(r8(i) ^ s1, r8(i + 8) ^ seed)
    x = r8(n - 16)
    y = r8(n - 8)
  } else if (n) x = BigInt(((b[0] as number) << 16) | ((b[n >> 1] as number) << 8) | (b[n - 1] as number))
  return mix(s1 ^ BigInt(n), mix(x ^ s1, y ^ seed))
}

const murmur3_32: Impl = (b) => {
  const d = view(b)
  const n = b.length
  const mix = (k: number) => Math.imul(rotl32(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593)
  let h = 0
  let i = 0
  for (; i + 4 <= n; i += 4) h = (Math.imul(rotl32(h ^ mix(d.getUint32(i, true)), 13), 5) + 0xe6546b64) | 0
  let k = 0
  for (let j = (n & 3) - 1; j >= 0; j--) k = (k << 8) | (b[i + j] as number)
  if (n & 3) h ^= mix(k)
  h ^= n
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return BigInt((h ^ (h >>> 16)) >>> 0)
}

/** MurmurHash3 x64_128: h1 in the low half, h2 in the high half, so the 16 result bytes are the value little-endian. */
const murmur3_128: Impl = (b) => {
  const d = view(b)
  const n = b.length
  const c1 = 0x87c37b91114253d5n
  const c2 = 0x4cf5ad432745937fn
  let h1 = 0n
  let h2 = 0n
  let i = 0
  const k1m = (k: bigint) => mul(rotl(mul(k, c1), 31n), c2)
  const k2m = (k: bigint) => mul(rotl(mul(k, c2), 33n), c1)
  for (; i + 16 <= n; i += 16) {
    h1 = (((rotl(h1 ^ k1m(d.getBigUint64(i, true)), 27n) + h2) & M) * 5n + 0x52dce729n) & M
    h2 = (((rotl(h2 ^ k2m(d.getBigUint64(i + 8, true)), 31n) + h1) & M) * 5n + 0x38495ab5n) & M
  }
  let a = 0n
  let c = 0n
  for (let j = (n & 15) - 1; j >= 0; j--) {
    const x = BigInt(b[i + j] as number)
    if (j >= 8) c = (c << 8n) | x
    else a = (a << 8n) | x
  }
  if (n & 15) h1 ^= k1m(a)
  if ((n & 15) > 8) h2 ^= k2m(c)
  h1 ^= BigInt(n)
  h2 ^= BigInt(n)
  h1 = (h1 + h2) & M
  h2 = (h2 + h1) & M
  h1 = fmix64(h1)
  h2 = fmix64(h2)
  h1 = (h1 + h2) & M
  return h1 | (((h2 + h1) & M) << 64n)
}

const WIDTH: Record<string, number> = { Bool: 1, Date: 2, Date32: 4, DateTime: 4, DateTime64: 8, Float32: 4, Float64: 8, Enum8: 1, Enum16: 2 }

function le(n: bigint, w: number): Bytes {
  const o = new Uint8Array(w)
  for (let i = 0; i < w; i++) o[i] = Number((n >> BigInt(8 * i)) & 255n)
  return o
}

/** The bytes ClickHouse hashes for one scalar: its in-memory (little-endian) representation. */
function scalarBytes(x: unknown, t: CHType): Bytes {
  const b = bare(t)
  const s = b.base
  if (s === 'String' || s === 'FixedString') {
    const o = enc.encode(String(x))
    const n = s === 'String' ? o.length : Number((b.args[0] as { lit: string }).lit)
    return n === o.length ? o : le(0n, n).map((_, i) => o[i] ?? 0)
  }
  if (s === 'UUID') {
    const u = Uint8Array.from(String(x).replace(/-/g, '').match(/../g) as string[], (h) => Number.parseInt(h, 16))
    return Uint8Array.from([...u.slice(0, 8).reverse(), ...u.slice(8).reverse()])
  }
  if (s === 'IPv4') return Uint8Array.from(String(x).split('.'), Number).reverse()
  if (s === 'Float32' || s === 'Float64') {
    const o = new Uint8Array(WIDTH[s] as number)
    if (s === 'Float32') view(o).setFloat32(0, Number(x), true)
    else view(o).setFloat64(0, Number(x), true)
    return o
  }
  if (s.startsWith('Decimal')) {
    const p = s === 'Decimal' ? Number((b.args[0] as { lit: string }).lit) : Number(s.slice(7))
    const w = p <= 9 ? 4 : p <= 18 ? 8 : p <= 38 ? 16 : 32
    return le(BigInt(Math.round(Number(x) * 10 ** decimalScale(b))), w)
  }
  if (s === 'DateTime64') return le(BigInt(Math.round(Number(x) * 10 ** dt64Precision(b))), 8)
  if (s.startsWith('Enum')) return le(BigInt(enumValues(b).get(String(x)) ?? 0), WIDTH[s] as number)
  return le(BigInt(typeof x === 'boolean' ? +x : (x as number | bigint)), WIDTH[s] ?? (INT_BITS[s] ?? 64) / 8)
}

interface Fam {
  h: Impl
  seed: (n: bigint) => bigint
  fold: (a: bigint, b: bigint) => bigint
}

/** Hash of one argument folded into the running one (undefined for the first). Arrays continue from their length. */
function step(acc: bigint | undefined, x: unknown, t: CHType, f: Fam): bigint {
  const b = bare(t)
  const join = (a: bigint | undefined, h: bigint) => (a === undefined ? h : f.fold(a, h))
  if (b.base === 'Tuple') return (x as unknown[]).reduce<bigint | undefined>((a, e, i) => step(a, e, tupleElements(b)[i]?.type as CHType, f), acc) as bigint
  if (b.base === 'Array' || b.base === 'Map') {
    const es = b.base === 'Map' ? [...(x as Map<unknown, unknown>)] : (x as unknown[])
    const et: CHType = b.base === 'Map' ? { base: 'Tuple', args: b.args } : inner(b)
    return es.reduce<bigint>((a, e) => f.fold(a, step(undefined, e, et, f)), join(acc, f.seed(BigInt(es.length))))
  }
  return join(acc, f.h(scalarBytes(x, b)))
}

const EMPTY = 0xe28dbde7fe22e41cn

function anyHash(f: Fam, ret: CHType, out: (r: bigint) => unknown, mask = M): ScalarDef {
  return {
    ret: () => ret,
    run: (v, a) => out(v.length ? (v.reduce<bigint | undefined>((acc, x, i) => step(acc, x, (a[i] as Arg).type, f), undefined) as bigint) : EMPTY & mask),
  }
}

/** Raw bytes as text: the JSON writer turns each run of invalid UTF-8 into one U+FFFD. */
const binary = (r: bigint) => new TextDecoder().decode(le(r, 16)).replace(/\uFFFD+/g, '\uFFFD')

/** How consecutive hashes fold: Hash128to64, the hash of both hashes' bytes, or intHash64(a) ^ b. */
type Fold = 'city' | 'pair' | 'xor'
const FAMILIES: [string, Impl, Fold | 32][] = [
  ['xxHash64', xxHash64, 'city'],
  ['xxHash32', xxHash32, 32],
  ['murmurHash2_32', murmur2(0), 32],
  ['murmurHash2_64', murmur64(0n), 'xor'],
  ['gccMurmurHash', murmur64(0xc70f6907n), 'xor'],
  ['kafkaMurmurHash', murmur2(0x9747b28c | 0, 0x7fffffff), 32],
  ['murmurHash3_32', murmur3_32, 32],
  ['murmurHash3_64', (b) => ((v) => (v & M) ^ (v >> 64n))(murmur3_128(b)), 'xor'],
  ['wyHash64', wyHash, 'pair'],
]

const I32 = T('Int32')
const asInt32 = (n: number | bigint) => Number(BigInt.asIntN(32, BigInt(n)))
const args1 = (fn: string, ok: boolean, n: number) => {
  if (!ok) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${n}`)
}

/** javaHash, hiveHash, javaHashUTF16LE: Java's 31-polynomial over the argument's bytes (as UTF-16 code units for the last one). */
function javaLike(fn: string): ScalarDef {
  const utf16 = fn.endsWith('LE')
  const hive = fn === 'hiveHash'
  return {
    ret: (a) => {
      args1(fn, a.length < 2, a.length)
      const b = bare((a[0] as Arg | undefined)?.type ?? T('Nothing'))
      if ((b.base === 'Array' && inner(b).base !== 'Nothing') || (!hive && !utf16 && b.base.startsWith('UInt')))
        throw new CHError(48, `Illegal type ${b.base} of argument of function ${fn}`)
      if (utf16 && /^(U?Int8|Bool|Enum8)$/.test(b.base)) throw new CHError(36, `Argument of function ${fn} must be in UTF-16 format`)
      return I32
    },
    run: (v, a) => {
      if (!v.length) return asInt32(EMPTY)
      if (Array.isArray(v[0])) return asInt32(int32(0n))
      const t = bare((a[0] as Arg).type)
      let x = v[0] as number | bigint
      if (!hive && !utf16 && t.base.startsWith('Int')) {
        // Java's Byte, Short, Integer hash to themselves, Long to its two halves xor-ed.
        x = BigInt(x)
        return t.base === 'Int64' ? asInt32(x ^ (x >> 32n)) : asInt32(x)
      }
      const b = scalarBytes(x, t)
      let h = 0
      for (let i = 0; i < b.length; i += utf16 ? 2 : 1)
        h = (Math.imul(h, 31) + (utf16 ? (b[i] as number) | ((b[i + 1] as number) << 8) : ((b[i] as number) << 24) >> 24)) | 0
      return hive ? h & 0x7fffffff : h
    },
  }
}

/** intHash32 / intHash64: Thomas Wang style integer mix; strings and floats are rejected. */
function intHash(fn: string, wide: boolean): ScalarDef {
  return {
    ret: (a) => {
      args1(fn, a.length === 1, a.length)
      const b = bare((a[0] as Arg).type)
      if (!/^(U?Int(8|16|32|64)|Date|Date32|DateTime|Bool|IPv4|Decimal.*|Enum.*)$/.test(b.base))
        throw new CHError(43, `Illegal type ${b.base} of argument of function ${fn}`)
      return wide ? U64 : U32
    },
    run: (v, a) => {
      const b = bare((a[0] as Arg).type)
      const x = b.base.startsWith('Int')
        ? BigInt.asUintN(64, BigInt(v[0] as number))
        : [...scalarBytes(v[0], b)].reduceRight((n, y) => (n << 8n) | BigInt(y), 0n)
      return wide ? int64(x) : Number(int32(x))
    },
  }
}

const pair = (h: Impl, n: number) => (a: bigint, b: bigint) => h(Uint8Array.from([...le(a, n), ...le(b, n)]))
/** 128-bit hashes give FixedString(16) and fold by hashing the two 16-byte halves again. */
const wide = (h: Impl) => anyHash({ h, seed: int32, fold: pair(h, 16) }, T('FixedString(16)'), binary)

export const HASH_FUNCTIONS: Record<string, ScalarDef> = {
  intHash32: intHash('intHash32', false),
  intHash64: intHash('intHash64', true),
  javaHash: javaLike('javaHash'),
  hiveHash: javaLike('hiveHash'),
  javaHashUTF16LE: javaLike('javaHashUTF16LE'),
  murmurHash3_128: wide(murmur3_128),
}
for (const [name, impl, fold] of FAMILIES)
  HASH_FUNCTIONS[name] =
    fold === 32
      ? anyHash({ h: impl, seed: int32, fold: (a, b) => int32(a) ^ b }, U32, Number, 0xffffffffn)
      : anyHash({ h: impl, seed: int64, fold: fold === 'city' ? fold64 : fold === 'pair' ? pair(impl, 8) : (a, b) => int64(a) ^ b }, U64, (r) => r)
