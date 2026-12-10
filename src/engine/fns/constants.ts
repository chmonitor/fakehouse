// Functions that take no arguments or return constants: e, pi, emptyArray*, defaultProfiles, ....
// Import values only from ../../types and ../values; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { bare, type CHType, inner, makeNullable, T, tupleElements } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { valueText } from '../text'

/** A function that takes no arguments and always returns `value`. */
const nullary = (type: string, value: unknown, since = 0): ScalarDef => {
  const t = T(type)
  return {
    ret: () => t,
    // Version and argument checks are in run: ret cannot see the server version, and older servers answer "unknown function".
    run: (v, _a, _r, env) => {
      if (Number.parseInt(env.version) < since) throw new CHError(46, 'Function with name does not exist')
      if (v.length) throw new CHError(42, `Number of arguments for function doesn't match: passed ${v.length}, should be 0`)
      return value
    },
  }
}

/** Bytes in memory (byteSize) or in the native block (blockSerializedSize): strings differ, the rest is shared. */
function sizeOf(v: unknown, t: CHType, mode: number): number {
  const b = t.base === 'LowCardinality' ? inner(t) : t
  if (b.base === 'Nullable') return 1 + (v === null ? (inner(b).base === 'Nothing' ? +(mode === 2) : 0) : sizeOf(v, inner(b), mode))
  const n = b.base
  if (n === 'String') {
    const block = mode === 2
    const len = new TextEncoder().encode(v as string).length
    return len + (block ? (len < 128 ? 1 : len < 16384 ? 2 : 3) : mode ? 9 : 8)
  }
  if (n === 'Array') return 8 + (v as unknown[]).reduce((s: number, x) => s + sizeOf(x, inner(b), mode), 0)
  if (n === 'Map')
    return 8 + [...(v as Map<unknown, unknown>)].reduce((s, [k, x]) => s + sizeOf(k, b.args[0] as CHType, mode) + sizeOf(x, b.args[1] as CHType, mode), 0)
  if (n === 'Tuple') return tupleElements(b).reduce((s, e, i) => s + sizeOf((v as unknown[])[i], e.type, mode), 0)
  if (n === 'Nothing') return +(mode === 2)
  if (n === 'FixedString') return Number((b.args[0] as { lit: string }).lit)
  const m = /(\d+)$/.exec(n)
  const bits = m ? Number(m[1]) : 0
  if (n === 'Date') return 2
  if (n === 'Date32' || n === 'DateTime' || n === 'IPv4') return 4
  if (n === 'DateTime64') return 8
  if (n === 'UUID' || n === 'IPv6') return 16
  if (n === 'Bool') return 1
  if (n.startsWith('Enum')) return bits === 16 ? 2 : 1
  if (n.startsWith('Decimal')) {
    const p = n === 'Decimal' ? Number((b.args[0] as { lit: string }).lit) : { 32: 9, 64: 18, 128: 38, 256: 76 }[bits as 32] || 0
    return p <= 9 ? 4 : p <= 18 ? 8 : p <= 38 ? 16 : 32
  }
  return (bits || 64) / 8
}

// Strings carry a terminator in memory before 25.8.
const sizeFn = (block: boolean): ScalarDef => ({
  ret: () => T('UInt64'),
  run: (v, a, _r, env) => {
    const mode = block ? 2 : Number.parseInt(env.version, 10) < 25 ? 1 : 0
    return v.reduce((s: number, x, i) => s + sizeOf(x, (a[i] as Arg).type, mode), 0)
  },
  nulls: 'skip',
})

/** Rows are padded with NULL up to the longest array, so every tuple element is Nullable. */
// Added in 25.8. Rows are padded with NULL up to the longest array, so every tuple element is Nullable.
const arrayZipUnaligned: ScalarDef = {
  ret: (a) =>
    a.length
      ? { base: 'Array', args: [{ base: 'Tuple', args: a.map((x) => (bare(x.type).base === 'Array' ? makeNullable(inner(bare(x.type))) : x.type)) }] }
      : T('Array(Tuple())'),
  run: (v, _a, _r, env) => {
    if (Number.parseInt(env.version, 10) < 25) throw new CHError(46, 'Function with name arrayZipUnaligned does not exist')
    if (v.some((x) => !Array.isArray(x))) throw new CHError(43, 'Illegal type of argument of function arrayZipUnaligned')
    const arrays = v as unknown[][]
    return Array.from({ length: Math.max(0, ...arrays.map((x) => x.length)) }, (_, i) => arrays.map((x) => x[i] ?? null))
  },
}

export const CONSTANTS_FUNCTIONS: Record<string, ScalarDef> = {
  e: nullary('Float64', Math.E),
  pi: nullary('Float64', Math.PI),
  defaultProfiles: nullary('Array(String)', ['default']),
  enabledProfiles: nullary('Array(String)', ['default']),
  authenticatedUser: nullary('String', 'default', 26),
  currentHandler: nullary('String', '', 26),
  shardCount: nullary('UInt32', 0),
  shardNum: nullary('UInt32', 0),
  indexHint: { ret: () => T('UInt8'), run: () => 1, nulls: 'skip' },
  byteSize: sizeFn(false),
  blockSerializedSize: sizeFn(true),
  arrayZipUnaligned,
  concatAssumeInjective: {
    ret: (a) => {
      if (a.length === 1) throw new CHError(35, "Number of arguments for function concatAssumeInjective doesn't match: passed 1, should be at least 2")
      return T('String')
    },
    run: (v, a, _r, env) => {
      if (!v.length && Number.parseInt(env.version, 10) < 24)
        throw new CHError(42, "Number of arguments for function concatAssumeInjective doesn't match: passed 0")
      return v.map((x, i) => (typeof x === 'string' ? x : valueText(x, (a[i] as Arg).type, env.tz))).join('')
    },
    lc: true,
  },
}

for (const t of ['Date', 'DateTime', 'Float32', 'Float64', 'Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'String']) {
  CONSTANTS_FUNCTIONS[`emptyArray${t}`] = nullary(`Array(${t})`, [])
}
