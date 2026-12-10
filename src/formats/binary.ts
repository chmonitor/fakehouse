/** Binary output formats: RowBinary family and Native. Values follow src/engine/values.ts conventions. */

import { CHError } from '../errors'
import { bare, type CHType, decimalScale, defaultValue, enumValues, INT_BITS, inner, isUnsigned, tupleElements, typeToString } from '../types'
import type { Output } from './index'
import type { FormatProfile } from './profile'

/** Growable little-endian byte buffer. */
class Bytes {
  private buf = new Uint8Array(1024)
  private view = new DataView(this.buf.buffer)
  private n = 0

  private reserve(k: number): void {
    if (this.n + k <= this.buf.length) return
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.n + k))
    next.set(this.buf)
    this.buf = next
    this.view = new DataView(next.buffer)
  }
  u8(x: number): void {
    this.reserve(1)
    this.buf[this.n++] = x
  }
  u16(x: number): void {
    this.reserve(2)
    this.view.setUint16(this.n, x, true)
    this.n += 2
  }
  u32(x: number): void {
    this.reserve(4)
    this.view.setUint32(this.n, x, true)
    this.n += 4
  }
  i32(x: number): void {
    this.reserve(4)
    this.view.setInt32(this.n, x, true)
    this.n += 4
  }
  f32(x: number): void {
    this.reserve(4)
    this.view.setFloat32(this.n, x, true)
    this.n += 4
  }
  f64(x: number): void {
    this.reserve(8)
    this.view.setFloat64(this.n, x, true)
    this.n += 8
  }
  /** Unsigned little-endian integer of any width; the value wraps like a C cast. */
  uint(x: bigint, bits: number): void {
    this.reserve(bits / 8)
    let v = BigInt.asUintN(bits, x)
    for (let i = 0; i < bits / 8; i++) {
      this.buf[this.n++] = Number(v & 0xffn)
      v >>= 8n
    }
  }
  varint(x: number): void {
    let v = x
    while (v >= 0x80) {
      this.u8((v % 0x80) | 0x80)
      v = Math.floor(v / 0x80)
    }
    this.u8(v)
  }
  raw(b: Uint8Array): void {
    this.reserve(b.length)
    this.buf.set(b, this.n)
    this.n += b.length
  }
  string(s: string): void {
    const b = encoder.encode(s)
    this.varint(b.length)
    this.raw(b)
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.n)
  }
}

const encoder = new TextEncoder()

type Write = (w: Bytes, v: unknown) => void

const unsupported = (t: CHType) => new CHError(48, `fakehouse cannot write ${typeToString(t)} in a binary format`)

/** Integer value as bigint, clamped to the type's range when the engine only had a double. */
function toBig(v: unknown, bits: number, signed: boolean): bigint {
  if (typeof v === 'bigint') return v
  const n = typeof v === 'boolean' ? Number(v) : Math.trunc(Number(v))
  if (Number.isSafeInteger(n)) return BigInt(n)
  const max = signed ? 2n ** BigInt(bits - 1) - 1n : 2n ** BigInt(bits) - 1n
  const min = signed ? -(2n ** BigInt(bits - 1)) : 0n
  if (!Number.isFinite(n)) return n > 0 ? max : min
  const big = BigInt(n)
  return big > max ? max : big < min ? min : big
}

/** Decimal as its scaled integer: 12.345 at scale 2 is 1235 (rounded). */
function scaled(v: unknown, scale: number): bigint {
  if (typeof v === 'bigint') return v * 10n ** BigInt(scale)
  const n = Number(v)
  if (Math.abs(n) < 1e21) return BigInt(n.toFixed(scale).replace('.', ''))
  return BigInt(Math.round(n)) * 10n ** BigInt(scale)
}

function decimalBits(b: CHType): number {
  const width = ({ Decimal32: 32, Decimal64: 64, Decimal128: 128, Decimal256: 256 } as Record<string, number>)[b.base]
  if (width) return width
  const p = Number((b.args[0] as { lit: string }).lit)
  return p <= 9 ? 32 : p <= 18 ? 64 : p <= 38 ? 128 : 256
}

function uuidBytes(w: Bytes, s: string): void {
  const hex = s.replace(/-/g, '').padStart(32, '0')
  // Two little-endian UInt64 halves, high half first.
  w.uint(BigInt(`0x${hex.slice(0, 16)}`), 64)
  w.uint(BigInt(`0x${hex.slice(16)}`), 64)
}

const ipv4 = (s: string) => s.split('.').reduce((a, p) => a * 256 + Number(p), 0)

