// Bitmap functions: the set type behind ClickHouse's groupBitmap family.
//
// ClickHouse keeps a bitmap in a RoaringBitmapWithSmallSet: an insertion-ordered
// vector of at most 32 values, or a CRoaring bitmap (containers of arrays,
// bitmaps and runs) once it grows past that. The state serializes as a flag, a
// varint and either the values or the portable roaring bytes; a 64-bit element
// type wraps one roaring map per high 32-bit word. This file reproduces those
// containers, their serialization and the functions that read them.

import { CHError } from '../../errors'
import { bare, type CHType, hasNullable, INT_BITS, inner, isArray, stripNullable, T, typeToString } from '../../types'
import { AggState, stateOf } from '../aggregates'
import type { Arg, ScalarDef } from '../functions'
import { bytesString, stringBytes } from '../text'
import { narrow } from './util'

const U8 = T('UInt8')
const U64 = T('UInt64')
const UINT32_MAX = 0xffffffff
const UINT32_MASK = 0xffffffffn
const UINT64_MAX = (1n << 64n) - 1n
/** CRoaring's array container holds at most this many values; past it a container is a bitmap. */
const ARRAY_MAX = 4096
/** The small-set threshold of RoaringBitmapWithSmallSet. */
const SMALL_MAX = 32

// ---- Byte helpers ----------------------------------------------------------

const varUInt = (n: number): number[] => {
  const out: number[] = []
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0))
    n = Math.floor(n / 128)
  } while (n)
  return out
}

function readVarUInt(bytes: Uint8Array, pos: { i: number }): number {
  let n = 0
  let shift = 1
  while (true) {
    if (pos.i >= bytes.length) throw new CHError(33, 'Cannot read all data')
    const b = bytes[pos.i++] as number
    n += (b & 0x7f) * shift
    if (!(b & 0x80)) return n
    shift *= 128
  }
}

const pushLE = (out: number[], v: bigint, width: number) => {
  for (let i = 0; i < width; i++) out.push(Number((v >> BigInt(8 * i)) & 0xffn))
}

const readLE = (bytes: Uint8Array, pos: { i: number }, width: number): bigint => {
  let v = 0n
  for (let i = 0; i < width; i++) {
    if (pos.i >= bytes.length) throw new CHError(33, 'Cannot read all data')
    v |= BigInt(bytes[pos.i++] as number) << BigInt(8 * i)
  }
  return v
}

const popcount = (x: number): number => {
  let n = x - ((x >>> 1) & 0x55555555)
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333)
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

// ---- Roaring containers ----------------------------------------------------

type Container = { kind: 'array'; values: number[] } | { kind: 'bitmap'; words: Uint32Array } | { kind: 'run'; runs: [number, number][] }

function containerValues(c: Container): number[] {
  if (c.kind === 'array') return c.values
  if (c.kind === 'bitmap') {
    const out: number[] = []
    for (let w = 0; w < c.words.length; w++) {
      let x = c.words[w] as number
      while (x) {
        const bit = 31 - Math.clz32(x & -x)
        out.push(w * 32 + bit)
        x &= x - 1
      }
    }
    return out
  }
  const out: number[] = []
  for (const [start, len] of c.runs) for (let i = 0; i <= len; i++) out.push(start + i)
  return out
}

const containerCard = (c: Container): number =>
  c.kind === 'array' ? c.values.length : c.kind === 'run' ? c.runs.reduce((s, [, l]) => s + l + 1, 0) : c.words.reduce((s, w) => s + popcount(w), 0)

function containerHas(c: Container, v: number): boolean {
  if (c.kind === 'array') return c.values.includes(v)
  if (c.kind === 'bitmap') return ((c.words[v >>> 5] as number) & (1 << (v & 31))) !== 0
  return c.runs.some(([s, l]) => v >= s && v <= s + l)
}

/** A sorted unique value list as CRoaring would hold it before run optimization. */
function makeContainer(values: number[]): Container {
  if (values.length <= ARRAY_MAX) return { kind: 'array', values }
  const words = new Uint32Array(2048)
  for (const v of values) words[v >>> 5] = (words[v >>> 5] as number) | (1 << (v & 31))
  return { kind: 'bitmap', words }
}

const runsOf = (values: number[]): [number, number][] => {
  const runs: [number, number][] = []
  for (const v of values) {
    const last = runs[runs.length - 1]
    if (last && v === last[0] + last[1] + 1) last[1]++
    else runs.push([v, 0])
  }
  return runs
}

/** roaring_bitmap_run_optimize: keep a run container only when it serializes smaller. */
function finalizeContainer(c: Container): Container {
  const values = containerValues(c)
  const runs = runsOf(values)
  const runBytes = 2 + 4 * runs.length
  const plainBytes = values.length <= ARRAY_MAX ? 2 * values.length : 8192
  if (runBytes < plainBytes) return { kind: 'run', runs }
  return makeContainer(values)
}

