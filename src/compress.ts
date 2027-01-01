// ClickHouse HTTP `compress=1` frames the body in native blocks. clickhouse-go (via ch-go)
// accepts method NONE (0x02) as well as LZ4 and ZSTD, and checks CityHash CH128 of every
// byte after the 16-byte checksum. That hash is not CityHash128: the seed and the long
// path differ. Empty input stays empty, which is what the compressor emits and what the
// client treats as "no block".

const M = (1n << 64n) - 1n
const rotl = (x: bigint, r: bigint) => ((x << r) | (x >> (64n - r))) & M
const ror = (x: bigint, r: number) => rotl((x & M) as bigint, BigInt(64 - (r & 63)))
const smix = (x: bigint) => x ^ (x >> 47n)
const mul = (a: bigint, b: bigint) => (a * b) & M
const add = (...x: bigint[]) => x.reduce((a, b) => (a + b) & M, 0n)
const [K0, K1, K2, K3] = [0xc3a5c85c97cb3127n, 0xb492b66fbe98f273n, 0x9ae16a3b2f90404fn, 0xc949d7c7509e6557n] as const
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)
const rd = (d: DataView, i: number) => d.getBigUint64(i, true)
const rd32 = (d: DataView, i: number) => BigInt(d.getUint32(i, true))

/** CityHash Hash128to64. */
function fold64(a: bigint, b: bigint): bigint {
  const k = 0x9ddfea08eb382d69n
  let x = mul(a ^ b, k)
  x ^= x >> 47n
  let y = mul(b ^ x, k)
  y ^= y >> 47n
  return mul(y, k)
}

/** WeakHashLen32WithSeeds of the 32 bytes at i. */
function weak(d: DataView, i: number, a: bigint, b: bigint): [bigint, bigint] {
  a = add(a, rd(d, i))
  b = ror(add(b, a, rd(d, i + 24)), 21)
  const c = a
  a = add(a, rd(d, i + 8), rd(d, i + 16))
  return [add(a, rd(d, i + 24)), add(b, ror(a, 44), c)]
}

/** ClickHouse's ch0to16, the short CityHash64 the 128-bit murmur path mixes in. */
function ch0to16(b: Uint8Array): bigint {
  const d = view(b)
  const n = b.length
  const N = BigInt(n)
  if (n > 8) return fold64(rd(d, 0), ror(add(rd(d, n - 8), N), n)) ^ rd(d, n - 8)
  if (n >= 4) return fold64(add(N, rd32(d, 0) << 3n), rd32(d, n - 4))
  if (n > 0) {
    const y = BigInt(b[0] as number) + (BigInt(b[n >> 1] as number) << 8n)
    const z = N + (BigInt(b[n - 1] as number) << 2n)
    return mul(smix(mul(y, K2) ^ mul(z, K3)), K2)
  }
  return K2
}

function mix16(b: Uint8Array, a: bigint, b0: bigint, c: bigint, d: bigint): [bigint, bigint, bigint, bigint] {
  const dv = view(b)
  a = mul(a ^ mul(smix(mul(rd(dv, 0), K1)), K1), K1)
  b0 ^= a
  c = mul(c ^ mul(smix(mul(rd(dv, 8), K1)), K1), K1)
  return [a, b0, c, d ^ c]
}

/** chMurmur: the under-128-byte half of CH128. */
function chMurmur(s: Uint8Array, a: bigint, b: bigint): [bigint, bigint] {
  let c = 0n
  let d = 0n
  const n = s.length
  if (n <= 16) {
    a = mul(smix(mul(a, K1)), K1)
    c = add(mul(b, K1), ch0to16(s))
    d = smix(n >= 8 ? add(a, rd(view(s), 0)) : add(a, c))
  } else {
    const dv = view(s)
    c = fold64(add(rd(dv, n - 8), K1), a)
    d = fold64(add(b, BigInt(n)), add(c, rd(dv, n - 16)))
    a = add(a, d)
    ;[a, b, c, d] = mix16(s, a, b, c, d)
    let rest = s.subarray(16)
    let l = n - 32
    while (l > 0 && rest.length >= 16) {
      ;[a, b, c, d] = mix16(rest, a, b, c, d)
      rest = rest.subarray(16)
      l -= 16
    }
  }
  a = fold64(a, c)
  b = fold64(d, b)
  return [a ^ b, fold64(b, a)]
}

