// Hash functions: xxHash*, murmurHash*, intHash*, ... Every function hashes the little-endian bytes of each argument (strings: their UTF-8 bytes),
// then folds the per-argument hashes with hash128to64, like ClickHouse's FunctionAnyHash.
// Import values only from ../../types and ../values; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { SyntaxFailure, type Token, tokenize } from '../../sql/lexer'
import { bare, type CHType, decimalScale, dt64Precision, enumValues, INT_BITS, inner, T, tupleElements, typeToString } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { bytesString, stringBytes } from '../text'
import { DecimalValue, rescaleBig } from '../values'
import { ip6Bytes } from './convert'
import { enc, narrow, S, U32, U64 } from './util'

/** A Decimal's stored integer: exact for an exact value, the old rounded double otherwise. */
const decimalInt = (x: unknown, b: CHType): bigint =>
  x instanceof DecimalValue ? rescaleBig(x.unscaled, x.scale, decimalScale(b)) : BigInt(Math.round(Number(x) * 10 ** decimalScale(b)))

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

/** Hash128to64 with `a` as the low half: the fold `UniqVariadicHash` applies between arguments. */
export const hash128to64 = fold64
/** CityHash64 over raw bytes (the hash uniq's sketches use for String keys). */
export const cityHash64Bytes = (b: Bytes): bigint => city64(b)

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

const xxHash64Seed = (b: Bytes, seed: bigint): bigint => {
  const d = view(b)
  const n = b.length
  let i = 0
  let h: bigint
  if (n >= 32) {
    const v = [seed + XP[0] + XP[1], seed + XP[1], seed, seed - XP[0]].map((x) => BigInt.asUintN(64, x))
    for (; i + 32 <= n; i += 32) for (let k = 0; k < 4; k++) v[k] = xxRound(v[k] as bigint, d.getBigUint64(i + 8 * k, true))
    h = (rotl(v[0] as bigint, 1n) + rotl(v[1] as bigint, 7n) + rotl(v[2] as bigint, 12n) + rotl(v[3] as bigint, 18n)) & M
    for (const x of v) h = (mul(h ^ xxRound(0n, x), XP[0]) + XP[3]) & M
  } else h = (seed + XP[4]) & M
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
const xxHash64: Impl = (b) => xxHash64Seed(b, 0n)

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

/** Merkle-Damgard padding: 0x80, zeros, then the bit length in the last 8 bytes. */
function padMD(b: Bytes, blk: number, little: boolean): Bytes {
  const p = new Uint8Array(Math.ceil((b.length + 9 + (blk - 64) / 8) / blk) * blk)
  p.set(b)
  p[b.length] = 0x80
  view(p).setBigUint64(p.length - 8, BigInt(b.length) * 8n, little)
  return p
}

/** Words as bytes, little-endian (MD4, MD5) or big-endian (SHA family). */
function words(w: ArrayLike<number | bigint>, size: number, little: boolean): Bytes {
  const o = new Uint8Array(w.length * size)
  for (let i = 0; i < w.length; i++)
    for (let j = 0; j < size; j++) o[i * size + (little ? j : size - 1 - j)] = Number((BigInt(w[i] as number) >> BigInt(8 * j)) & 255n)
  return o
}

/** MD4 and MD5 share their frame: four 32-bit words, 16-word blocks, a step function per round group. */
function md(version: 4 | 5): (b: Bytes) => Bytes {
  const s5 = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
  const s4 = [3, 7, 11, 19, 3, 5, 9, 13, 3, 9, 11, 15]
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0)
  return (b) => {
    const p = padMD(b, 64, true)
    const d = view(p)
    const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]
    for (let o = 0; o < p.length; o += 64) {
      let [A, B, C, D] = h as [number, number, number, number]
      for (let i = 0; i < (version === 5 ? 64 : 48); i++) {
        const q = i >> 4
        let F: number
        let g: number
        let k: number
        let s: number
        if (version === 5) {
          F = q === 0 ? (B & C) | (~B & D) : q === 1 ? (D & B) | (~D & C) : q === 2 ? B ^ C ^ D : C ^ (B | ~D)
          g = q === 0 ? i : q === 1 ? (5 * i + 1) & 15 : q === 2 ? (3 * i + 5) & 15 : (7 * i) & 15
          k = K[i] as number
          s = s5[(q << 2) | (i & 3)] as number
        } else {
          F = q === 0 ? (B & C) | (~B & D) : q === 1 ? (B & C) | (B & D) | (C & D) : B ^ C ^ D
          g = q === 0 ? i : q === 1 ? ((i & 3) << 2) | ((i >> 2) & 3) : ([0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15][i & 15] as number)
          k = q === 0 ? 0 : q === 1 ? 0x5a827999 : 0x6ed9eba1
          s = s4[q * 4 + (i & 3)] as number
        }
        const t = (A + F + k + d.getUint32(o + 4 * g, true)) | 0
        ;[A, D, C] = [D, C, B]
        B = version === 5 ? (B + rotl32(t, s)) | 0 : rotl32(t, s)
      }
      ;[A, B, C, D].forEach((x, i) => {
        h[i] = (h[i] as number) + x
      })
    }
    return words(h, 4, true)
  }
}

const md5 = md(5)
/** halfMD5: the first 8 digest bytes, big-endian. */
const md5Half: Impl = (b) => view(md5(b)).getBigUint64(0, false)

function sha1(b: Bytes): Bytes {
  const p = padMD(b, 64, false)
  const d = view(p)
  const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0]
  const w = new Array<number>(80)
  for (let o = 0; o < p.length; o += 64) {
    for (let i = 0; i < 80; i++)
      w[i] = i < 16 ? d.getInt32(o + 4 * i) : rotl32((w[i - 3] as number) ^ (w[i - 8] as number) ^ (w[i - 14] as number) ^ (w[i - 16] as number), 1)
    let [A, B, C, D, E] = h as [number, number, number, number, number]
    for (let i = 0; i < 80; i++) {
      const q = (i / 20) | 0
      const F = q === 0 ? (B & C) | (~B & D) : q === 2 ? (B & C) | (B & D) | (C & D) : B ^ C ^ D
      const t = (rotl32(A, 5) + F + E + ([0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6][q] as number) + (w[i] as number)) | 0
      ;[A, B, C, D, E] = [t, A, rotl32(B, 30), C, D]
    }
    ;[A, B, C, D, E].forEach((x, i) => {
      h[i] = ((h[i] as number) + x) | 0
    })
  }
  return words(h, 4, false)
}

/** Integer k-th root by Newton's method from above, to derive the SHA-2 constants from the primes instead of storing 80 words. */
function iroot(n: bigint, k: bigint): bigint {
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / Number(k)))
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k
    if (y >= x) return x
    x = y
  }
}