const containerBytes = (c: Container): number => (c.kind === 'array' ? 2 * c.values.length : c.kind === 'bitmap' ? 8192 : 2 + 4 * c.runs.length)

// ---- RoaringBitmap over 32-bit values --------------------------------------

class Roaring32 {
  readonly chunks = new Map<number, Container>()

  add(value: number): void {
    const key = value >>> 16
    const low = value & 0xffff
    const c = this.chunks.get(key)
    if (!c) {
      this.chunks.set(key, { kind: 'array', values: [low] })
      return
    }
    if (containerHas(c, low)) return
    if (c.kind === 'array') {
      const at = c.values.findIndex((x) => x > low)
      c.values.splice(at < 0 ? c.values.length : at, 0, low)
      if (c.values.length > ARRAY_MAX) this.chunks.set(key, makeContainer(c.values))
    } else if (c.kind === 'bitmap') {
      c.words[low >>> 5] = (c.words[low >>> 5] as number) | (1 << (low & 31))
    } else {
      this.chunks.set(key, makeContainer([...containerValues(c), low].sort((a, b) => a - b)))
    }
  }

  remove(value: number): void {
    const key = value >>> 16
    const low = value & 0xffff
    const c = this.chunks.get(key)
    if (!c || !containerHas(c, low)) return
    if (c.kind === 'array') {
      c.values.splice(c.values.indexOf(low), 1)
      if (!c.values.length) this.chunks.delete(key)
    } else if (c.kind === 'bitmap') {
      c.words[low >>> 5] = (c.words[low >>> 5] as number) & ~(1 << (low & 31))
      if (containerCard(c) === 0) this.chunks.delete(key)
    } else {
      const values = containerValues(c).filter((v) => v !== low)
      if (values.length) this.chunks.set(key, makeContainer(values))
      else this.chunks.delete(key)
    }
  }

  has(value: number): boolean {
    const c = this.chunks.get(value >>> 16)
    return c ? containerHas(c, value & 0xffff) : false
  }

  get cardinality(): number {
    let n = 0
    for (const c of this.chunks.values()) n += containerCard(c)
    return n
  }

  min(): number {
    if (!this.chunks.size) return UINT32_MAX
    const key = Math.min(...this.chunks.keys())
    return key * 65536 + (containerValues(this.chunks.get(key) as Container)[0] as number)
  }

  max(): number {
    if (!this.chunks.size) return 0
    const key = Math.max(...this.chunks.keys())
    const v = containerValues(this.chunks.get(key) as Container)
    return key * 65536 + (v[v.length - 1] as number)
  }

  toArray(): number[] {
    const out: number[] = []
    for (const key of [...this.chunks.keys()].sort((a, b) => a - b))
      for (const v of containerValues(this.chunks.get(key) as Container)) out.push(key * 65536 + v)
    return out
  }

  clone(): Roaring32 {
    const r = new Roaring32()
    for (const [k, c] of this.chunks) r.chunks.set(k, { ...c } as Container)
    return r
  }

  private combine(o: Roaring32, pick: (a: number[], b: number[]) => number[]): Roaring32 {
    const r = new Roaring32()
    for (const [k, c] of this.chunks) {
      const d = o.chunks.get(k)
      if (!d) continue
      const values = pick(containerValues(c), containerValues(d))
      if (values.length) r.chunks.set(k, makeContainer(values))
    }
    return r
  }

  and(o: Roaring32): Roaring32 {
    return this.combine(o, (a, b) => a.filter((v) => b.includes(v)))
  }

  or(o: Roaring32): Roaring32 {
    const r = this.clone()
    for (const v of o.toArray()) r.add(v)
    return r
  }

  xor(o: Roaring32): Roaring32 {
    const r = this.clone()
    for (const v of o.toArray()) {
      if (r.has(v)) r.remove(v)
      else r.add(v)
    }
    return r
  }

  andnot(o: Roaring32): Roaring32 {
    const r = this.clone()
    for (const v of o.toArray()) r.remove(v)
    return r
  }

  /** this is a subset of o. */
  isSubset(o: Roaring32): boolean {
    for (const [k, c] of this.chunks) {
      const d = o.chunks.get(k)
      if (!d) return false
      for (const v of containerValues(c)) if (!containerHas(d, v)) return false
    }
    return true
  }

  intersects(o: Roaring32): boolean {
    for (const [k, c] of this.chunks) {
      const d = o.chunks.get(k)
      if (d && containerValues(c).some((v) => containerHas(d, v))) return true
    }
    return false
  }

  replace(from: number[], to: number[]): void {
    for (let i = 0; i < from.length; i++) {
      const f = from[i] as number
      if (!this.has(f)) continue
      this.remove(f)
      this.add(to[i] as number)
    }
  }

