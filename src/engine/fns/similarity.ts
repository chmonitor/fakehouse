// ngramDistance/ngramSearch and their CaseInsensitive/UTF8 variants: a port of ClickHouse's
// FunctionsStringSimilarity.cpp. N-grams are hashed into 16 bits and compared as multisets:
// distance is the symmetric difference, search is the share of needle n-grams found.
import { CHError } from '../../errors'
import { type CHType, isStringType, T, typeToString } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { crc32c } from './shingle'

const F32 = T('Float32')
const MAX_STRING_SIZE = 1 << 15
const enc = new TextEncoder()

const seqLength = (c: number) => (c < 0x80 ? 1 : c >> 5 === 0b110 ? 2 : c >> 4 === 0b1110 ? 3 : c >> 3 === 0b11110 ? 4 : 1)

/** std::tolower in the C locale: only ASCII letters change. */
const lower = (b: number) => (b >= 65 && b <= 90 ? b + 32 : b)

/** The 16-bit hash of one ASCII n-gram: crc32 of the N bytes, starting from 0. */
function asciiHashes(data: Uint8Array, n: number, ci: boolean): number[] {
  const out: number[] = []
  for (let j = 0; j + n <= data.length; j++) {
    const gram = ci ? data.subarray(j, j + n).map(lower) : data.subarray(j, j + n)
    out.push(crc32c(0, gram) & 0xffff)
  }
  return out
}

/** Code points as the server packs them: the raw bytes of each sequence, little-endian in a UInt32. */
function codePoints(data: Uint8Array, ci: boolean): number[] {
  const out: number[] = []
  for (let p = 0; p < data.length; ) {
    let length = seqLength(data[p] as number)
    if (p + length > data.length) length = data.length - p
    let res = 0
    for (let k = 0; k < length; k++) res |= (data[p + k] as number) << (8 * k)
    if (ci) {
      // Not true Unicode lowering: clear the case bit of every byte, and bit 0 of a multi-byte lead.
      for (let k = 0; k < length; k++) res &= ~(1 << (5 + 8 * k))
      if (length >= 2) res &= ~1
    }
    out.push(res >>> 0)
    p += length
  }
  return out
}

/** The 16-bit hash of a UTF8 n-gram: crc32 of two packed code points seeded with the third. */
function utf8Hash(cps: number[], i: number): number {
  const combined = (BigInt(cps[i] as number) << 32n) | BigInt(cps[i + 1] as number)
  const bytes = new Uint8Array(8)
  for (let k = 0; k < 8; k++) bytes[k] = Number((combined >> BigInt(8 * k)) & 0xffn)
  return crc32c(cps[i + 2] as number, bytes) & 0xffff
}

function hashes(data: Uint8Array, utf8: boolean, ci: boolean): number[] {
  if (!utf8) return asciiHashes(data, 4, ci)
  const cps = codePoints(data, ci)
  const out: number[] = []
  for (let i = 0; i + 3 <= cps.length; i++) out.push(utf8Hash(cps, i))
  return out
}

/** A UInt16 counter read back as Int16, as the server compares it. */
const int16 = (x: number) => (x >= 0x8000 ? x - 0x10000 : x)

/** One row: multiset n-gram distance (symmetric) or n-gram search (needle coverage). */
function metric(haystack: Uint8Array, needle: Uint8Array, utf8: boolean, ci: boolean, symmetric: boolean): number {
  const stats = new Map<number, number>()
  const needleHashes = hashes(needle, utf8, ci)
  for (const h of needleHashes) stats.set(h, ((stats.get(h) ?? 0) + 1) & 0xffff)
  const second = needleHashes.length
  let distance = second
  if (haystack.length > MAX_STRING_SIZE) return symmetric ? 1 : 0
  const haystackHashes = hashes(haystack, utf8, ci)
  for (const h of haystackHashes) {
    const count = stats.get(h) ?? 0
    if (int16(count) > 0) distance--
    else if (symmetric) distance++
    stats.set(h, (count - 1) & 0xffff)
  }
  const first = haystackHashes.length
  return Math.fround(symmetric ? distance / Math.max(first + second, 1) : 1 - distance / Math.max(second, 1))
}

function makeFunction(name: string, utf8: boolean, ci: boolean, symmetric: boolean): ScalarDef {
  return {
    args: [2, 2],
    ret: (a: Arg[]): CHType => {
      // The engine's arity check skips an empty argument list, so the server's error comes from here.
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}, should be 2`)
      for (const x of a) if (!isStringType(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument of function ${name}`)
      return F32
    },
    run: (v) => metric(enc.encode(String(v[0] ?? '')), enc.encode(String(v[1] ?? '')), utf8, ci, symmetric),
  }
}

export const SIMILARITY_FUNCTIONS: Record<string, ScalarDef> = {}
for (const [base, symmetric] of [
  ['ngramDistance', true],
  ['ngramSearch', false],
] as const)
  for (const [suffix, utf8, ci] of [
    ['', false, false],
    ['CaseInsensitive', false, true],
    ['UTF8', true, false],
    ['CaseInsensitiveUTF8', true, true],
  ] as const)
    SIMILARITY_FUNCTIONS[base + suffix] = makeFunction(base + suffix, utf8, ci, symmetric)