/** SHA-256/224 (32-bit words, 64 rounds) and SHA-512/384/512-256 (64-bit words, 80 rounds): one loop, the rotation counts differ. */
const sha2 = (wide: boolean, iv: 'H' | 'H2' | 'trunc', out: number) => {
  let init: bigint[] | undefined
  let K: bigint[]
  const W = wide ? 64n : 32n
  const m = (1n << W) - 1n
  const ro = (x: bigint, r: number) => ((x >> BigInt(r)) | (x << (W - BigInt(r)))) & m
  const [S0, S1, s0, s1] = wide
    ? [
        [28, 34, 39],
        [14, 18, 41],
        [1, 8, 7],
        [19, 61, 6],
      ]
    : [
        [2, 13, 22],
        [6, 11, 25],
        [7, 18, 3],
        [17, 19, 10],
      ]
  const core = (b: Bytes, h: bigint[]) => {
    const blk = wide ? 128 : 64
    const p = padMD(b, blk, false)
    const d = view(p)
    const sz = blk / 16
    h = [...h]
    for (let o = 0; o < p.length; o += blk) {
      const w: bigint[] = []
      for (let i = 0; i < K.length; i++) {
        const x = w[i - 15] as bigint
        const y = w[i - 2] as bigint
        w[i] =
          i < 16
            ? wide
              ? d.getBigUint64(o + sz * i)
              : BigInt(d.getUint32(o + sz * i))
            : ((ro(y, s1[0] as number) ^ ro(y, s1[1] as number) ^ (y >> BigInt(s1[2] as number))) +
                (w[i - 7] as bigint) +
                (ro(x, s0[0] as number) ^ ro(x, s0[1] as number) ^ (x >> BigInt(s0[2] as number))) +
                (w[i - 16] as bigint)) &
              m
      }
      let [a, b2, c, dd, e, f, g, hh] = h as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint]
      for (let i = 0; i < K.length; i++) {
        const t1 =
          (hh + (ro(e, S1[0] as number) ^ ro(e, S1[1] as number) ^ ro(e, S1[2] as number)) + ((e & f) ^ (~e & g & m)) + (K[i] as bigint) + (w[i] as bigint)) & m
        const t2 = ((ro(a, S0[0] as number) ^ ro(a, S0[1] as number) ^ ro(a, S0[2] as number)) + ((a & b2) ^ (a & c) ^ (b2 & c))) & m
        ;[hh, g, f, e, dd, c, b2, a] = [g, f, e, (dd + t1) & m, c, b2, a, (t1 + t2) & m]
      }
      ;[a, b2, c, dd, e, f, g, hh].forEach((x, i) => {
        h[i] = ((h[i] as bigint) + x) & m
      })
    }
    return h
  }
  return (b: Bytes) => {
    if (!init) {
      const primes: bigint[] = []
      for (let n = 2n; primes.length < 80; n++) if (primes.every((q) => n % q)) primes.push(n)
      const root = (i: number, k: bigint, bits: bigint) => iroot(((primes[i] as bigint) << (bits * k)) as bigint, k) & ((1n << bits) - 1n)
      K = primes.slice(0, wide ? 80 : 64).map((_, i) => (wide ? root(i, 3n, 64n) : root(i, 3n, 64n) >> 32n))
      const H = (from: number) => primes.slice(from, from + 8).map((_, i) => root(from + i, 2n, 64n))
      init = iv === 'H' ? H(0).map((x) => (wide ? x : x >> 32n)) : iv === 'H2' ? H(8).map((x) => (wide ? x : x & 0xffffffffn)) : []
      if (iv === 'trunc')
        init = core(
          enc.encode('SHA-512/256'),
          H(0).map((x) => x ^ 0xa5a5a5a5a5a5a5a5n)
        )
    }
    return words(core(b, init), Number(W) / 8, false).slice(0, out)
  }
}

const KECCAK_ROT = Array.from({ length: 24 }, (_, t) => (((t + 1) * (t + 2)) / 2) % 64)
/** Keccak-256 (the pre-NIST padding byte 0x01, as ClickHouse and Ethereum use it). */
function keccak256(b: Bytes): Bytes {
  const rate = 136
  const p = new Uint8Array(Math.ceil((b.length + 1) / rate) * rate)
  p.set(b)
  p[b.length] = 1
  p[p.length - 1] = (p[p.length - 1] as number) | 0x80
  const d = view(p)
  const s = new Array<bigint>(25).fill(0n)
  for (let o = 0; o < p.length; o += rate) {
    for (let i = 0; i < rate / 8; i++) s[i] = (s[i] as bigint) ^ d.getBigUint64(o + 8 * i, true)
    let R = 1
    for (let round = 0; round < 24; round++) {
      const C = [0, 1, 2, 3, 4].map((x) => (s[x] as bigint) ^ (s[x + 5] as bigint) ^ (s[x + 10] as bigint) ^ (s[x + 15] as bigint) ^ (s[x + 20] as bigint))
      for (let i = 0; i < 25; i++) s[i] = (s[i] as bigint) ^ (C[(i + 4) % 5] as bigint) ^ rotl(C[(i + 1) % 5] as bigint, 1n)
      let [x, y] = [1, 0]
      let cur = s[1] as bigint
      for (let t = 0; t < 24; t++) {
        ;[x, y] = [y, (2 * x + 3 * y) % 5]
        const next = s[x + 5 * y] as bigint
        s[x + 5 * y] = rotl(cur, BigInt(KECCAK_ROT[t] as number))
        cur = next
      }
      for (let r = 0; r < 25; r += 5) {
        const row = s.slice(r, r + 5) as bigint[]
        for (let i = 0; i < 5; i++) s[r + i] = (row[i] as bigint) ^ (~(row[(i + 1) % 5] as bigint) & (row[(i + 2) % 5] as bigint) & M)
      }
      for (let j = 0; j < 7; j++) {
        R = ((R << 1) ^ ((R >> 7) * 0x71)) & 0xff
        if (R & 2) s[0] = (s[0] as bigint) ^ (1n << BigInt((1 << j) - 1))
      }
    }
  }
  return words(s.slice(0, 4), 8, true)
}

/** Reflected CRC with the given polynomial; CRC32 is zlib's (init and final xor all ones), CRC32IEEE and CRC64 start and end at zero. */
const crc = (bits: 32n | 64n, poly: bigint, ones: boolean) => (b: Bytes) => {
  const m = (1n << bits) - 1n
  let c = ones ? m : 0n
  for (const x of b) {
    c ^= BigInt(x)
    for (let i = 0; i < 8; i++) c = c & 1n ? (c >> 1n) ^ poly : c >> 1n
  }
  return ones ? c ^ m : c
}

/** RIPEMD-160: two parallel lines of 80 steps. Message order and shifts follow from rho, pi and one table of shift digits (hex). */
function ripemd160(b: Bytes): Bytes {
  const rho = [7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8]
  const shifts = [
    'befc5879bdef6798768db97f7cf9b7dcbd67e9dfe8d65c75bcefef989e56865c9f5b68dc5cdeb856',
    '899bdff5778beec69df7c89b77c76fdb97fb866ecd5edd75f58bee6e69c9c5f885c9c5e68d65fdbb',
  ]
  const ks = [
    [0, 0x5a827999, 0x6ed9eba1, 0x8f1bbcdc | 0, 0xa953fd4e | 0],
    [0x50a28be6, 0x5c4dd124, 0x6d703ef3, 0x7a6d76e9, 0],
  ]
  const fn = (j: number, x: number, y: number, z: number) =>
    j === 0 ? x ^ y ^ z : j === 1 ? (x & y) | (~x & z) : j === 2 ? (x | ~y) ^ z : j === 3 ? (x & z) | (y & ~z) : x ^ (y | ~z)
  const p = padMD(b, 64, true)
  const d = view(p)
  const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0]
  for (let o = 0; o < p.length; o += 64) {
    const line = (right: number) => {
      let [a, bb, c, dd, e] = h as [number, number, number, number, number]
      for (let i = 0; i < 80; i++) {
        const j = i >> 4
        let k = right ? (9 * (i & 15) + 5) % 16 : i & 15
        for (let t = 0; t < j; t++) k = rho[k] as number
        const t =
          (rotl32(
            (a + fn(right ? 4 - j : j, bb, c, dd) + d.getInt32(o + 4 * k, true) + (ks[right]?.[j] as number)) | 0,
            Number.parseInt((shifts[right] as string)[i] as string, 16)
          ) +
            e) |
          0
        ;[a, e, dd, c, bb] = [e, dd, rotl32(c, 10), bb, t]
      }
      return [a, bb, c, dd, e] as const
    }
    const [l, r] = [line(0), line(1)]
    const t = (h[1] as number) + l[2] + r[3]
    ;[h[1], h[2], h[3], h[4], h[0]] = [
      (h[2] as number) + l[3] + r[4],
      (h[3] as number) + l[4] + r[0],
      (h[4] as number) + l[0] + r[1],
      (h[0] as number) + l[1] + r[2],
      t,
    ]
    h.forEach((x, i) => {
      h[i] = x | 0
    })
  }
  return words(h, 4, true)
}