  serializePortable(): number[] {
    const keys = [...this.chunks.keys()].sort((a, b) => a - b)
    const containers = keys.map((k) => finalizeContainer(this.chunks.get(k) as Container))
    const n = containers.length
    const hasRun = containers.some((c) => c.kind === 'run')
    const out: number[] = []
    const u16 = (x: number) => out.push(x & 0xff, (x >>> 8) & 0xff)
    const u32 = (x: number) => out.push(x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff)
    if (hasRun) {
      u32(12347 | ((n - 1) << 16))
      const bits = new Uint8Array(Math.ceil(n / 8))
      containers.forEach((c, i) => {
        if (c.kind === 'run') bits[i >> 3] = (bits[i >> 3] as number) | (1 << (i & 7))
      })
      out.push(...bits)
    } else {
      u32(12346)
      u32(n)
    }
    containers.forEach((c, i) => {
      u16(keys[i] as number)
      u16(containerCard(c) - 1)
    })
    if (!hasRun) {
      let offset = 8 + 8 * n
      for (const c of containers) {
        u32(offset)
        offset += containerBytes(c)
      }
    }
    for (const c of containers) {
      if (c.kind === 'array') for (const v of c.values) u16(v)
      else if (c.kind === 'bitmap') for (const w of c.words) u32(w)
      else {
        u16(c.runs.length)
        for (const [s, l] of c.runs) {
          u16(s)
          u16(l)
        }
      }
    }
    return out
  }

  static deserializePortable(bytes: Uint8Array, pos: { i: number }): Roaring32 {
    const r = new Roaring32()
    const u16 = () => {
      const v = (bytes[pos.i] as number) | ((bytes[pos.i + 1] as number) << 8)
      pos.i += 2
      return v
    }
    const u32 = () => {
      const v =
        ((bytes[pos.i] as number) | ((bytes[pos.i + 1] as number) << 8) | ((bytes[pos.i + 2] as number) << 16) | ((bytes[pos.i + 3] as number) << 24)) >>> 0
      pos.i += 4
      return v
    }
    const cookie = u32()
    let n: number
    let runBits: Uint8Array | null = null
    if ((cookie & 0xffff) === 12347) {
      n = (cookie >>> 16) + 1
      runBits = bytes.subarray(pos.i, pos.i + Math.ceil(n / 8))
      pos.i += Math.ceil(n / 8)
    } else if (cookie === 12346) {
      n = u32()
    } else {
      throw new CHError(33, 'Cannot read all data')
    }
    const keys: number[] = []
    const cards: number[] = []
    for (let i = 0; i < n; i++) {
      keys.push(u16())
      cards.push(u16() + 1)
    }
    if (!runBits) pos.i += 4 * n
    for (let i = 0; i < n; i++) {
      const key = keys[i] as number
      const card = cards[i] as number
      const isRun = runBits ? ((runBits[i >> 3] as number) & (1 << (i & 7))) !== 0 : false
      if (isRun) {
        const runs: [number, number][] = []
        const nr = u16()
        for (let j = 0; j < nr; j++) runs.push([u16(), u16()])
        const values: number[] = []
        for (const [s, l] of runs) for (let x = 0; x <= l; x++) values.push(s + x)
        if (values.length) r.chunks.set(key, makeContainer(values))
      } else if (card <= ARRAY_MAX) {
        const values: number[] = []
        for (let j = 0; j < card; j++) values.push(u16())
        if (values.length) r.chunks.set(key, { kind: 'array', values })
      } else {
        const words = new Uint32Array(2048)
        for (let j = 0; j < 2048; j++) words[j] = u32()
        r.chunks.set(key, { kind: 'bitmap', words })
      }
    }
    return r
  }
}

// ---- RoaringBitmap over 64-bit values (a map of high words) ---------------

class Roaring64 {
  readonly parts = new Map<number, Roaring32>()

  private part(high: number, create: boolean): Roaring32 | undefined {
    let p = this.parts.get(high)
    if (!p && create) {
      p = new Roaring32()
      this.parts.set(high, p)
    }
    return p
  }

  add(v: bigint): void {
    this.part(Number(v >> 32n), true)?.add(Number(v & UINT32_MASK))
  }

  remove(v: bigint): void {
    const high = Number(v >> 32n)
    const p = this.parts.get(high)
    if (!p) return
    p.remove(Number(v & UINT32_MASK))
    if (!p.cardinality) this.parts.delete(high)
  }

  has(v: bigint): boolean {
    return this.parts.get(Number(v >> 32n))?.has(Number(v & UINT32_MASK)) ?? false
  }

  get cardinality(): number {
    let n = 0
    for (const p of this.parts.values()) n += p.cardinality
    return n
  }

  min(): bigint {
    if (!this.parts.size) return UINT64_MAX
    const high = Math.min(...this.parts.keys())
    return (BigInt(high) << 32n) | BigInt((this.parts.get(high) as Roaring32).min())
  }

