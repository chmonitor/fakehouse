// sparseGrams / sparseGramsHashes: a port of ClickHouse's sparseGramsImpl.h.
// It slides a window of (min_ngram_length - 1) symbols over the string, keeps the
// suffixes that can still be the maximum in a convex hull, and emits a token whenever
// a strictly greater hash arrives (the winnowing rule). The hash is updateWeakHash32
// from Hash.h with the initial value 0: CRC32C over 8-byte little-endian words, with
// the length encoded in the last word.
import { CHError } from '../../errors'
import { bare, type CHType, T } from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { toNumber } from '../values'
import { crc32c } from './shingle'

const S = T('String')
const U32 = T('UInt32')
const enc = new TextEncoder()
const dec = new TextDecoder()

/** updateWeakHash32(pos, size, 0) from ClickHouse's Common/HashTable/Hash.h. */
export function weakHash32(data: Uint8Array): number {
  const size = data.length
  if (size < 8) {
    const word = new Uint8Array(8)
    word.set(data)
    word[7] = size
    return crc32c(0, word)
  }
  let value = 0
  let pos = 0
  while (pos + 8 <= size) {
    value = crc32c(value, data.subarray(pos, pos + 8))
    pos += 8
  }
  if (pos < size) {
    // The tail bytes fill the high end of the word and the low byte carries the tail size.
    const tail = size - pos
    const word = new Uint8Array(8)
    word.set(data.subarray(pos, pos + tail), 8 - tail)
    word[0] = (word[0] as number) | tail
    value = crc32c(value, word)
  }
  return value
}

const seqLength = (c: number) => (c < 0x80 ? 1 : c >> 5 === 0b110 ? 2 : c >> 4 === 0b1110 ? 3 : c >> 3 === 0b11110 ? 4 : 1)

interface Token {
  left: number
  right: number
  symbols: number
}

interface HullEntry {
  left: number
  symbol: number
  hash: number
}

/** SparseGramsImpl: positions are byte offsets, or code point boundaries for UTF-8. */
class SparseGrams {
  private left = 0
  private right = 0
  private num = 0
  private n = 0
  private hull: HullEntry[] = []
  private result: Token[] = []
  private iter = 0

  constructor(
    private readonly data: Uint8Array,
    private readonly utf8: boolean,
    private readonly min: number,
    private readonly max: number,
    private readonly cutoff: number | undefined
  ) {
    this.n = min - 1
    for (let i = 0; i < min - 2; i++) if (!this.increment()) return
  }

  private nextPosition(i: number): number {
    return this.utf8 ? Math.min(this.data.length, i + seqLength(this.data[i] as number)) : i + 1
  }

  private increment(): boolean {
    if (this.right >= this.data.length) return false
    this.right = this.nextPosition(this.right)
    if (++this.num >= this.n) this.left = this.nextPosition(this.left)
    return true
  }

  /** One batch of answers, appended to `result`. False when the input is exhausted. */
  private consume(): boolean {
    if (this.right >= this.data.length) return false
    const ngramLeft = this.left
    const rightSymbol = this.num
    const nextRight = this.nextPosition(this.right)
    const hash = weakHash32(this.data.subarray(ngramLeft, nextRight))

    const length = (symbol: number) => rightSymbol - symbol + this.min - 1
    while (this.hull.length && (this.hull[this.hull.length - 1] as HullEntry).hash < hash) {
      const top = this.hull[this.hull.length - 1] as HullEntry
      if (length(top.symbol) > this.max) {
        this.hull = []
        break
      }
      this.result.push({ left: top.left, right: nextRight, symbols: length(top.symbol) })
      this.hull.pop()
    }
    if (this.hull.length) {
      const top = this.hull[this.hull.length - 1] as HullEntry
      if (length(top.symbol) <= this.max) this.result.push({ left: top.left, right: nextRight, symbols: length(top.symbol) })
    }
    while (this.hull.length && (this.hull[this.hull.length - 1] as HullEntry).hash === hash) this.hull.pop()
    this.hull.push({ left: ngramLeft, symbol: rightSymbol, hash })
    this.increment()
    return true
  }