function ipv6Bytes(w: Bytes, s: string): void {
  let text = s
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (tail) {
    const n = ipv4(tail[1] as string)
    text = `${text.slice(0, tail.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const [head = '', rest] = text.split('::')
  const a = head ? head.split(':') : []
  const b = rest ? rest.split(':') : []
  const groups = rest === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b]
  for (const g of groups) {
    const x = parseInt(g || '0', 16)
    w.u8(x >> 8)
    w.u8(x & 0xff)
  }
}

/** Writer for one value of a type, as RowBinary lays it out. LowCardinality is transparent. */
function valueWriter(t: CHType): Write {
  const b = bare(t)
  const base = b.base
  if (base in INT_BITS) {
    const bits = INT_BITS[base] as number
    const signed = !isUnsigned(b)
    if (bits === 8) return (w, v) => w.u8(Number(v) & 0xff)
    if (bits === 16) return (w, v) => w.u16(Number(v) & 0xffff)
    if (bits === 32) return signed ? (w, v) => w.i32(Number(v)) : (w, v) => w.u32(Number(v))
    return (w, v) => w.uint(toBig(v, bits, signed), bits)
  }
  switch (base) {
    case 'Float32':
    case 'BFloat16':
      return (w, v) => w.f32(Number(v))
    case 'Float64':
      return (w, v) => w.f64(Number(v))
    case 'Bool':
      return (w, v) => w.u8(v ? 1 : 0)
    case 'String':
      return (w, v) => w.string(String(v))
    case 'FixedString': {
      const n = Number((b.args[0] as { lit: string }).lit)
      return (w, v) => {
        const out = new Uint8Array(n)
        out.set(encoder.encode(String(v)).subarray(0, n))
        w.raw(out)
      }
    }
    case 'Date':
      return (w, v) => w.u16(Number(v))
    case 'Date32':
      return (w, v) => w.i32(Number(v))
    case 'DateTime':
      return (w, v) => w.u32(Math.floor(Number(v)))
    case 'DateTime64': {
      const scale = 10 ** Number((b.args[0] as { lit: string } | undefined)?.lit ?? 3)
      return (w, v) => w.uint(BigInt(Math.round(Number(v) * scale)), 64)
    }
    case 'Decimal':
    case 'Decimal32':
    case 'Decimal64':
    case 'Decimal128':
    case 'Decimal256': {
      const bits = decimalBits(b)
      const scale = decimalScale(b)
      return (w, v) => w.uint(scaled(v, scale), bits)
    }
    case 'UUID':
      return (w, v) => uuidBytes(w, String(v))
    case 'IPv4':
      return (w, v) => w.u32(ipv4(String(v)))
    case 'IPv6':
      return (w, v) => ipv6Bytes(w, String(v))
    case 'Enum8':
    case 'Enum16': {
      const codes = enumValues(b)
      const bits = base === 'Enum8' ? 8 : 16
      return (w, v) => w.uint(BigInt(typeof v === 'number' ? v : (codes.get(String(v)) ?? 0)), bits)
    }
    case 'Nothing':
      return (w) => w.u8(0x30)
    case 'SimpleAggregateFunction':
      return valueWriter(inner(b, 1))
    case 'Array': {
      const el = cellWriter(inner(b))
      return (w, v) => {
        const a = v as unknown[]
        w.varint(a.length)
        for (const x of a) el(w, x)
      }
    }
    case 'Tuple': {
      const els = tupleElements(b).map((e) => cellWriter(e.type))
      return (w, v) => {
        for (let i = 0; i < els.length; i++) (els[i] as Write)(w, (v as unknown[])[i])
      }
    }
    case 'Map': {
      const k = cellWriter(inner(b, 0))
      const x = cellWriter(inner(b, 1))
      return (w, v) => {
        const m = v as Map<unknown, unknown>
        w.varint(m.size)
        for (const [key, val] of m) {
          k(w, key)
          x(w, val)
        }
      }
    }
    default:
      throw unsupported(t)
  }
}

const nullable = (t: CHType) => t.base === 'Nullable' || (t.base === 'LowCardinality' && inner(t).base === 'Nullable')

/** RowBinary writer for a cell: a flag byte first when the type is Nullable. */
function cellWriter(t: CHType): Write {
  const write = valueWriter(nullable(t) ? inner(t.base === 'Nullable' ? t : inner(t)) : t)
  if (!nullable(t)) return write
  return (w, v) => {
    if (v === null || v === undefined) w.u8(1)
    else {
      w.u8(0)
      write(w, v)
    }
  }
}

export function rowBinary(o: Output, names: boolean, types: boolean): Uint8Array {
  const w = new Bytes()
  if (names) {
    w.varint(o.cols.length)
    for (const c of o.cols) w.string(c.name)
    if (types) for (const c of o.cols) w.string(typeToString(c.type))
  }
  const writers = o.cols.map((c) => cellWriter(c.type))
  for (const r of o.rows) for (let i = 0; i < writers.length; i++) (writers[i] as Write)(w, r[i])
  return w.finish()
}

// ---------------------------------------------------------------- Native (column-wise)

/** Keys serialisation version, written once ahead of the data of every LowCardinality column. */
function writePrefix(w: Bytes, t: CHType): void {
  if (t.base === 'LowCardinality') w.uint(1n, 64)
  else if (t.base === 'Nullable' || t.base === 'Array') writePrefix(w, inner(t))
  else if (t.base === 'Tuple') for (const e of tupleElements(t)) writePrefix(w, e.type)
  else if (t.base === 'Map') {
    writePrefix(w, inner(t, 0))
    writePrefix(w, inner(t, 1))
  }
}

const indexKind = (n: number) => (n <= 0x100 ? 0 : n <= 0x10000 ? 1 : n <= 0x100000000 ? 2 : 3)

function writeLowCardinality(w: Bytes, t: CHType, values: unknown[]): void {
  const isNull = inner(t).base === 'Nullable'
  const el = isNull ? inner(inner(t)) : inner(t)
  const dflt = defaultValue(el)
  // Slot 0 holds the default value, or NULL in a nullable column, which reserves slot 1 for the default.
  const keys: unknown[] = isNull ? [dflt, dflt] : [dflt]
  const seen = new Map<unknown, number>()
  if (!isNull) seen.set(dflt, 0)
  const index = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (isNull && (v === null || v === undefined)) {
      index[i] = 0
      continue
    }
    let at = seen.get(v)
    if (at === undefined) {
      at = keys.length
      seen.set(v, at)
      keys.push(v)
    }
    index[i] = at
  }
  const kind = indexKind(keys.length)
  w.uint(BigInt(0x600 | kind), 64)
  w.uint(BigInt(keys.length), 64)
  const put = valueWriter(el)
  for (const k of keys) put(w, k)
  w.uint(BigInt(values.length), 64)
  for (const x of index) w.uint(BigInt(x), 8 << kind)
}

function writeColumn(w: Bytes, t: CHType, values: unknown[]): void {
  switch (t.base) {
    case 'Nullable': {
      const el = inner(t)
      const dflt = defaultValue(el)
      for (const v of values) w.u8(v === null || v === undefined ? 1 : 0)
      writeColumn(
        w,
        el,
        values.map((v) => (v === null || v === undefined ? dflt : v))
      )
      break
    }
    case 'LowCardinality':
      writeLowCardinality(w, t, values)
      break
    case 'Array': {
      const flat: unknown[] = []
      let total = 0
      for (const v of values) {
        total += (v as unknown[]).length
        w.uint(BigInt(total), 64)
        for (const x of v as unknown[]) flat.push(x)
      }
      writeColumn(w, inner(t), flat)
      break
    }
    case 'Map': {
      const keys: unknown[] = []
      const vals: unknown[] = []
      let total = 0
      for (const v of values) {
        const m = v as Map<unknown, unknown>
        total += m.size
        w.uint(BigInt(total), 64)
        for (const [k, x] of m) {
          keys.push(k)
          vals.push(x)
        }
      }
      writeColumn(w, inner(t, 0), keys)
      writeColumn(w, inner(t, 1), vals)
      break
    }
    case 'Tuple': {
      const els = tupleElements(t)
      for (let i = 0; i < els.length; i++)
        writeColumn(
          w,
          (els[i] as { type: CHType }).type,
          values.map((v) => (v as unknown[])[i])
        )
      break
    }
    case 'SimpleAggregateFunction':
      writeColumn(w, inner(t, 1), values)
      break
    default: {
      const put = valueWriter(t)
      for (const v of values) put(w, v)
    }
  }
}

/** Native names DateTime without its time zone; DateTime64 keeps it. */
const nativeTypeName = (t: CHType) => typeToString(t).replace(/DateTime\('[^']*'\)/g, 'DateTime')

/** One block with every row. ClickHouse writes nothing for a result without rows. */
// Protocol revisions from which a Native block carries BlockInfo and a per-column custom serialization flag.
const REVISION_WITH_BLOCK_INFO = 51903
const REVISION_WITH_CUSTOM_SERIALIZATION = 54454

export function native(o: Output, p: FormatProfile): Uint8Array {
  if (!o.rows.length) return new Uint8Array(0)
  const w = new Bytes()
  if (p.nativeRevision >= REVISION_WITH_BLOCK_INFO) {
    // field 1 is_overflows = 0, field 2 bucket_num = -1, end
    for (const b of [1, 0, 2, 0xff, 0xff, 0xff, 0xff, 0]) w.u8(b)
  }
  w.varint(o.cols.length)
  w.varint(o.rows.length)
  o.cols.forEach((c, i) => {
    w.string(c.name)
    w.string(nativeTypeName(c.type))
    if (p.nativeRevision >= REVISION_WITH_CUSTOM_SERIALIZATION) w.u8(0)
    writePrefix(w, c.type)
    writeColumn(
      w,
      c.type,
      o.rows.map((r) => r[i])
    )
  })
  return w.finish()
}