  max(): bigint {
    if (!this.parts.size) return 0n
    const high = Math.max(...this.parts.keys())
    return (BigInt(high) << 32n) | BigInt((this.parts.get(high) as Roaring32).max())
  }

  toArray(): bigint[] {
    const out: bigint[] = []
    for (const high of [...this.parts.keys()].sort((a, b) => a - b))
      for (const low of (this.parts.get(high) as Roaring32).toArray()) out.push((BigInt(high) << 32n) | BigInt(low))
    return out
  }

  clone(): Roaring64 {
    const r = new Roaring64()
    for (const [k, p] of this.parts) r.parts.set(k, p.clone())
    return r
  }

  private combine(o: Roaring64, op: 'and' | 'or' | 'xor' | 'andnot'): Roaring64 {
    const r = new Roaring64()
    const keys = new Set([...this.parts.keys(), ...o.parts.keys()])
    for (const k of keys) {
      const a = this.parts.get(k)
      const b = o.parts.get(k)
      let p: Roaring32 | undefined
      if (op === 'and') p = a && b ? a.and(b) : undefined
      else if (op === 'or') p = a ? (b ? a.or(b) : a.clone()) : b?.clone()
      else if (op === 'xor') p = a ? (b ? a.xor(b) : a.clone()) : b?.clone()
      else p = a ? (b ? a.andnot(b) : a.clone()) : undefined
      if (p?.cardinality) r.parts.set(k, p)
    }
    return r
  }

  and(o: Roaring64): Roaring64 {
    return this.combine(o, 'and')
  }
  or(o: Roaring64): Roaring64 {
    return this.combine(o, 'or')
  }
  xor(o: Roaring64): Roaring64 {
    return this.combine(o, 'xor')
  }
  andnot(o: Roaring64): Roaring64 {
    return this.combine(o, 'andnot')
  }

  isSubset(o: Roaring64): boolean {
    for (const [k, p] of this.parts) {
      const q = o.parts.get(k)
      if (!q || !p.isSubset(q)) return false
    }
    return true
  }

  intersects(o: Roaring64): boolean {
    for (const [k, p] of this.parts) if (o.parts.get(k)?.intersects(p)) return true
    return false
  }

  replace(from: bigint[], to: bigint[]): void {
    for (let i = 0; i < from.length; i++) {
      const f = from[i] as bigint
      if (!this.has(f)) continue
      this.remove(f)
      this.add(to[i] as bigint)
    }
  }

  serialize(): number[] {
    const out: number[] = []
    const count = BigInt(this.parts.size)
    for (let i = 0; i < 8; i++) out.push(Number((count >> BigInt(8 * i)) & 0xffn))
    for (const high of [...this.parts.keys()].sort((a, b) => a - b)) {
      for (let i = 0; i < 4; i++) out.push((high >>> (8 * i)) & 0xff)
      out.push(...(this.parts.get(high) as Roaring32).serializePortable())
    }
    return out
  }

  static deserialize(bytes: Uint8Array): Roaring64 {
    const r = new Roaring64()
    const pos = { i: 0 }
    let count = 0n
    for (let i = 0; i < 8; i++) count |= BigInt(bytes[pos.i++] as number) << BigInt(8 * i)
    for (let n = 0n; n < count; n++) {
      let high = 0
      for (let i = 0; i < 4; i++) high |= (bytes[pos.i++] as number) << (8 * i)
      r.parts.set(high >>> 0, Roaring32.deserializePortable(bytes, pos))
    }
    return r
  }
}

// ---- Element types ---------------------------------------------------------

const INT_ELEMENT = /^(U?Int(8|16|32|64))$/

/** The storage width in bytes of a bitmap element type, or 0 when it is not a bitmap integer. */
export function bitmapWidth(el: CHType): number {
  const b = stripNullable(bare(el))
  if (!INT_ELEMENT.test(b.base)) return b.base === 'Bool' ? 1 : 0
  const bits = INT_BITS[b.base] as number
  return bits / 8
}

/** Whether the type is one ClickHouse's bitmap functions accept as an element. */
export const isBitmapElement = (el: CHType): boolean => bitmapWidth(el) > 0

const isNativeInt = (t: CHType): boolean => {
  const b = bare(t)
  return !hasNullable(t) && INT_ELEMENT.test(b.base)
}

const toUnsigned = (v: unknown): bigint => BigInt.asUintN(64, typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v))))

/** Whether the element type is signed: the roaring containers sign-extend its values to 32 bits. */
const isSignedElement = (el: CHType): boolean => stripNullable(bare(el)).base.startsWith('Int')

/** An engine value as the unsigned bit pattern a bitmap stores, at the element width. */
function rawOf(v: unknown, el: CHType): bigint {
  const width = bitmapWidth(el) * 8
  const n = typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v)))
  return BigInt.asUintN(width, n)
}