  /** The next token that passes the cutoff filter, or null. */
  next(): Token | null {
    for (;;) {
      while (this.result.length <= this.iter) {
        this.result = []
        this.iter = 0
        if (!this.consume()) return null
      }
      const token = this.result[this.iter++] as Token
      if (this.cutoff !== undefined && this.cutoff > token.symbols) continue
      return token
    }
  }
}

const isInteger = (t: CHType) => /^(U?Int(8|16|32|64|128|256))$/.test(bare(t).base)

/** getUInt() on the option columns: signed values are read as their 64-bit two's complement. */
const asUInt = (v: unknown) => Number(BigInt.asUintN(64, BigInt(Math.trunc(toNumber(v)))))

function sparseFunction(name: string, utf8: boolean, hashes: boolean): ScalarDef {
  const checkVersion = (env?: Env) => {
    if (env && Number.parseInt(env.version, 10) < 25) throw new CHError(46, `Function with name \`${name}\` does not exist`)
  }

  const options = (a: Arg[]): [number, number, number | undefined] => {
    const label = ['min_ngram_length', 'max_ngram_length', 'min_cutoff_length']
    for (let i = 1; i < a.length; i++) {
      const arg = a[i] as Arg
      if (!isInteger(arg.type))
        throw new CHError(
          43,
          `A value of illegal type was provided as ${i + 1}${i === 1 ? 'st' : i === 2 ? 'nd' : 'rd'} argument '${label[i - 1]}' to function '${name}'. Expected: const Number, got: ${bare(arg.type).base}`
        )
      if (!arg.konst)
        throw new CHError(
          44,
          `A value of illegal type was provided as ${i + 1}${i === 1 ? 'st' : i === 2 ? 'nd' : 'rd'} argument '${label[i - 1]}' to function '${name}'. Expected: const Number, got: ${bare(arg.type).base}`
        )
    }
    let min = 3
    let max = 100
    let cutoff: number | undefined
    if (a.length >= 2) min = asUInt((a[1] as Arg).value)
    if (min < 3) throw new CHError(36, "Argument 'min_ngram_length' must be greater or equal to 3")
    if (a.length >= 3) max = asUInt((a[2] as Arg).value)
    if (max < min) throw new CHError(36, "Argument 'max_ngram_length' must be greater or equal to 'min_ngram_length'")
    if (a.length === 4) cutoff = asUInt((a[3] as Arg).value)
    if (cutoff !== undefined && cutoff < min) throw new CHError(36, "Argument 'min_cutoff_length' must be greater or equal to 'min_ngram_length'")
    if (cutoff !== undefined && cutoff > max) throw new CHError(36, "Argument 'min_cutoff_length' must be less or equal to 'max_ngram_length'")
    return [min, max, cutoff]
  }

  return {
    args: [1, 4],
    ret: (a, env) => {
      checkVersion(env)
      if (!a.length) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 0, should be 1 to 4`)
      const first = a[0] as Arg
      if (bare(first.type).base !== 'String')
        throw new CHError(43, `A value of illegal type was provided as 1st argument 's' to function '${name}'. Expected: String, got: ${bare(first.type).base}`)
      options(a)
      return hashes ? { base: 'Array', args: [U32] } : { base: 'Array', args: [S] }
    },
    run: (v, a) => {
      const data = enc.encode(String(v[0] ?? ''))
      const [min, max, cutoff] = options(a)
      const grams = new SparseGrams(data, utf8, min, max, cutoff)
      const out: (string | number)[] = []
      for (let t = grams.next(); t; t = grams.next()) {
        const bytes = data.subarray(t.left, t.right)
        out.push(hashes ? weakHash32(bytes) : dec.decode(bytes))
      }
      return out
    },
  }
}

export const SPARSE_GRAMS_FUNCTIONS: Record<string, ScalarDef> = {
  sparseGrams: sparseFunction('sparseGrams', false, false),
  sparseGramsUTF8: sparseFunction('sparseGramsUTF8', true, false),
  sparseGramsHashes: sparseFunction('sparseGramsHashes', false, true),
  sparseGramsHashesUTF8: sparseFunction('sparseGramsHashesUTF8', true, true),
}