/** BLAKE3 with the default 32-byte output: chunks of 1024 bytes hashed in blocks of 64, joined in a binary tree. */
function blake3(b: Bytes): Bytes {
  const IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const perm = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8]
  const ror32 = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  const compress = (cv: number[], m: number[], counter: number, len: number, flags: number) => {
    const s = [...cv, ...IV.slice(0, 4), counter, 0, len, flags]
    const g = (a: number, b: number, c: number, d: number, x: number, y: number) => {
      s[a] = ((s[a] as number) + (s[b] as number) + x) | 0
      s[d] = ror32((s[d] as number) ^ (s[a] as number), 16)
      s[c] = ((s[c] as number) + (s[d] as number)) | 0
      s[b] = ror32((s[b] as number) ^ (s[c] as number), 12)
      s[a] = ((s[a] as number) + (s[b] as number) + y) | 0
      s[d] = ror32((s[d] as number) ^ (s[a] as number), 8)
      s[c] = ((s[c] as number) + (s[d] as number)) | 0
      s[b] = ror32((s[b] as number) ^ (s[c] as number), 7)
    }
    for (let r = 0; r < 7; r++) {
      const w = m as number[]
      g(0, 4, 8, 12, w[0] as number, w[1] as number)
      g(1, 5, 9, 13, w[2] as number, w[3] as number)
      g(2, 6, 10, 14, w[4] as number, w[5] as number)
      g(3, 7, 11, 15, w[6] as number, w[7] as number)
      g(0, 5, 10, 15, w[8] as number, w[9] as number)
      g(1, 6, 11, 12, w[10] as number, w[11] as number)
      g(2, 7, 8, 13, w[12] as number, w[13] as number)
      g(3, 4, 9, 14, w[14] as number, w[15] as number)
      m = perm.map((i) => w[i] as number)
    }
    return s.slice(0, 8).map((x, i) => x ^ (s[i + 8] as number))
  }
  const chunk = (ci: number, root: number) => {
    const n = Math.min(1024, b.length - ci * 1024)
    const blocks = Math.max(1, Math.ceil(n / 64))
    let cv = IV
    for (let k = 0; k < blocks; k++) {
      const len = Math.min(64, n - 64 * k)
      const blk = new Uint8Array(64)
      blk.set(b.subarray(ci * 1024 + 64 * k, ci * 1024 + 64 * k + len))
      const dv = view(blk)
      const last = k === blocks - 1
      cv = compress(
        cv,
        Array.from({ length: 16 }, (_, i) => dv.getInt32(4 * i, true)),
        ci,
        len,
        (k ? 0 : 1) | (last ? 2 | root : 0)
      )
    }
    return cv
  }
  const chunks = Math.max(1, Math.ceil(b.length / 1024))
  const tree = (lo: number, hi: number, root: number): number[] => {
    if (hi - lo === 1) return chunk(lo, root)
    const mid = lo + (1 << (31 - Math.clz32(hi - lo - 1)))
    return compress(IV, [...tree(lo, mid, 0), ...tree(mid, hi, 0)], 0, 64, 4 | root)
  }
  return words(tree(0, chunks, 8), 4, true)
}

/** One-String-argument digests; `since` is the first major version that has the function. */
function digest<R>(name: string, ret: CHType, since: number, f: (b: Bytes) => R, show: (r: R) => unknown): ScalarDef {
  return {
    ret: (a, env) => {
      if (env && Number.parseInt(env.version, 10) < since) throw new CHError(46, `Function with name \`${name}\` does not exist`)
      args1(name, a.length === 1, a.length)
      const t = (a[0] as Arg).type
      if (bare(t).base !== 'Nothing' && !/^(Fixed)?String$/.test(bare(t).base) && bare(t).base !== 'IPv6')
        throw new CHError(43, `Illegal type ${typeToString(t)} of argument of function ${name}`)
      return ret
    },
    run: (v, a) => show(f(scalarBytes(v[0], (a[0] as Arg).type))),
  }
}
// A FixedString prints without its trailing zero bytes. Raw bytes are kept (as text's surrogate
// escapes) so hex() and friends can still see them.
const asText = (b: Bytes) => bytesString(b).replace(/\0+$/, '')
const DIGESTS: [string, number, (b: Bytes) => Bytes, number?][] = [
  ['MD4', 16, md(4)],
  ['MD5', 16, md5],
  ['SHA1', 20, sha1],
  ['SHA224', 28, sha2(false, 'H2', 28)],
  ['SHA256', 32, sha2(false, 'H', 32)],
  ['SHA384', 48, sha2(true, 'H2', 48)],
  ['SHA512', 64, sha2(true, 'H', 64)],
  ['SHA512_256', 32, sha2(true, 'trunc', 32), 24],
  ['keccak256', 32, keccak256, 25],
  ['RIPEMD160', 20, ripemd160, 25],
  ['BLAKE3', 32, blake3],
]
const DIGEST_FUNCTIONS = {
  ...Object.fromEntries(DIGESTS.map(([n, w, f, since]) => [n, digest(n, T(`FixedString(${w})`), since ?? 0, f, asText)])),
  CRC32: digest('CRC32', U32, 0, (b) => crc(32n, 0xedb88320n, true)(b), Number),
  CRC32IEEE: digest('CRC32IEEE', U32, 0, (b) => crc(32n, 0xedb88320n, false)(b), Number),
  CRC64: digest('CRC64', U64, 0, (b) => crc(64n, 0xc96c5795d7870f42n, false)(b), narrow),
}

const ror = (x: bigint, r: number) => rotl(x, BigInt(64 - r))
const smix = (x: bigint) => x ^ (x >> 47n)
const add = (...x: bigint[]) => x.reduce((a, b) => a + b, 0n) & M
const rd = (d: DataView, i: number) => d.getBigUint64(i, true)
const rd32 = (d: DataView, i: number) => BigInt(d.getUint32(i, true))
type Pair = [bigint, bigint]
const [K0, K1, K2, K3] = [0xc3a5c85c97cb3127n, 0xb492b66fbe98f273n, 0x9ae16a3b2f90404fn, 0xc949d7c7509e6557n] as const

/** WeakHashLen32WithSeeds of CityHash and FarmHash: a 16-byte hash of the 32 bytes at i. */
function weak(d: DataView, i: number, a: bigint, b: bigint): Pair {
  a = add(a, rd(d, i))
  b = ror(add(b, a, rd(d, i + 24)), 21)
  const c = a
  a = add(a, rd(d, i + 8), rd(d, i + 16))
  return [add(a, rd(d, i + 24)), add(b, ror(a, 44), c)]
}

/** 1 to 3 bytes: first, middle and last byte and the length; CityHash and FarmHash differ in the constant k. */
function tiny(b: Bytes, k: bigint): bigint {
  const y = BigInt(b[0] as number) + (BigInt(b[b.length >> 1] as number) << 8n)
  const z = BigInt(b.length) + (BigInt(b[b.length - 1] as number) << 2n)
  return mul(smix(mul(y, K2) ^ mul(z, k)), K2)
}

