// ngram/wordShingle MinHash and SimHash: a port of ClickHouse's FunctionsStringHash.cpp.
// Every shingle is hashed with the SSE4.2 CRC32C instruction (init ~0, no final xor) and the
// per-shingle hashes are folded with CityHash's Hash128to64.
import { CHError } from '../../errors'
import { type CHType, isStringType, isUnsigned, T, typeToString } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { toNumber } from '../values'

const U64 = T('UInt64')
const S = T('String')
const MAX64 = (1n << 64n) - 1n
const MIN_WORD_SIZE = 4
const DEFAULT_SHINGLE = 3
const DEFAULT_HASHES = 6
const MAX_SHINGLE = 25
const MAX_HASHES = 25
const enc = new TextEncoder()
const dec = new TextDecoder()

const CRC32C = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

/** The crc32 instruction: reflected CRC32C, the accumulator is the whole state (no final xor). */
export function crc32c(crc: number, bytes: Uint8Array, caseInsensitive = false): number {
  for (let i = 0; i < bytes.length; i++) {
    const x = caseInsensitive ? (bytes[i] as number) | 0x20 : (bytes[i] as number)
    crc = (crc >>> 8) ^ (CRC32C[(crc ^ x) & 0xff] as number)
  }
  return crc >>> 0
}

/** Hash of one shingle; an empty shingle keeps the initial all-ones accumulator. */
const shingleHash = (bytes: Uint8Array, ci: boolean): bigint => (bytes.length ? BigInt(crc32c(0xffffffff, bytes, ci)) : MAX64)

/** Hash of a word shingle: the words from `offset` on, then the ones before it. */
function shingleHashWords(words: Uint8Array[], offset: number, ci: boolean): bigint {
  let crc = 0xffffffff
  for (let i = 0; i < words.length; i++) {
    const w = words[(i + offset) % words.length] as Uint8Array
    if (w.length) crc = crc32c(crc, w, ci)
  }
  return BigInt(crc)
}

const M = MAX64
const mul = (a: bigint, b: bigint) => (a * b) & M

/** CityHash's Hash128to64, folding a running value with the next shingle hash. */
function fold64(a: bigint, b: bigint): bigint {
  const k = 0x9ddfea08eb382d69n
  let x = mul(a ^ b, k)
  x ^= x >> 47n
  let y = mul(b ^ x, k)
  y ^= y >> 47n
  return mul(y, k)
}

const isAlphaNum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
const isSep = (c: number) => c < 128 && !isAlphaNum(c)

/** Reads one word (runs of non-separator bytes), skipping separators first. */
function readWord(b: Uint8Array, pos: { p: number }): [number, number] {
  while (pos.p < b.length && isSep(b[pos.p] as number)) pos.p++
  const start = pos.p
  while (pos.p < b.length && !isSep(b[pos.p] as number)) pos.p++
  return [start, pos.p - start]
}

const seqLength = (c: number) => (c < 0x80 ? 1 : c >> 5 === 0b110 ? 2 : c >> 4 === 0b1110 ? 3 : c >> 3 === 0b11110 ? 4 : 1)

function readCode(b: Uint8Array, pos: { p: number }) {
  const length = seqLength(b[pos.p] as number)
  pos.p += pos.p + length > b.length ? b.length - pos.p : length
}

interface Entry {
  h: bigint
  ref: string
}

/** std::map<UInt64, BytesRef, Comp> with the comparator's iteration order and erase-begin eviction. */
class Heap {
  entries: Entry[] = []
  constructor(private readonly descending: boolean) {}
  update(h: bigint, ref: string, limit: number) {
    if (this.entries.some((e) => e.h === h)) return
    this.entries.push({ h, ref })
    this.entries.sort((a, b) => (this.descending ? (a.h > b.h ? -1 : a.h < b.h ? 1 : 0) : a.h < b.h ? -1 : a.h > b.h ? 1 : 0))
    if (this.entries.length > limit) this.entries.shift()
  }
  hash(): bigint {
    let res = 0n
    for (const e of this.entries) res = fold64(res, e.h)
    return res
  }
  refs(n: number): string[] {
    return Array.from({ length: n }, (_, i) => this.entries[i]?.ref ?? '')
  }
}