function ch128Seed(s: Uint8Array, x: bigint, y: bigint): [bigint, bigint] {
  if (s.length < 128) return chMurmur(s, x, y)
  const t = s
  const td = view(t)
  let z = mul(BigInt(s.length), K1)
  const sd = view(s)
  let vLo = add(mul(ror(y ^ K1, 49), K1), rd(sd, 0))
  let vHi = add(mul(ror(vLo, 42), K1), rd(sd, 8))
  let wLo = add(mul(ror(add(y, z), 35), K1), x)
  let wHi = mul(ror(add(x, rd(sd, 88)), 53), K1)
  let cur = s
  while (cur.length >= 128) {
    const roll = (off: number) => {
      const dv = view(cur)
      x = mul(ror(add(x, y, vLo, rd(dv, off + 16)), 37), K1)
      y = mul(ror(add(y, vHi, rd(dv, off + 48)), 42), K1)
      x ^= wHi
      y ^= vLo
      z = ror(z ^ wLo, 33)
      ;[vLo, vHi] = weak(dv, off, mul(vHi, K1), add(x, wLo))
      ;[wLo, wHi] = weak(dv, off + 32, add(z, wHi), y)
      ;[z, x] = [x, z]
    }
    roll(0)
    roll(64)
    cur = cur.subarray(128)
  }
  y = add(y, mul(ror(wLo, 37), K0), z)
  x = add(x, mul(ror(add(vLo, z), 49), K0))
  for (let i = 0; i < cur.length; ) {
    i += 32
    y = add(mul(ror(y - x, 42), K0), vHi)
    wLo = add(wLo, rd(td, t.length - i + 16))
    x = add(mul(ror(x, 49), K0), wLo)
    wLo = add(wLo, vLo)
    ;[vLo, vHi] = weak(td, t.length - i, vLo, vHi)
  }
  x = fold64(x, vLo)
  y = fold64(y, wLo)
  return [add(fold64(add(x, vHi), wHi), y), fold64(add(x, wHi), add(y, vHi))]
}

/** ClickHouse CityHash128 (go-faster/city CH128). Low half, then high half. */
export function cityHash128(s: Uint8Array): [bigint, bigint] {
  const n = s.length
  if (n >= 16) {
    const d = view(s)
    return ch128Seed(s.subarray(16), rd(d, 0) ^ K3, rd(d, 8))
  }
  if (n >= 8) {
    const d = view(s)
    return ch128Seed(new Uint8Array(), rd(d, 0) ^ mul(BigInt(n), K0), rd(d, n - 8) ^ K1)
  }
  return ch128Seed(s, K0, K1)
}

const METHOD_NONE = 0x02
const BLOCK_HEADER = 9
/** ClickHouse's default max_compress_block_size. */
export const COMPRESS_BLOCK = 1 << 20

/**
 * One or more NONE blocks. `blockSize` is the uncompressed chunk size; the default matches
 * the server. A client that asked for LZ4 or ZSTD still reads these: the method byte says NONE.
 */
export function clickhouseBlocks(body: Uint8Array, blockSize = COMPRESS_BLOCK): Uint8Array {
  if (body.length === 0) return body
  const parts: Uint8Array[] = []
  let total = 0
  for (let at = 0; at < body.length; at += blockSize) {
    const payload = body.subarray(at, Math.min(body.length, at + blockSize))
    const frame = new Uint8Array(16 + BLOCK_HEADER + payload.length)
    const dv = new DataView(frame.buffer)
    frame[16] = METHOD_NONE
    dv.setUint32(17, BLOCK_HEADER + payload.length, true)
    dv.setUint32(21, payload.length, true)
    frame.set(payload, 25)
    const [lo, hi] = cityHash128(frame.subarray(16))
    dv.setBigUint64(0, lo, true)
    dv.setBigUint64(8, hi, true)
    parts.push(frame)
    total += frame.length
  }
  if (parts.length === 1) return parts[0] as Uint8Array
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