/** CityHash64 as in ClickHouse's bundled v1.0.2. */
const city64: Impl = (b) => {
  const d = view(b)
  const n = b.length
  const N = BigInt(n)
  const r = (i: number) => rd(d, i)
  if (n <= 16) {
    if (n > 8) return fold64(r(0), ror(add(r(n - 8), N), n)) ^ r(n - 8)
    if (n >= 4) return fold64(add(N, rd32(d, 0) << 3n), rd32(d, n - 4))
    return n ? tiny(b, K3) : K2
  }
  if (n <= 32) {
    const a = mul(r(0), K1)
    const c = mul(r(n - 8), K2)
    return fold64(add(ror(add(a, -r(8)), 43), ror(c, 30), mul(r(n - 16), K0)), add(a, ror(r(8) ^ K3, 20), -c, N))
  }
  if (n <= 64) {
    let z = r(24)
    let a = add(r(0), mul(N + r(n - 16), K0))
    let bb = ror(add(a, z), 52)
    let c = ror(a, 37)
    a = add(a, r(8))
    c = add(c, ror(a, 7))
    a = add(a, r(16))
    const vf = add(a, z)
    const vs = add(bb, ror(a, 31), c)
    a = add(r(16), r(n - 32))
    z = r(n - 8)
    bb = ror(add(a, z), 52)
    c = ror(a, 37)
    a = add(a, r(n - 24))
    c = add(c, ror(a, 7))
    a = add(a, r(n - 16))
    const wf = add(a, z)
    const ws = add(bb, ror(a, 31), c)
    return mul(smix(add(mul(smix(add(mul(add(vf, ws), K2), mul(add(wf, vs), K0))), K0), vs)), K2)
  }
  let x = r(0)
  let y = r(n - 16) ^ K1
  let z = add(r(n - 56) ^ K0)
  let v = weak(d, n - 64, N, y)
  let w = weak(d, n - 32, mul(N, K1), K0)
  z = add(z, mul(smix(v[1]), K1))
  x = mul(ror(add(z, x), 39), K1)
  y = mul(ror(y, 33), K1)
  for (let s = 0, left = (n - 1) & ~63; left; s += 64, left -= 64) {
    x = mul(ror(add(x, y, v[0], r(s + 16)), 37), K1)
    y = mul(ror(add(y, v[1], r(s + 48)), 42), K1)
    x ^= w[1]
    y ^= v[0]
    z = ror(z ^ w[0], 33)
    v = weak(d, s, mul(v[1], K1), add(x, w[0]))
    w = weak(d, s + 32, add(z, w[1]), y)
    ;[z, x] = [x, z]
  }
  return fold64(add(fold64(v[0], w[0]), mul(smix(y), K1), z), add(fold64(v[1], w[1]), x))
}

/** FarmHash's HashLen16 with a multiplier. */
function mix3(u: bigint, v: bigint, m: bigint): bigint {
  let a = mul(u ^ v, m)
  a ^= a >> 47n
  let c = mul(v ^ a, m)
  c ^= c >> 47n
  return mul(c, m)
}

/** farmhashna::Hash64, which is also Fingerprint64. */
const farmNa: Impl = (b) => {
  const d = view(b)
  const n = b.length
  const N = BigInt(n)
  const r = (i: number) => rd(d, i)
  const m = add(K2, N * 2n)
  if (n <= 16) {
    if (n >= 8) {
      const a = add(r(0), K2)
      const c = r(n - 8)
      return mix3(add(mul(ror(c, 37), m), a), mul(add(ror(a, 25), c), m), m)
    }
    if (n >= 4) return mix3(add(N, rd32(d, 0) << 3n), rd32(d, n - 4), m)
    return n ? tiny(b, K0) : K2
  }
  if (n <= 32) {
    const a = mul(r(0), K1)
    const c = mul(r(n - 8), m)
    return mix3(add(ror(add(a, r(8)), 43), ror(c, 30), mul(r(n - 16), K2)), add(a, ror(add(r(8), K2), 18), c), m)
  }
  if (n <= 64) {
    const a = mul(r(0), K2)
    const c = mul(r(n - 8), m)
    const y = add(ror(add(a, r(8)), 43), ror(c, 30), mul(r(n - 16), K2))
    const z = mix3(y, add(a, ror(add(r(8), K2), 18), c), m)
    const e = mul(r(16), m)
    const f = r(24)
    const g = mul(add(y, r(n - 32)), m)
    const h = mul(add(z, r(n - 24)), m)
    return mix3(add(ror(add(e, f), 43), ror(g, 30), h), add(e, ror(add(f, a), 18), g), m)
  }
  let x = 81n
  let y = add(81n * K1, 113n)
  let z = mul(smix(add(mul(y, K2), 113n)), K2)
  let v: Pair = [0n, 0n]
  let w: Pair = [0n, 0n]
  x = add(mul(x, K2), r(0))
  const end = ((n - 1) >> 6) << 6
  const round = (s: number, mm: bigint, last: boolean) => {
    x = mul(ror(add(x, y, v[0], r(s + 8)), 37), mm)
    y = mul(ror(add(y, v[1], r(s + 48)), 42), mm)
    x ^= last ? mul(w[1], 9n) : w[1]
    y = add(y, last ? mul(v[0], 9n) : v[0], r(s + 40))
    z = mul(ror(add(z, w[0]), 33), mm)
    v = weak(d, s, mul(v[1], mm), add(x, w[0]))
    w = weak(d, s + 32, add(z, w[1]), add(y, r(s + 16)))
    ;[z, x] = [x, z]
  }
  for (let s = 0; s < end; s += 64) round(s, K1, false)
  const mm = add(K1, (z & 0xffn) << 1n)
  w[0] = add(w[0], BigInt((n - 1) & 63))
  v[0] = add(v[0], w[0])
  w[0] = add(w[0], v[0])
  round(n - 64, mm, true)
  return mix3(add(mix3(v[0], w[0], mm), mul(smix(y), K0), z), add(mix3(v[1], w[1], mm), x), mm)
}

/** farmhashxo::H32: 32 bytes at i, optionally seeded. */
function farmH32(d: DataView, i: number, m: bigint, s0 = 0n, s1 = 0n): bigint {
  const a = mul(rd(d, i), K1)
  const b = rd(d, i + 8)
  const c = mul(rd(d, i + 24), m)
  const u = add(ror(add(a, b), 43), ror(c, 30), mul(rd(d, i + 16), K2), s0)
  const v = add(a, ror(add(b, K2), 18), c, s1)
  const x = smix(mul(u ^ v, m))
  return smix(mul(v ^ x, m))
}

/** farmHash64 (farmhashxo up to 256 bytes, like the server below 512 bytes; longer input is not emulated). */
const farm64: Impl = (b) => {
  const n = b.length
  if (n <= 32 || (n > 96 && n <= 256)) return farmNa(b)
  if (n > 256) throw new CHError(48, 'fakehouse does not implement farmHash64 for inputs over 256 bytes')
  const d = view(b)
  const m0 = n <= 64 ? K2 - 30n : K2 - 114n
  const m1 = add(m0, BigInt(n) * 2n)
  const h0 = farmH32(d, 0, m0)
  if (n <= 64) return mul(add(mul(farmH32(d, n - 32, m1), m1), h0), m1)
  const h1 = farmH32(d, 32, m1)
  const h2 = farmH32(d, n - 32, m1, h0, h1)
  return mul(add(mul(h2, 9n), h0 >> 17n, h1 >> 21n), m1)
}