/** Every n-gram of the text (a single whole-string shingle when the text is shorter than n). */
function ngramHashes(data: Uint8Array, shingle: number, utf8: boolean, ci: boolean): [bigint, string][] {
  const out: [bigint, string][] = []
  if (!utf8) {
    if (data.length < shingle) return [[shingleHash(data, ci), dec.decode(data)]]
    for (let pos = 0; pos + shingle <= data.length; pos++) {
      const seg = data.subarray(pos, pos + shingle)
      out.push([shingleHash(seg, ci), dec.decode(seg)])
    }
    return out
  }
  const start = { p: 0 }
  const end = { p: 0 }
  for (let i = 0; i < shingle; i++) {
    if (end.p >= data.length) return [[shingleHash(data, ci), dec.decode(data)]]
    readCode(data, end)
  }
  // The first n-gram is skipped: the server advances both pointers before hashing.
  while (end.p < data.length) {
    readCode(data, start)
    readCode(data, end)
    const seg = data.subarray(start.p, end.p)
    out.push([shingleHash(seg, ci), dec.decode(seg)])
  }
  return out
}

/** The first word shingle and the ring buffer that later shingles slide over. */
function firstWords(data: Uint8Array, shingle: number) {
  const pos = { p: 0 }
  const words: { start: number; len: number }[] = []
  while (pos.p < data.length && words.length < shingle) {
    const [start, len] = readWord(data, pos)
    if (len >= MIN_WORD_SIZE) words.push({ start, len })
  }
  const bytes = () => words.map((w) => data.subarray(w.start, w.start + w.len))
  return { pos, words, bytes }
}

/** The 64-bit SimHash of a set of shingle hashes: bit i is set when most hashes have it. */
function simHash(hashes: Iterable<bigint>): bigint {
  const vec = new Array<bigint>(64).fill(0n)
  for (const h of hashes) for (let i = 0; i < 64; i++) vec[i] = (vec[i] as bigint) + ((h >> BigInt(i)) & 1n ? 1n : -1n)
  let res = 0n
  for (let i = 0; i < 64; i++) if ((vec[i] as bigint) > 0n) res |= 1n << BigInt(i)
  return res
}

function simHashNgram(data: Uint8Array, shingle: number, utf8: boolean, ci: boolean): bigint {
  return simHash(ngramHashes(data, shingle, utf8, ci).map(([h]) => h))
}

function simHashWord(data: Uint8Array, shingle: number, ci: boolean): bigint {
  const { pos, words, bytes } = firstWords(data, shingle)
  if (!words.length) return 0n
  const hashes = [shingleHashWords(bytes(), 0, ci)]
  let offset = 0
  while (pos.p < data.length) {
    const [start, len] = readWord(data, pos)
    if (len < MIN_WORD_SIZE) continue
    words[offset] = { start, len }
    offset = (offset + 1) % shingle
    hashes.push(shingleHashWords(bytes(), offset, ci))
  }
  return simHash(hashes)
}

function minHashNgram(data: Uint8Array, shingle: number, utf8: boolean, ci: boolean, hashes: number, min: Heap, max: Heap) {
  for (const [h, ref] of ngramHashes(data, shingle, utf8, ci)) {
    min.update(h, ref, hashes)
    max.update(h, ref, hashes)
  }
}

function minHashWord(data: Uint8Array, shingle: number, ci: boolean, hashes: number, min: Heap, max: Heap) {
  const { pos, words, bytes } = firstWords(data, shingle)
  if (!words.length) return
  const put = (h: bigint, ref: string) => {
    min.update(h, ref, hashes)
    max.update(h, ref, hashes)
  }
  const front = words[0] as { start: number; len: number }
  const back = words[words.length - 1] as { start: number; len: number }
  put(shingleHashWords(bytes(), 0, ci), dec.decode(data.subarray(front.start, back.start + back.len)))
  let offset = 0
  while (pos.p < data.length) {
    const [start, len] = readWord(data, pos)
    if (len < MIN_WORD_SIZE) continue
    words[offset] = { start, len }
    const end = start + len
    offset = (offset + 1) % shingle
    const from = (words[offset] as { start: number }).start
    put(shingleHashWords(bytes(), offset, ci), end >= from ? dec.decode(data.subarray(from, end)) : '')
  }
}

type Mode = { ngram: boolean; utf8: boolean; ci: boolean }