// ---- The small-set / roaring wrapper ---------------------------------------

/**
 * RoaringBitmapWithSmallSet: at most 32 values in insertion order, else a
 * roaring bitmap. The small set keeps the element type's own width, while the
 * roaring containers hold the value widened to 32 bits (sign-extended for the
 * signed types), exactly as CRoaring's add does.
 */
export class BitmapValue {
  private small: bigint[] | null = []
  private rb32: Roaring32 | null = null
  private rb64: Roaring64 | null = null

  constructor(
    readonly width: number,
    readonly signed: boolean
  ) {}

  static build(values: Iterable<unknown>, el: CHType): BitmapValue {
    const bm = new BitmapValue(bitmapWidth(el), isSignedElement(el))
    for (const v of values) if (v !== null && v !== undefined) bm.add(rawOf(v, el))
    return bm
  }

  static fromSerialized(text: string, width: number, signed: boolean): BitmapValue {
    const bytes = stringBytes(text)
    const bm = new BitmapValue(width, signed)
    if (!bytes.length) return bm
    const flag = bytes[0] as number
    const pos = { i: 1 }
    const n = readVarUInt(bytes, pos)
    if (flag === 0) {
      for (let k = 0; k < n; k++) bm.small?.push(readLE(bytes, pos, width))
    } else {
      const payload = bytes.subarray(pos.i, pos.i + n)
      if (width === 8) bm.rb64 = Roaring64.deserialize(payload)
      else bm.rb32 = Roaring32.deserializePortable(payload, { i: 0 })
      bm.small = null
    }
    return bm
  }

  /** A value as the roaring containers hold it: widened to 32 bits (or 64). */
  private extended(v: bigint): bigint {
    if (this.width === 8) return BigInt.asUintN(64, v)
    return this.signed ? BigInt.asUintN(32, BigInt.asIntN(this.width * 8, v)) : BigInt.asUintN(32, v)
  }

  /** A value at the element type's own width. */
  private nativeOf(v: bigint): bigint {
    return BigInt.asUintN(this.width * 8, v)
  }

  /** The element type's value for a stored bit pattern. */
  private toT(v: bigint): number | bigint {
    const n = this.nativeOf(v)
    return narrow(this.signed ? BigInt.asIntN(this.width * 8, n) : n)
  }

  private toLarge(): void {
    if (this.small === null) return
    if (this.width === 8) {
      const rb = new Roaring64()
      for (const v of this.small) rb.add(this.extended(v))
      this.rb64 = rb
    } else {
      const rb = new Roaring32()
      for (const v of this.small) rb.add(Number(this.extended(v)))
      this.rb32 = rb
    }
    this.small = null
  }

  private largeHas(v: bigint): boolean {
    return this.width === 8 ? (this.rb64 as Roaring64).has(v) : (this.rb32 as Roaring32).has(Number(v))
  }

  private largeAdd(v: bigint): void {
    if (this.width === 8) (this.rb64 as Roaring64).add(v)
    else (this.rb32 as Roaring32).add(Number(v))
  }

  private largeRemove(v: bigint): void {
    if (this.width === 8) (this.rb64 as Roaring64).remove(v)
    else (this.rb32 as Roaring32).remove(Number(v))
  }

  /** Membership of a stored value (small: native width; large: widened). */
  private hasStored(v: bigint): boolean {
    return this.small ? this.small.includes(this.nativeOf(v)) : this.largeHas(this.extended(v))
  }

  /** Add a native-width value. */
  add(v: bigint): void {
    const x = this.nativeOf(v)
    if (this.small) {
      if (!this.small.includes(x)) this.small.push(x)
      if (this.small.length > SMALL_MAX) {
        this.toLarge()
        this.largeAdd(this.extended(x))
      }
    } else {
      this.largeAdd(this.extended(x))
    }
  }

  /** bitmapContains: a 32-bit element type compares the query's low 32 bits, a 64-bit one all of it. */
  containsQuery(v: bigint): boolean {
    if (this.small) return this.width === 8 ? this.small.includes(v) : this.small.includes(BigInt.asUintN(32, v))
    return this.largeHas(this.width === 8 ? v : BigInt.asUintN(32, v))
  }

  get cardinality(): number {
    if (this.small) return this.small.length
    return this.width === 8 ? (this.rb64 as Roaring64).cardinality : (this.rb32 as Roaring32).cardinality
  }

  /** The stored values in order: insertion order for the small set, roaring order for a bitmap. */
  private stored(): bigint[] {
    return this.small ? [...this.small] : this.width === 8 ? (this.rb64 as Roaring64).toArray() : (this.rb32 as Roaring32).toArray().map(BigInt)
  }

  toArrayT(): (number | bigint)[] {
    return this.stored().map((v) => this.toT(v))
  }