/** metrohash64_1 (the original 64-bit MetroHash that ClickHouse bundles), seed 0. */
const metro64: Impl = (b) => {
  const d = view(b)
  const n = b.length
  const k = [0xc83a91e1n, 0x8648dbdbn, 0x7bdec03bn, 0x2f5870a5n] as [bigint, bigint, bigint, bigint]
  let h = add(mul(k[2], k[0]), BigInt(n))
  let p = 0
  if (n >= 32) {
    const v = [h, h, h, h] as [bigint, bigint, bigint, bigint]
    do {
      for (let i = 0; i < 4; i++, p += 8) v[i] = add(ror(add(v[i] as bigint, mul(rd(d, p), k[i] as bigint)), 29), v[(i + 2) & 3] as bigint)
    } while (p <= n - 32)
    v[2] ^= mul(ror(add(mul(add(v[0], v[3]), k[0]), v[1]), 33), k[1])
    v[3] ^= mul(ror(add(mul(add(v[1], v[2]), k[1]), v[0]), 33), k[0])
    v[0] ^= mul(ror(add(mul(add(v[0], v[2]), k[0]), v[3]), 33), k[1])
    v[1] ^= mul(ror(add(mul(add(v[1], v[3]), k[1]), v[2]), 33), k[0])
    h = add(h, v[0] ^ v[1])
  }
  if (n - p >= 16) {
    let v0 = mul(ror(add(h, mul(rd(d, p), k[0])), 33), k[1])
    let v1 = mul(ror(add(h, mul(rd(d, p + 8), k[1])), 33), k[2])
    p += 16
    v0 ^= add(ror(mul(v0, k[0]), 35), v1)
    v1 ^= add(ror(mul(v1, k[3]), 35), v0)
    h = add(h, v1)
  }
  for (const [w, rot] of [
    [8, 33],
    [4, 15],
    [2, 13],
    [1, 25],
  ] as const) {
    if (n - p < w) continue
    const x = w === 8 ? rd(d, p) : w === 4 ? rd32(d, p) : BigInt(w === 2 ? d.getUint16(p, true) : (b[p] as number))
    h = add(h, mul(x, k[3]))
    h ^= mul(ror(h, rot), k[1])
    p += w
  }
  h ^= ror(h, 33)
  h = mul(h, k[0])
  return h ^ ror(h, 33)
}

const [Q1, Q2, Q3] = XQ.map(BigInt) as [bigint, bigint, bigint]
const SECRET = view(
  Uint8Array.from(
    'b8fe6c3923a44bbe7c01812cf721ad1cded46de9839097db7240a4a4b7b3671fcb79e64eccc0e578825ad07dccff7221b8084674f743248ee03590e6813a264c3c2852bb91c300cb88d0658b1b532ea371644897a20df94e3819ef46a9deacd8a8fa763fe39c343ff9dcbbc7c70b4f1d8a51e04bcdb45931c89f7ec9d9787364eac5ac8334d3ebc3c581a0fffa1363eb170ddd51b7f0da49d316552629d4689e2b16be587d47a1fc8ff8b8d17ad031ce45cb3a8f95160428afd7fbcabb4b407e'.match(
      /../g
    ) as string[],
    (h) => Number.parseInt(h, 16)
  )
)
const sec = (i: number) => rd(SECRET, i)
const sec32 = (i: number) => rd32(SECRET, i)
const MX1 = 0x165667919e3779f9n
const MX2 = 0x9fb21c651e98df25n
const bswap = (x: bigint) => {
  const t = new DataView(new ArrayBuffer(8))
  t.setBigUint64(0, x)
  return t.getBigUint64(0, true)
}
const fold128 = (a: bigint, b: bigint) => ((p) => (p & M) ^ (p >> 64n))(a * b)
const xxAvalanche = (h: bigint) => ((x) => x ^ (x >> 32n))(mul(h ^ (h >> 37n), MX1))
const xx64Avalanche = (h: bigint) => {
  h = mul(h ^ (h >> 33n), XP[1])
  return ((x) => x ^ (x >> 32n))(mul(h ^ (h >> 29n), XP[2]))
}
const mix16 = (d: DataView, i: number, s: number) => fold128(rd(d, i) ^ sec(s), rd(d, i + 8) ^ sec(s + 8))
const swap32 = (x: number) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)) >>> 0

/** The 128-bit result from the two accumulators of the 17 to 240 byte paths. */
const xxFinish = (lo: bigint, hi: bigint, N: bigint): Pair => [
  xxAvalanche(add(lo, hi)),
  (0n - xxAvalanche(add(mul(lo, XP[0]), mul(hi, XP[3]), mul(N, XP[1])))) & M,
]

function xxShort(b: Bytes, wide: boolean): Pair {
  const d = view(b)
  const n = b.length
  const N = BigInt(n)
  const lo = n > 8 ? rd(d, 0) : 0n
  if (n > 8) {
    let hi = rd(d, n - 8)
    if (!wide) {
      const x = lo ^ sec(24) ^ sec(32)
      const y = hi ^ sec(40) ^ sec(48)
      return [xxAvalanche(add(N, bswap(x), y, fold128(x, y))), 0n]
    }
    const m = (lo ^ hi ^ sec(32) ^ sec(40)) * XP[0]
    let ml = add(m, (N - 1n) << 54n)
    hi ^= sec(48) ^ sec(56)
    const mh = add(m >> 64n, hi, (hi & 0xffffffffn) * (Q2 - 1n))
    ml ^= bswap(mh)
    const h = ml * XP[1]
    return [xxAvalanche(h & M), xxAvalanche(add(h >> 64n, mh * XP[1]))]
  }
  if (n >= 4) {
    const first = rd32(d, 0)
    const last = rd32(d, n - 4)
    if (!wide) {
      let h = (last + (first << 32n)) ^ sec(8) ^ sec(16)
      h = mul(h ^ rotl(h, 49n) ^ rotl(h, 24n), MX2)
      h = mul(h ^ ((h >> 35n) + N), MX2)
      return [h ^ (h >> 28n), 0n]
    }
    const m = ((first + (last << 32n)) ^ sec(16) ^ sec(24)) * (XP[0] + (N << 2n))
    const mh = add(m >> 64n, (m & M) << 1n)
    const t = (m & M) ^ (mh >> 3n)
    const ml = mul(t ^ (t >> 35n), MX2)
    return [ml ^ (ml >> 28n), xxAvalanche(mh)]
  }
  if (n) {
    const c = ((b[0] as number) << 16) | ((b[n >> 1] as number) << 24) | (b[n - 1] as number) | (n << 8)
    const flip = (i: number) => sec32(i) ^ sec32(i + 4)
    return [xx64Avalanche(BigInt(c >>> 0) ^ flip(0)), wide ? xx64Avalanche(BigInt(rotl32(swap32(c), 13) >>> 0) ^ flip(8)) : 0n]
  }
  return wide ? [xx64Avalanche(sec(64) ^ sec(72)), xx64Avalanche(sec(80) ^ sec(88))] : [xx64Avalanche(sec(56) ^ sec(64)), 0n]
}