function makeFunction(name: string, mode: Mode, kind: 'sim' | 'min' | 'arg'): ScalarDef {
  const { ngram, utf8, ci } = mode
  const ret = (a: Arg[]): CHType => {
    if (!a.length) throw new CHError(35, `Number of arguments for function ${name} doesn't match: passed 0`)
    const first = a[0] as Arg
    if (!isStringType(first.type)) throw new CHError(43, `First argument of function ${name} must be String, got ${typeToString(first.type)}`)
    let shingle = DEFAULT_SHINGLE
    if (a.length > 1) {
      const t = (a[1] as Arg).type
      if (!isUnsigned(t)) throw new CHError(43, `Second argument (shingle size) of function ${name} must be unsigned integer, got ${typeToString(t)}`)
      if (!(a[1] as Arg).konst) throw new CHError(43, `Second argument (shingle size) of function ${name} must be constant`)
      shingle = toNumber((a[1] as Arg).value)
    }
    let hashes = DEFAULT_HASHES
    if (a.length > 2) {
      if (kind === 'sim') throw new CHError(34, `Function ${name} expect no more than two arguments (text, shingle size), got ${a.length}`)
      const t = (a[2] as Arg).type
      if (!isUnsigned(t)) throw new CHError(43, `Third argument (num hashes) of function ${name} must be unsigned integer, got ${typeToString(t)}`)
      if (!(a[2] as Arg).konst) throw new CHError(43, `Third argument (num hashes) of function ${name} must be constant`)
      hashes = toNumber((a[2] as Arg).value)
    }
    if (a.length > 3) throw new CHError(34, `Function ${name} expect no more than three arguments (text, shingle size, num hashes), got ${a.length}`)
    if (shingle === 0) throw new CHError(69, `Second argument (shingle size) of function ${name} cannot be zero`)
    if (hashes === 0) throw new CHError(69, `Third argument (num hashes) of function ${name} cannot be zero`)
    if (shingle > MAX_SHINGLE) throw new CHError(69, `Second argument (shingle size) of function ${name} cannot be greater then ${MAX_SHINGLE}`)
    if (hashes > MAX_HASHES) throw new CHError(69, `Third argument (num hashes) of function ${name} cannot be greater then ${MAX_HASHES}`)
    if (kind === 'sim') return U64
    if (kind === 'arg') {
      const inner = (): CHType => ({ base: 'Tuple', args: Array.from({ length: hashes }, () => S) })
      return { base: 'Tuple', args: [inner(), inner()] }
    }
    return { base: 'Tuple', args: [U64, U64] }
  }
  return {
    args: [0, kind === 'sim' ? 2 : 3],
    ret,
    run: (v) => {
      const data = enc.encode(String(v[0] ?? ''))
      const shingle = v[1] === undefined ? DEFAULT_SHINGLE : toNumber(v[1])
      if (kind === 'sim') return ngram ? simHashNgram(data, shingle, utf8, ci) : simHashWord(data, shingle, ci)
      const hashes = v[2] === undefined ? DEFAULT_HASHES : toNumber(v[2])
      // MinHeap iterates largest first, MaxHeap smallest first.
      const min = new Heap(true)
      const max = new Heap(false)
      if (ngram) minHashNgram(data, shingle, utf8, ci, hashes, min, max)
      else minHashWord(data, shingle, ci, hashes, min, max)
      return kind === 'arg' ? [min.refs(hashes), max.refs(hashes)] : [min.hash(), max.hash()]
    },
  }
}

const SUFFIXES = ['', 'CaseInsensitive', 'UTF8', 'CaseInsensitiveUTF8'] as const

export const SHINGLE_FUNCTIONS: Record<string, ScalarDef> = {}
for (const suffix of SUFFIXES) {
  const mode = { utf8: suffix.includes('UTF8'), ci: suffix.includes('CaseInsensitive') }
  for (const [base, kind] of [
    ['ngramSimHash', 'sim'],
    ['wordShingleSimHash', 'sim'],
    ['ngramMinHash', 'min'],
    ['wordShingleMinHash', 'min'],
    ['ngramMinHashArg', 'arg'],
    ['wordShingleMinHashArg', 'arg'],
  ] as const)
    SHINGLE_FUNCTIONS[base + suffix] = makeFunction(base + suffix, { ...mode, ngram: base.startsWith('ngram') }, kind)
}