  min(): bigint {
    if (!this.cardinality) return this.width === 8 ? UINT64_MAX : BigInt(UINT32_MAX)
    const s = this.stored()
    return BigInt.asUintN(
      this.width * 8,
      s.reduce((a, b) => (b < a ? b : a))
    )
  }

  max(): bigint {
    if (!this.cardinality) return 0n
    const s = this.stored()
    return BigInt.asUintN(
      this.width * 8,
      s.reduce((a, b) => (b > a ? b : a))
    )
  }

  private fresh(values: Iterable<bigint>): BitmapValue {
    const r = new BitmapValue(this.width, this.signed)
    for (const v of values) r.add(v)
    return r
  }

  and(o: BitmapValue): BitmapValue {
    if (this.small) return this.fresh(this.small.filter((v) => o.hasStored(v)))
    if (o.small) return this.fresh(o.small.filter((v) => this.hasStored(v)))
    const r = new BitmapValue(this.width, this.signed)
    this.toLargeTo(r)
    if (this.width === 8) r.rb64 = (r.rb64 as Roaring64).and(o.rb64 as Roaring64)
    else r.rb32 = (r.rb32 as Roaring32).and(o.rb32 as Roaring32)
    return r
  }

  or(o: BitmapValue): BitmapValue {
    if (this.small && o.small) {
      const r = new BitmapValue(this.width, this.signed)
      for (const v of [...this.small, ...o.small]) r.add(v)
      return r
    }
    const r = new BitmapValue(this.width, this.signed)
    this.toLargeTo(r)
    if (this.width === 8) r.rb64 = (r.rb64 as Roaring64).or(o.toLarge64())
    else r.rb32 = (r.rb32 as Roaring32).or(o.toLarge32())
    return r
  }

  xor(o: BitmapValue): BitmapValue {
    const r = new BitmapValue(this.width, this.signed)
    this.toLargeTo(r)
    if (this.width === 8) r.rb64 = (r.rb64 as Roaring64).xor(o.toLarge64())
    else r.rb32 = (r.rb32 as Roaring32).xor(o.toLarge32())
    return r
  }

  andnot(o: BitmapValue): BitmapValue {
    if (this.small) return this.fresh(this.small.filter((v) => !o.hasStored(v)))
    const r = new BitmapValue(this.width, this.signed)
    this.toLargeTo(r)
    if (this.width === 8) r.rb64 = (r.rb64 as Roaring64).andnot(o.toLarge64())
    else r.rb32 = (r.rb32 as Roaring32).andnot(o.toLarge32())
    return r
  }

  private toLarge32(): Roaring32 {
    const rb = new Roaring32()
    for (const v of this.stored()) rb.add(Number(this.extended(v)))
    return rb
  }

  private toLarge64(): Roaring64 {
    const rb = new Roaring64()
    for (const v of this.stored()) rb.add(this.extended(v))
    return rb
  }

  /** Copy this into a fresh value as a roaring bitmap (always large). */
  private toLargeTo(r: BitmapValue): void {
    if (this.width === 8) r.rb64 = this.toLarge64()
    else r.rb32 = this.toLarge32()
    r.small = null
  }

  hasAll(o: BitmapValue): boolean {
    return o.stored().every((v) => this.hasStored(v))
  }

  hasAny(o: BitmapValue): boolean {
    return o.stored().some((v) => this.hasStored(v))
  }

  range(start: bigint, end: bigint): BitmapValue {
    return this.fresh(this.stored().filter((v) => this.extended(v) >= start && this.extended(v) < end))
  }

  limit(start: bigint, limit: bigint): BitmapValue {
    const kept = this.stored().filter((v) => this.extended(v) >= start)
    // When the limit does not cut anything away the bitmap is copied as is; otherwise the
    // smallest values are kept, in ascending order (the server's heap select, sorted here).
    if (BigInt(kept.length) <= limit) return this.fresh(kept)
    return this.fresh(
      [...kept]
        .sort((a, b) => {
          const x = this.extended(a)
          const y = this.extended(b)
          return x < y ? -1 : x > y ? 1 : 0
        })
        .slice(0, Number(limit))
    )
  }

  offsetLimit(offset: bigint, limit: bigint): BitmapValue {
    const sorted = [...this.stored()].sort((a, b) => {
      const x = this.extended(a)
      const y = this.extended(b)
      return x < y ? -1 : x > y ? 1 : 0
    })
    return this.fresh(sorted.slice(Number(offset), Number(offset + limit)))
  }

  transform(from: bigint[], to: bigint[]): BitmapValue {
    const r = new BitmapValue(this.width, this.signed)
    this.toLargeTo(r)
    for (let i = 0; i < from.length; i++) {
      const f = r.extended(this.nativeOf(from[i] as bigint))
      if (!r.largeHas(f)) continue
      r.largeRemove(f)
      r.largeAdd(r.extended(this.nativeOf(to[i] as bigint)))
    }
    return r
  }