/** XXH3_64bits or XXH3_128bits, seed 0, default secret: [low, high] (high is 0 for 64 bits). */
function xxh3(b: Bytes, wide: boolean): Pair {
  const n = b.length
  if (n <= 16) return xxShort(b, wide)
  const d = view(b)
  const N = BigInt(n)
  let lo = mul(N, XP[0])
  let hi = 0n
  /** XXH128_mix32B, or just the low half for 64 bits. */
  const mix = (i1: number, i2: number, s: number) => {
    if (!wide) {
      lo = add(lo, mix16(d, i1, s), mix16(d, i2, s + 16))
      return
    }
    lo = add(lo, mix16(d, i1, s)) ^ add(rd(d, i2), rd(d, i2 + 8))
    hi = add(hi, mix16(d, i2, s + 16)) ^ add(rd(d, i1), rd(d, i1 + 8))
  }
  if (n <= 128) {
    for (let i = (n - 1) >> 5; i >= 0; i--) mix(16 * i, n - 16 * (i + 1), 32 * i)
    return wide ? xxFinish(lo, hi, N) : [xxAvalanche(lo), 0n]
  }
  if (n <= 240) {
    if (wide) {
      for (let i = 32; i < 160; i += 32) mix(i - 32, i - 16, i - 32)
      lo = xxAvalanche(lo)
      hi = xxAvalanche(hi)
      for (let i = 160; i <= n; i += 32) mix(i - 32, i - 16, i - 157)
      mix(n - 16, n - 32, 103)
      return xxFinish(lo, hi, N)
    }
    for (let i = 0; i < 8; i++) lo = add(lo, mix16(d, 16 * i, 16 * i))
    lo = xxAvalanche(lo)
    let end = mix16(d, n - 16, 119)
    for (let i = 8; i < n >> 4; i++) end = add(end, mix16(d, 16 * i, 16 * (i - 8) + 3))
    return [xxAvalanche(add(lo, end)), 0n]
  }
  const acc = [Q3, XP[0], XP[1], XP[2], XP[3], Q2, XP[4], Q1].map(BigInt)
  const stripe = (p: number, s: number) => {
    for (let l = 0; l < 8; l++) {
      const v = rd(d, p + 8 * l)
      const k = v ^ sec(s + 8 * l)
      acc[l ^ 1] = add(acc[l ^ 1] as bigint, v)
      acc[l] = add(acc[l] as bigint, (k & 0xffffffffn) * (k >> 32n))
    }
  }
  const blocks = (n - 1) >> 10
  for (let i = 0; i < blocks; i++) {
    for (let s = 0; s < 16; s++) stripe(i * 1024 + s * 64, s * 8)
    for (let l = 0; l < 8; l++) acc[l] = mul((acc[l] as bigint) ^ ((acc[l] as bigint) >> 47n) ^ sec(128 + 8 * l), Q1)
  }
  for (let s = 0; s < (n - 1 - blocks * 1024) >> 6; s++) stripe(blocks * 1024 + s * 64, s * 8)
  stripe(n - 64, 121)
  const merge = (so: number, start: bigint) => {
    for (let i = 0; i < 4; i++) start += fold128((acc[2 * i] as bigint) ^ sec(so + 16 * i), (acc[2 * i + 1] as bigint) ^ sec(so + 16 * i + 8))
    return xxAvalanche(start & M)
  }
  return [merge(11, mul(N, XP[0])), wide ? merge(117, ~mul(N, XP[1]) & M) : 0n]
}

/** SipHash-2-4 as ClickHouse builds it: mode 0 gives 64 bits, 1 its 128-bit variant (v0^v1 and v2^v3), 2 the reference 128-bit algorithm. */
function sip(b: Bytes, k0: bigint, k1: bigint, mode: 0 | 1 | 2): bigint {
  let v0 = 0x736f6d6570736575n ^ k0
  let v1 = 0x646f72616e646f6dn ^ k1 ^ (mode === 2 ? 0xeen : 0n)
  let v2 = 0x6c7967656e657261n ^ k0
  let v3 = 0x7465646279746573n ^ k1
  const rounds = (n: number) => {
    for (; n > 0; n--) {
      v0 = (v0 + v1) & M
      v1 = rotl(v1, 13n) ^ v0
      v0 = rotl(v0, 32n)
      v2 = (v2 + v3) & M
      v3 = rotl(v3, 16n) ^ v2
      v0 = (v0 + v3) & M
      v3 = rotl(v3, 21n) ^ v0
      v2 = (v2 + v1) & M
      v1 = rotl(v1, 17n) ^ v2
      v2 = rotl(v2, 32n)
    }
  }
  const mixIn = (m: bigint) => {
    v3 ^= m
    rounds(2)
    v0 ^= m
  }
  const n = b.length
  const d = view(b)
  let i = 0
  for (; i + 8 <= n; i += 8) mixIn(d.getBigUint64(i, true))
  const tail = new Uint8Array(8)
  tail.set(b.subarray(i))
  tail[7] = n & 255
  mixIn(view(tail).getBigUint64(0, true))
  v2 ^= mode === 2 ? 0xeen : 0xffn
  rounds(4)
  if (mode === 0) return v0 ^ v1 ^ v2 ^ v3
  if (mode === 1) return (v0 ^ v1) | ((v2 ^ v3) << 64n)
  const lo = v0 ^ v1 ^ v2 ^ v3
  v1 ^= 0xddn
  rounds(4)
  return lo | ((v0 ^ v1 ^ v2 ^ v3) << 64n)
}
const sipImpl =
  (mode: 0 | 1 | 2): Impl =>
  (b) =>
    sip(b, 0n, 0n, mode)
/** SipHash-2-4 of a string's bytes: what normalizedQueryHash hashes its normalized text with. */
export const sipHash64Text = (s: string): bigint => sip(stringBytes(s), 0n, 0n, 0)
/** SipHash-2-4 over raw bytes, for callers that build the stream themselves (obfuscateQuery's seeded hash). */
export const sipHash64Bytes = (b: Uint8Array): bigint => sip(b, 0n, 0n, 0)

const M64 = (1n << 64n) - 1n

/**
 * normalizedQueryHash[KeepNames|Unordered]: SipHash over the significant tokens, where a literal (or a
 * comma-separated run of literals) contributes one marker byte and complex aliases become `\x01`.
 * Unordered sums the per-piece hashes instead of feeding one stream, so token order stops mattering.
 */
export function normalizedQueryHashText(query: string, keepNames: boolean, unordered: boolean): bigint {
  let tokens: Token[]
  let rest = ''
  try {
    tokens = tokenize(query)
  } catch (e) {
    // ClickHouse's Lexer yields an Error token instead of throwing: keep the tokens before it.
    if (!(e instanceof SyntaxFailure)) throw e
    tokens = tokenize(query.slice(0, e.position - 1))
    rest = query.slice(e.position - 1)
  }
  let stream = ''
  let sum = 0n
  const add = (s: string) => {
    if (unordered) sum = (sum + sipHash64Text(s)) & M64
    else stream += s
  }
  let literals = 0
  let prevComma = false
  const flush = () => {
    if (literals > 1) add('\x00')
    if (prevComma) add(',')
    literals = 0
    prevComma = false
  }
  for (const t of tokens) {
    if (t.kind === 'eof') {
      // End is a token like any other: the pending literal run is flushed before the loop stops.
      flush()
      break
    }
    if (t.kind === 'number' || t.kind === 'string') {
      if (literals === 0) add('\x00')
      literals++
      prevComma = false
      continue
    }
    if (t.kind === 'op' && t.value === ',' && literals) {
      prevComma = true
      continue
    }
    flush()
    // A quoted name, or a bare word that is not a function call, is an alias: keep it or mark it complex.
    if (t.kind === 'qident' || (t.kind === 'ident' && (t.end === query.length || query[t.end] !== '('))) {
      const raw = query.slice(t.pos, t.end)
      let complex = raw.length >= 36
      let digits = 0
      for (let i = 0; !complex && i < raw.length; i++) {
        if (/\s/.test(raw[i] as string) || (/[0-9]/.test(raw[i] as string) && ++digits > 2)) complex = true
      }
      add(keepNames || !complex ? raw : '\x01')
      continue
    }
    add(query.slice(t.pos, t.end))
  }
  // Past a lexer error ClickHouse stops the ordered hash; the unordered one keeps going.
  if (rest && unordered) add(rest)
  return unordered ? sum : sipHash64Text(stream)
}
const xx64: Impl = (b) => xxh3(b, false)[0]
const xx128: Impl = (b) => {
  const [lo, hi] = xxh3(b, true)
  return lo | (hi << 64n)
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
    const o = stringBytes(String(x))
    const n = s === 'String' ? o.length : Number((b.args[0] as { lit: string }).lit)
    return n === o.length ? o : le(0n, n).map((_, i) => o[i] ?? 0)
  }
  if (s === 'UUID') {
    const u = Uint8Array.from(String(x).replace(/-/g, '').match(/../g) as string[], (h) => Number.parseInt(h, 16))
    return Uint8Array.from([...u.slice(0, 8).reverse(), ...u.slice(8).reverse()])
  }
  if (s === 'IPv4') return Uint8Array.from(String(x).split('.'), Number).reverse()
  if (s === 'IPv6') return Uint8Array.from(ip6Bytes(String(x)) as number[])
  if (s === 'Float32' || s === 'Float64') {
    const o = new Uint8Array(WIDTH[s] as number)
    if (s === 'Float32') view(o).setFloat32(0, Number(x), true)
    else view(o).setFloat64(0, Number(x), true)
    return o
  }
  if (s.startsWith('Decimal')) {
    const p = s === 'Decimal' ? Number((b.args[0] as { lit: string }).lit) : Number(s.slice(7))
    const w = p <= 9 ? 4 : p <= 18 ? 8 : p <= 38 ? 16 : 32
    return le(decimalInt(x, b), w)
  }
  if (s === 'DateTime64') return le(BigInt(Math.round(Number(x) * 10 ** dt64Precision(b))), 8)
  if (s.startsWith('Enum')) {
    // An Enum hashes as its underlying integer, whether it is held as the name or the number.
    const m = enumValues(b)
    const n = typeof x === 'string' ? (m.get(x) ?? Number(x)) : Number(x)
    return le(BigInt(Number.isFinite(n) ? n : 0), WIDTH[s] as number)
  }
  return le(BigInt(typeof x === 'boolean' ? +x : (x as number | bigint)), WIDTH[s] ?? (INT_BITS[s] ?? 64) / 8)
}