  serialize(): string {
    const out: number[] = []
    if (this.small) {
      out.push(0, ...varUInt(this.small.length))
      for (const v of this.small) pushLE(out, v, this.width)
    } else {
      out.push(1)
      const payload = this.width === 8 ? (this.rb64 as Roaring64).serialize() : (this.rb32 as Roaring32).serializePortable()
      out.push(...varUInt(payload.length), ...payload)
    }
    return bytesString(Uint8Array.from(out))
  }
}

// ---- Bridge to the engine's aggregate state --------------------------------

/** The serialized state text of a groupBitmap state over these values (a Nullable element type prefixes byte 1). */
export function bitmapStateText(values: unknown[], el: CHType): string {
  const nullable = hasNullable(el)
  const bm = BitmapValue.build(
    values.filter((v) => v !== null && v !== undefined),
    stripNullable(el)
  )
  return (nullable ? '\u0001' : '') + bm.serialize()
}

/** bitmapBuild's state text: no Nullable wrapper, the array's element type is already checked. */
export function bitmapBuildText(values: unknown[], el: CHType): string {
  return BitmapValue.build(values, el).serialize()
}

function readBitmap(v: unknown, el: CHType): BitmapValue {
  const width = bitmapWidth(el)
  if (v instanceof AggState) {
    let text = v.text
    if (hasNullable(el) && text.startsWith('\u0001')) text = text.slice(1)
    if (text) return BitmapValue.fromSerialized(text, width, isSignedElement(el))
    return BitmapValue.build(
      v.rows.map((row) => row[0]),
      stripNullable(el)
    )
  }
  throw new CHError(43, 'Illegal type of argument of bitmap function')
}

function writeBitmap(bm: BitmapValue): AggState {
  const rows = bm.toArrayT().map((value) => [value])
  return new AggState(rows, bm.serialize())
}

// ---- Scalar functions ------------------------------------------------------

const arity = (a: Arg[], fn: string, n: number): void => {
  if (a.length !== n) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}, should be ${n}`)
}

/** The element type of a bitmap argument, rejecting anything that is not AggregateFunction(groupBitmap, int). */
function bitmapElement(t: CHType, fn: string, which = 'First'): CHType {
  const st = stateOf(bare(t))
  if (!st || st.name !== 'groupBitmap') throw new CHError(43, `${which} argument for function ${fn} must be a bitmap but it has type ${typeToString(t)}`)
  const el = st.args[0]
  if (!el || !isNativeInt(el))
    throw new CHError(43, `${which} argument for function ${fn} must be a bitmap of an integer but it is a bitmap of ${el ? typeToString(el) : 'nothing'}`)
  return el
}

function pairElement(a: Arg[], fn: string): CHType {
  const t0 = bitmapElement((a[0] as Arg).type, fn)
  const t1 = bitmapElement((a[1] as Arg).type, fn, 'Second')
  if (typeToString(t0) !== typeToString(t1))
    throw new CHError(43, `The nested type in bitmaps must be the same, but one is ${typeToString(t0)}, and the other is ${typeToString(t1)}`)
  return t0
}

const elementOf = (t: CHType): CHType => stripNullable(bare((stateOf(bare(t)) as NonNullable<ReturnType<typeof stateOf>>).args[0] as CHType))

function binaryBitmap(name: string, op: 'and' | 'or' | 'xor' | 'andnot'): ScalarDef {
  return {
    args: [2, 2],
    ret: (a) => {
      arity(a, name, 2)
      pairElement(a, name)
      return a[0]?.type as CHType
    },
    run: (v, a) => {
      const el = elementOf((a[0] as Arg).type)
      return writeBitmap(readBitmap(v[0], el)[op](readBitmap(v[1], el)))
    },
  }
}

function binaryCardinality(name: string, op: 'and' | 'or' | 'xor' | 'andnot' | 'hasAll' | 'hasAny'): ScalarDef {
  const bitmap = op === 'hasAll' || op === 'hasAny'
  return {
    args: [2, 2],
    ret: (a) => {
      arity(a, name, 2)
      pairElement(a, name)
      return bitmap ? U8 : U64
    },
    run: (v, a) => {
      const el = elementOf((a[0] as Arg).type)
      const x = readBitmap(v[0], el)
      const y = readBitmap(v[1], el)
      if (op === 'hasAll') return x.hasAll(y) ? 1 : 0
      if (op === 'hasAny') return x.hasAny(y) ? 1 : 0
      const r = x[op](y)
      return narrow(BigInt(r.cardinality))
    },
  }
}

function selfCardinality(name: string, pick: (bm: BitmapValue) => bigint): ScalarDef {
  return {
    args: [1, 1],
    ret: (a) => {
      arity(a, name, 1)
      bitmapElement((a[0] as Arg).type, name)
      return U64
    },
    run: (v, a) => narrow(pick(readBitmap(v[0], elementOf((a[0] as Arg).type)))),
  }
}

function subset(name: string, apply: (bm: BitmapValue, x: bigint, y: bigint) => BitmapValue): ScalarDef {
  return {
    args: [3, 3],
    ret: (a) => {
      arity(a, name, 3)
      const el = bitmapElement((a[0] as Arg).type, name)
      for (let i = 1; i <= 2; i++) {
        const t = (a[i] as Arg).type
        if (!/^(UInt8|UInt16|UInt32|UInt64)$/.test(stripNullable(bare(t)).base))
          throw new CHError(
            43,
            `The second and third arguments for function ${name} must be one of [UInt8, UInt16, UInt32, UInt64] but one of them has type ${typeToString(t)}`
          )
      }
      return { base: 'AggregateFunction', args: [{ lit: 'groupBitmap' }, el] }
    },
    run: (v, a) => {
      const el = elementOf((a[0] as Arg).type)
      const bm = readBitmap(v[0], el)
      return writeBitmap(apply(bm, toUnsigned(v[1]), toUnsigned(v[2])))
    },
  }
}

export const BITMAP_FUNCTIONS: Record<string, ScalarDef> = {
  bitmapToArray: {
    args: [1, 1],
    ret: (a) => {
      arity(a, 'bitmapToArray', 1)
      const el = bitmapElement((a[0] as Arg).type, 'bitmapToArray')
      return { base: 'Array', args: [el] }
    },
    run: (v, a) => {
      const el = elementOf((a[0] as Arg).type)
      return readBitmap(v[0], el).toArrayT()
    },
  },
  bitmapCardinality: selfCardinality('bitmapCardinality', (bm) => BigInt(bm.cardinality)),
  bitmapMin: selfCardinality('bitmapMin', (bm) => bm.min()),
  bitmapMax: selfCardinality('bitmapMax', (bm) => bm.max()),
  bitmapContains: {
    args: [2, 2],
    ret: (a) => {
      arity(a, 'bitmapContains', 2)
      bitmapElement((a[0] as Arg).type, 'bitmapContains')
      if (!isNativeInt((a[1] as Arg).type))
        throw new CHError(43, `Second argument for function bitmapContains must be an native integer type but it has type ${typeToString((a[1] as Arg).type)}`)
      return U8
    },
    run: (v, a) => (readBitmap(v[0], elementOf((a[0] as Arg).type)).containsQuery(toUnsigned(v[1])) ? 1 : 0),
  },
  bitmapAnd: binaryBitmap('bitmapAnd', 'and'),
  bitmapOr: binaryBitmap('bitmapOr', 'or'),
  bitmapXor: binaryBitmap('bitmapXor', 'xor'),
  bitmapAndnot: binaryBitmap('bitmapAndnot', 'andnot'),
  bitmapAndCardinality: binaryCardinality('bitmapAndCardinality', 'and'),
  bitmapOrCardinality: binaryCardinality('bitmapOrCardinality', 'or'),
  bitmapXorCardinality: binaryCardinality('bitmapXorCardinality', 'xor'),
  bitmapAndnotCardinality: binaryCardinality('bitmapAndnotCardinality', 'andnot'),
  bitmapHasAll: binaryCardinality('bitmapHasAll', 'hasAll'),
  bitmapHasAny: binaryCardinality('bitmapHasAny', 'hasAny'),
  bitmapSubsetInRange: subset('bitmapSubsetInRange', (bm, x, y) => bm.range(x, y)),
  bitmapSubsetLimit: subset('bitmapSubsetLimit', (bm, x, y) => bm.limit(x, y)),
  subBitmap: subset('subBitmap', (bm, x, y) => bm.offsetLimit(x, y)),
  bitmapTransform: {
    args: [3, 3],
    ret: (a) => {
      arity(a, 'bitmapTransform', 3)
      const el = bitmapElement((a[0] as Arg).type, 'bitmapTransform')
      for (let i = 1; i <= 2; i++) {
        const t = bare((a[i] as Arg).type)
        if (!isArray(t) || !/^(UInt8|UInt16|UInt32|UInt64)$/.test(stripNullable(inner(t)).base))
          throw new CHError(
            43,
            `The second and third arguments for function bitmapTransform must be an one of [Array(UInt8), Array(UInt16), Array(UInt32), Array(UInt64)] but one of them has type ${typeToString((a[i] as Arg).type)}`
          )
      }
      return { base: 'AggregateFunction', args: [{ lit: 'groupBitmap' }, el] }
    },
    run: (v, a) => {
      const el = elementOf((a[0] as Arg).type)
      const from = (v[1] as unknown[]).map(toUnsigned)
      const to = (v[2] as unknown[]).map(toUnsigned)
      if (from.length !== to.length) throw new CHError(36, 'From array size and to array size mismatch')
      return writeBitmap(readBitmap(v[0], el).transform(from, to))
    },
  },
}