/** The in-memory bytes of one scalar value, as ClickHouse hashes them. */
export const scalarBytesOf = (x: unknown, t: CHType): Bytes => scalarBytes(x, t)

interface Fam {
  h: Impl
  seed: (n: bigint) => bigint
  fold: (a: bigint, b: bigint) => bigint
  /** Integers and floats of up to 8 bytes go through intHash64 instead of the function itself. */
  pod?: boolean
}

const POD = /^(U?Int(8|16|32|64)|Float(32|64)|Date|Date32|DateTime|Bool|Enum(8|16)|IPv4)$/
const num = (b: Bytes) => b.reduceRight((n, y) => (n << 8n) | BigInt(y), 0n)

/** Hash of one argument folded into the running one (undefined for the first). Arrays continue from their length. */
function step(acc: bigint | undefined, x: unknown, t: CHType, f: Fam): bigint {
  const b = bare(t)
  const join = (a: bigint | undefined, h: bigint) => (a === undefined ? h : f.fold(a, h))
  if (b.base === 'Tuple') {
    const r = (x as unknown[]).reduce<bigint | undefined>((a, e, i) => step(a, e, tupleElements(b)[i]?.type as CHType, f), acc)
    // An empty tuple hashes like the empty seed, the same value a no-argument call gives.
    return r === undefined ? join(acc, EMPTY) : r
  }
  if (b.base === 'Array' || b.base === 'Map') {
    const es = b.base === 'Map' ? [...(x as Map<unknown, unknown>)] : (x as unknown[])
    const et: CHType = b.base === 'Map' ? { base: 'Tuple', args: b.args } : inner(b)
    return es.reduce<bigint>((a, e) => f.fold(a, step(undefined, e, et, f)), join(acc, f.seed(BigInt(es.length))))
  }
  const bytes = scalarBytes(x, b)
  return join(acc, f.pod && POD.test(b.base) ? int64(num(bytes)) : f.h(bytes))
}

const EMPTY = 0xe28dbde7fe22e41cn

const hasher =
  (f: Fam, out: (r: bigint) => unknown, mask = M) =>
  (v: unknown[], a: Arg[]) =>
    out(v.length ? (v.reduce<bigint | undefined>((acc, x, i) => step(acc, x, (a[i] as Arg).type, f), undefined) as bigint) : EMPTY & mask)

const anyHash = (f: Fam, ret: CHType, out: (r: bigint) => unknown, mask = M): ScalarDef => ({ ret: () => ret, run: hasher(f, out, mask) })

/** Raw bytes as text: the JSON writer turns each run of invalid UTF-8 into one U+FFFD. */
const binary = (r: bigint) => bytesString(le(r, 16))

/** How consecutive hashes fold: Hash128to64, the hash of both hashes' bytes, intHash64(a) ^ b, or FarmHash's Fingerprint of both. */
type Fold = 'city' | 'pair' | 'xor' | 'fp'
const FAMILIES: [string, Impl, Fold | 32, boolean?][] = [
  ['xxHash64', xxHash64, 'city'],
  ['xxHash32', xxHash32, 32],
  ['murmurHash2_32', murmur2(0), 32],
  ['murmurHash2_64', murmur64(0n), 'xor'],
  ['gccMurmurHash', murmur64(0xc70f6907n), 'xor'],
  ['kafkaMurmurHash', murmur2(0x9747b28c | 0, 0x7fffffff), 32],
  ['murmurHash3_32', murmur3_32, 32],
  ['murmurHash3_64', (b) => ((v) => (v & M) ^ (v >> 64n))(murmur3_128(b)), 'xor'],
  ['wyHash64', wyHash, 'pair'],
  ['halfMD5', md5Half, 'pair'],
  ['sipHash64', sipImpl(0), 'pair'],
  ['cityHash64', city64, 'city', true],
  ['farmHash64', farm64, 'city', true],
  ['farmFingerprint64', farmNa, 'fp', true],
  ['metroHash64', metro64, 'city', true],
  ['xxh3', xx64, 'city'],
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
      const x = b.base.startsWith('Int') ? BigInt.asUintN(64, BigInt(v[0] as number)) : num(scalarBytes(v[0], b))
      return wide ? int64(x) : Number(int32(x))
    },
  }
}

/** FarmHash's Fingerprint of two 64-bit halves: Hash128to64 with two more mixing steps. */
function fingerprint(a: bigint, b: bigint): bigint {
  let x = mul(a ^ b, 0x9ddfea08eb382d69n)
  x ^= x >> 47n
  let y = mul(b ^ x, 0x9ddfea08eb382d69n)
  y = mul(y ^ (y >> 44n), 0x9ddfea08eb382d69n)
  return mul(y ^ (y >> 41n), 0x9ddfea08eb382d69n)
}

/** The reference variant: servers before 24 fold the argument hashes with the plain sipHash128 instead. */
function sipReference(): ScalarDef {
  const h = sipImpl(2)
  const [old, current] = [sipImpl(1), h].map((c) => hasher({ h, seed: int32, fold: pair(c, 16) }, binary)) as [
    ReturnType<typeof hasher>,
    ReturnType<typeof hasher>,
  ]
  return { ret: () => T('FixedString(16)'), run: (v, a, _t, env) => (Number.parseInt(env.version, 10) < 24 ? old : current)(v, a) }
}

const pair = (h: Impl, n: number) => (a: bigint, b: bigint) => h(Uint8Array.from([...le(a, n), ...le(b, n)]))
/** 128-bit hashes give FixedString(16) and fold by hashing the two 16-byte halves again. */
const wide = (h: Impl) => anyHash({ h, seed: int32, fold: pair(h, 16) }, T('FixedString(16)'), binary)

/** Keyed SipHash: the first argument is the key, a tuple of two UInt64, and the rest is hashed like the unkeyed function. */
function sipKeyed(mode: 0 | 1 | 2): ScalarDef {
  const ret = mode ? T('FixedString(16)') : U64
  return {
    ret: () => ret,
    run: (v, a, _t, env) => {
      if (!v.length) return mode ? binary(EMPTY) : EMPTY
      const key = bare((a[0] as Arg).type)
      const els = key.base === 'Tuple' ? tupleElements(key) : []
      if (els.length !== 2 || els.some((e) => bare(e.type).base !== 'UInt64'))
        throw new CHError(Number.parseInt(env.version, 10) < 24 ? 48 : 36, 'The key must be of type Tuple(UInt64, UInt64)')
      const [k0, k1] = (v[0] as unknown[]).map((k) => BigInt(k as number)) as [bigint, bigint]
      const h: Impl = (b) => sip(b, k0, k1, mode)
      return hasher({ h, seed: mode ? int32 : int64, fold: pair(h, mode ? 16 : 8) }, mode ? binary : (r) => r)(v.slice(1), a.slice(1))
    },
  }
}

/** The minimal big-endian two's complement bytes of an integer, as Iceberg stores a decimal's unscaled value. */
function twosComplement(x: bigint): Bytes {
  let n = 1
  while (BigInt.asIntN(8 * n, x) !== x) n++
  return le(BigInt.asUintN(8 * n, x), n).reverse()
}

const murmurInt = (b: Bytes) => Number(BigInt.asIntN(32, murmur3_32(b)))
const long = (x: bigint) => murmurInt(le(BigInt.asUintN(64, x), 8))

/** Iceberg's hash of one value: murmur3_32 over the single-value binary form of the Iceberg spec. */
function icebergOf(x: unknown, t: CHType): number {
  const b = bare(t)
  const s = b.base
  if (s === 'Bool' || s === 'Date' || s === 'Date32' || /^U?Int(8|16|32|64)$/.test(s)) return long(BigInt(typeof x === 'boolean' ? +x : (x as number | bigint)))
  if (s === 'Float32' || s === 'Float64') {
    const o = new Uint8Array(8)
    // Java's doubleToLongBits: -0.0 hashes as 0.0 (the +0 turns it into one) and every NaN as the canonical one.
    view(o).setFloat64(0, Number(x) + 0, true)
    return murmurInt(o)
  }
  if (s === 'String' || s === 'FixedString') return murmurInt(scalarBytes(x, b))
  if (s === 'UUID') return murmurInt(Uint8Array.from(String(x).replace(/-/g, '').match(/../g) as string[], (h) => Number.parseInt(h, 16)))
  if (s === 'DateTime64') {
    const p = dt64Precision(b)
    if (p !== 6 && p !== 9) throw new CHError(36, 'Unsupported scale for DateTime64 in IcebergHash function. Supports only microseconds and nanoseconds.')
    return long(BigInt(Math.floor(Math.round(Number(x) * 10 ** p) / 10 ** (p - 6))))
  }
  if (/^Decimal(32|64|128)?$/.test(s) && (s !== 'Decimal' || Number((b.args[0] as { lit: string }).lit) <= 38))
    return murmurInt(twosComplement(decimalInt(x, b)))
  throw new CHError(43, 'Unsupported data type ' + typeToString(b) + ' for icebergHash')
}

const arity = (fn: string, a: Arg[], n: number) => {
  if (a.length !== n) throw new CHError(42, 'Number of arguments for function ' + fn + " doesn't match: passed " + a.length + ', should be ' + n)
}

const BUCKET_MAX = 2147483647n

const ICEBERG: Record<string, ScalarDef> = {
  icebergHash: {
    ret: (a) => {
      arity('icebergHash', a, 1)
      return I32
    },
    run: (v, a) => icebergOf(v[0], (a[0] as Arg).type),
  },
  // icebergBucket(N, value): the hash without its sign bit modulo N.
  icebergBucket: {
    ret: (a) => {
      arity('icebergBucket', a, 2)
      return U32
    },
    run: (v, a) => {
      const n = BigInt(v[0] as number)
      if (n <= 0n || n > BUCKET_MAX) throw new CHError(36, 'Function IcebergBucket accepts only positive bucket size which is suitable to Int32')
      return (icebergOf(v[1], (a[1] as Arg).type) & 0x7fffffff) % Number(n)
    },
  },
  // icebergTruncate(W, value): strings keep their first W characters, numbers drop value mod W.
  icebergTruncate: {
    ret: (a) => {
      arity('icebergTruncate', a, 2)
      const w = bare((a[0] as Arg).type)
      const t = bare((a[1] as Arg).type)
      if (!/^UInt(8|16|32|64)$/.test(w.base)) throw new CHError(43, 'First argument should be UInt data type')
      if (t.base === 'String' || t.base === 'FixedString') return S
      if (t.base.startsWith('Decimal')) {
        const p = t.base === 'Decimal' ? Number((t.args[0] as { lit: string }).lit) : Number(t.base.slice(7))
        return T('Decimal(' + (p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : 76) + ', ' + decimalScale(t) + ')')
      }
      if (!/^U?Int(8|16|32|64)$/.test(t.base)) throw new CHError(43, 'Second argument must be of native integer type, String/FixedString, Decimal')
      // value - positiveModulo(value, W): signed and one size up, except for UInt64, which stays.
      return t.base === 'UInt64' ? U64 : T('Int' + Math.min(64, 2 * Math.max(INT_BITS[t.base] as number, INT_BITS[w.base] as number)))
    },
    run: (v, a) => {
      const w = BigInt(v[0] as number)
      if (w <= 0n) throw new CHError(36, 'Function icebergTruncate accepts only positive width')
      const t = bare((a[1] as Arg).type)
      if (t.base === 'String' || t.base === 'FixedString') return Array.from(String(v[1])).slice(0, Number(w)).join('')
      const scale = t.base.startsWith('Decimal') ? 10 ** decimalScale(t) : 1
      const x = BigInt(Math.round(Number(v[1]) * scale))
      return t.base.startsWith('Decimal') ? Number(x - (((x % w) + w) % w)) / scale : narrow(x - (((x % w) + w) % w))
    },
  },
}

export const HASH_FUNCTIONS: Record<string, ScalarDef> = {
  intHash32: intHash('intHash32', false),
  intHash64: intHash('intHash64', true),
  javaHash: javaLike('javaHash'),
  hiveHash: javaLike('hiveHash'),
  javaHashUTF16LE: javaLike('javaHashUTF16LE'),
  murmurHash3_128: wide(murmur3_128),
  sipHash128: wide(sipImpl(1)),
  sipHash128Reference: sipReference(),
  xxh3_128: anyHash({ h: xx128, seed: int32, fold: pair(xx128, 16) }, T('UInt128'), (r) => r),
  sipHash64Keyed: sipKeyed(0),
  sipHash128Keyed: sipKeyed(1),
  sipHash128ReferenceKeyed: sipKeyed(2),
  ...DIGEST_FUNCTIONS,
  ...ICEBERG,
}
for (const [name, impl, fold, pod] of FAMILIES)
  HASH_FUNCTIONS[name] =
    fold === 32
      ? anyHash({ h: impl, seed: int32, fold: (a, b) => int32(a) ^ b }, U32, Number, 0xffffffffn)
      : anyHash(
          {
            h: impl,
            seed: int64,
            fold: fold === 'city' ? fold64 : fold === 'fp' ? fingerprint : fold === 'pair' ? pair(impl, 8) : (a, b) => int64(a) ^ b,
            pod,
          },
          U64,
          (r) => r
        )

// Spark's xxHash64 seeds with 42 and returns the signed value; a NULL argument answers the seed.
const sparkHash = anyHash({ h: (b) => xxHash64Seed(b, 42n), seed: int64, fold: fold64 }, T('Int64'), (r) => BigInt.asIntN(64, r))
HASH_FUNCTIONS.xxHash64Spark = {
  nulls: 'skip',
  ret: (a) => {
    args1('xxHash64Spark', a.length === 1, a.length)
    return T('Int64')
  },
  run: (v, a, ret, env) => (v[0] === null ? 42n : sparkHash.run(v, a, ret, env)),
}
