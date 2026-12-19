/**
 * ClickHouse data types: parse, print (exactly as ClickHouse prints them in
 * `meta`), classify, default values, and the common-supertype rule.
 */

export type TypeArg = CHType | { lit: string } | { field: string; type: CHType }

export interface CHType {
  base: string
  args: TypeArg[]
  /** A named alias over `base` (Ring, LineString): what the server prints. */
  name?: string
}

const isType = (a: TypeArg): a is CHType => 'base' in a
const asType = (a: TypeArg): CHType => (isType(a) ? a : 'type' in a ? a.type : T('String'))

/** Tuple element names the server prints backticked (probed on 26.10: Tuple(`values` UInt8, ...)). */
const RESERVED_FIELD = new Set('values select from table all distinct'.split(' '))
let quoteReservedFields = false
/** 26.x backticks a keyword tuple element name (Tuple(keys String, `values` UInt8)); older versions do not. */
export const setTypeFieldQuoting = (on: boolean): void => {
  quoteReservedFields = on
}
const fieldText = (n: string) => (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) || (quoteReservedFields && RESERVED_FIELD.has(n.toLowerCase())) ? `\`${n}\`` : n)

export function typeToString(t: CHType): string {
  if (t.name) return t.name
  if (!t.args.length) return t.base === 'Tuple' ? 'Tuple()' : t.base
  const args = t.args.map((a) => (isType(a) ? typeToString(a) : 'lit' in a ? a.lit : `${fieldText(a.field)} ${typeToString(a.type)}`))
  return `${t.base}(${args.join(', ')})`
}

const cache = new Map<string, CHType>()

/** Parse a type string such as `Array(LowCardinality(Nullable(String)))`. */
export function parseType(text: string): CHType {
  const hit = cache.get(text)
  if (hit) return hit
  let i = 0
  const s = text
  const ws = () => {
    while (i < s.length && /\s/.test(s[i] as string)) i++
  }
  const literal = (): string => {
    const start = i
    let depth = 0
    let q: string | null = null
    for (; i < s.length; i++) {
      const c = s[i] as string
      if (q) {
        if (c === '\\') i++
        else if (c === q) q = null
        continue
      }
      if (c === "'" || c === '"' || c === '`') q = c
      else if (c === '(') depth++
      else if (c === ')') {
        if (depth === 0) break
        depth--
      } else if (c === ',' && depth === 0) break
    }
    return s.slice(start, i).trim()
  }
  const parse = (): CHType => {
    ws()
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i))
    if (!m) throw new Error(`bad type: ${text}`)
    i += m[0].length
    const base = m[0]
    ws()
    const args: TypeArg[] = []
    if (s[i] === '(') {
      i++
      ws()
      while (s[i] !== ')') {
        if (i >= s.length) throw new Error(`bad type: ${text}`)
        ws()
        if (/^(Array|Nullable|LowCardinality|Map|Tuple|Nested|Variant|SimpleAggregateFunction)$/.test(base)) {
          if (base === 'SimpleAggregateFunction' && args.length === 0) args.push({ lit: literal() })
          else {
            // Named tuple element: `name Type`.
            const named = /^([A-Za-z_][A-Za-z0-9_]*)\s+(?=[A-Z])/.exec(s.slice(i))
            if ((base === 'Tuple' || base === 'Nested') && named) {
              i += named[0].length
              args.push({ field: named[1] as string, type: parse() })
            } else args.push(parse())
          }
        } else args.push({ lit: literal() })
        ws()
        if (s[i] === ',') i++
        ws()
      }
      i++
    }
    return canonType(base, args)
  }
  const t = parse()
  cache.set(text, t)
  return t
}

/** SQL-style type names, and DecimalNN(S), as ClickHouse resolves them. */
const TYPE_ALIASES: Record<string, string> = {
  INT: 'Int32',
  INTEGER: 'Int32',
  TINYINT: 'Int8',
  SMALLINT: 'Int16',
  BIGINT: 'Int64',
  FLOAT: 'Float32',
  REAL: 'Float32',
  DOUBLE: 'Float64',
  TEXT: 'String',
  VARCHAR: 'String',
  CHAR: 'String',
  BOOLEAN: 'Bool',
}
const DECIMAL_PRECISION: Record<string, string> = { Decimal32: '9', Decimal64: '18', Decimal128: '38', Decimal256: '76' }

function canonType(base: string, args: TypeArg[]): CHType {
  const alias = TYPE_ALIASES[base.toUpperCase()]
  if (alias) return { base: alias, args: [] }
  // DateTime64's precision defaults to 3, and the type always prints with it.
  if ((base === 'DateTime64' || base === 'Time64') && args.length === 0) return { base, args: [{ lit: '3' }] }
  const p = DECIMAL_PRECISION[base]
  if (p) return { base: 'Decimal', args: [{ lit: p }, args[0] ?? { lit: '0' }] }
  // Enum prints by value: Enum8/16 with `'a' = 1`, and a bare Enum picks its width and numbers names 1, 2, ...
  if (base === 'Enum' || /^Enum(8|16)$/.test(base)) {
    const pairs = args.map((a, i) => {
      if (!('lit' in a)) return null
      const m = /^('(?:[^'\\]|\\.)*')\s*(?:=\s*(-?\d+))?$/.exec(a.lit.trim())
      return m ? { name: m[1] as string, value: m[2] === undefined ? i + 1 : Number(m[2]) } : null
    })
    if (pairs.every((p) => p !== null)) {
      const list = (pairs as { name: string; value: number }[]).sort((x, y) => x.value - y.value)
      const wide = base === 'Enum16' || (base === 'Enum' && list.some((p) => p.value < -128 || p.value > 127))
      return { base: wide ? 'Enum16' : 'Enum8', args: list.map((p) => ({ lit: `${p.name} = ${p.value}` })) }
    }
    return { base, args }
  }
  if (base.toUpperCase() === 'DECIMAL') return { base: 'Decimal', args: [args[0] ?? { lit: '10' }, args[1] ?? { lit: '0' }] }
  // Variant alternatives are kept sorted by type name: the server prints and describes them that way.
  if (base === 'Variant' && args.length > 1)
    return {
      base,
      args: [...args].sort((x, y) => typeToString(asType(x)).localeCompare(typeToString(asType(y)))),
    }
  return { base, args }
}

export const T = (text: string): CHType => parseType(text)

export const inner = (t: CHType, n = 0): CHType => {
  const a = t.args[n]
  if (!a) throw new Error(`${typeToString(t)} has no argument ${n}`)
  return isType(a) ? a : 'type' in a ? a.type : T('String')
}

export const tupleElements = (t: CHType): { name?: string; type: CHType }[] =>
  t.args.map((a) => (isType(a) ? { type: a } : 'type' in a ? { name: a.field, type: a.type } : { type: T('String') }))

export const isNullable = (t: CHType) => t.base === 'Nullable'
export const isLowCardinality = (t: CHType) => t.base === 'LowCardinality'

/** Strip LowCardinality and Nullable wrappers, and SimpleAggregateFunction, whose values are those of its type. */
export function bare(t: CHType): CHType {
  let x = t
  while (x.base === 'LowCardinality' || x.base === 'Nullable' || x.base === 'SimpleAggregateFunction') x = inner(x, x.base[0] === 'S' ? 1 : 0)
  return x
}

export const stripLC = (t: CHType): CHType => (t.base === 'LowCardinality' ? inner(t) : t)
export const stripNullable = (t: CHType): CHType => {
  if (t.base === 'Nullable') return inner(t)
  if (t.base === 'LowCardinality' && inner(t).base === 'Nullable') return { base: 'LowCardinality', args: [inner(inner(t))] }
  return t
}
export const hasNullable = (t: CHType): boolean => t.base === 'Nullable' || (t.base === 'LowCardinality' && isNullable(inner(t)))

const CANNOT_BE_NULLABLE = new Set([
  'Array',
  'Tuple',
  'Map',
  'Nullable',
  'LowCardinality',
  'Nothing',
  'Variant',
  'Dynamic',
  'JSON',
  'Object',
  'AggregateFunction',
])

export function canBeNullable(t: CHType): boolean {
  return !CANNOT_BE_NULLABLE.has(t.base)
}

/** Nullable(T), keeping LowCardinality outermost. Types that cannot be Nullable are returned unchanged. */
export function makeNullable(t: CHType): CHType {
  if (t.base === 'Nullable') return t
  if (t.base === 'LowCardinality') {
    const i = inner(t)
    return i.base === 'Nullable' ? t : { base: 'LowCardinality', args: [{ base: 'Nullable', args: [i] }] }
  }
  if (t.base === 'Nothing') return { base: 'Nullable', args: [t] }
  if (!canBeNullable(t)) return t
  return { base: 'Nullable', args: [t] }
}

export const INT_BITS: Record<string, number> = {
  UInt8: 8,
  UInt16: 16,
  UInt32: 32,
  UInt64: 64,
  UInt128: 128,
  UInt256: 256,
  Int8: 8,
  Int16: 16,
  Int32: 32,
  Int64: 64,
  Int128: 128,
  Int256: 256,
}
export const isInt = (t: CHType) => bare(t).base in INT_BITS
export const isUnsigned = (t: CHType) => bare(t).base.startsWith('UInt')
export const isFloat = (t: CHType) => /^(Float32|Float64|BFloat16)$/.test(bare(t).base)
export const isDecimal = (t: CHType) => /^Decimal/.test(bare(t).base)
export const isNumber = (t: CHType) => isInt(t) || isFloat(t) || isDecimal(t) || bare(t).base === 'Bool'
export const isStringType = (t: CHType) => /^(String|FixedString)$/.test(bare(t).base)
export const isDate = (t: CHType) => /^(Date|Date32)$/.test(bare(t).base)
export const isDateTime = (t: CHType) => bare(t).base === 'DateTime'
export const isDateTime64 = (t: CHType) => bare(t).base === 'DateTime64'
export const isTimeLike = (t: CHType) => isDate(t) || isDateTime(t) || isDateTime64(t)
export const isArray = (t: CHType) => bare(t).base === 'Array'
export const isTuple = (t: CHType) => bare(t).base === 'Tuple'
export const isMap = (t: CHType) => bare(t).base === 'Map'
export const isNothing = (t: CHType) => bare(t).base === 'Nothing'

/**
 * A Variant value together with the alternative it was stored as. The raw value
 * alone is ambiguous (a Date and a UInt32 are both numbers), so array() tags each
 * element when it builds a Variant.
 */
export class VariantValue {
  constructor(
    readonly value: unknown,
    readonly type: CHType
  ) {}
  toString(): string {
    return String(this.value)
  }
  toJSON(): unknown {
    return this.value
  }
}

/** The alternatives of a Variant type, in their stored (sorted) order. */
export const variantAlternatives = (t: CHType): CHType[] => (bare(t).args ?? []).map(asType)

/**
 * The Variant alternative a JSON-ish value belongs to. The server picks a matching
 * alternative family rather than the first convertible one: 42 into
 * Variant(String, UInt32) stays UInt32, not "42".
 */
export function variantMatch(x: unknown, t: CHType): CHType | undefined {
  const alts = variantAlternatives(t)
  if (x instanceof VariantValue) return alts.find((a) => typeToString(a) === typeToString(x.type)) ?? x.type
  const find = (p: (a: CHType) => boolean) => alts.find((a) => p(bare(a)))
  if (typeof x === 'string') return find(isStringType)
  if (typeof x === 'boolean') return find((a) => a.base === 'Bool')
  if (typeof x === 'number') {
    if (Number.isInteger(x)) return find(isInt) ?? find((a) => a.base === 'Bool') ?? find(isFloat)
    return find(isFloat) ?? find(isInt)
  }
  if (Array.isArray(x)) return find(isArray) ?? find(isTuple)
  if (x && typeof x === 'object') return find(isMap) ?? find(isTuple)
  return undefined
}

export function intType(signed: boolean, bits: number): CHType {
  return T(`${signed ? 'Int' : 'UInt'}${Math.min(Math.max(bits, 8), 256)}`)
}

export function decimalScale(t: CHType): number {
  const b = bare(t)
  if (b.base === 'Decimal') return Number((b.args[1] as { lit: string })?.lit ?? 0)
  return Number((b.args[0] as { lit: string })?.lit ?? 0)
}

export function dt64Precision(t: CHType): number {
  return Number((bare(t).args[0] as { lit: string } | undefined)?.lit ?? 3)
}

export function time64Scale(t: CHType): number {
  return Number((bare(t).args[0] as { lit: string } | undefined)?.lit ?? 3)
}

export function typeTimezone(t: CHType): string | undefined {
  const b = bare(t)
  const a = b.base === 'DateTime' ? b.args[0] : b.base === 'DateTime64' ? b.args[1] : undefined
  if (!a || !('lit' in a)) return undefined
  return a.lit.replace(/^'|'$/g, '')
}

/** Default value of a type (what JOINs and WITH FILL put in empty cells). */
export function defaultValue(t: CHType): unknown {
  const b = t.base === 'LowCardinality' ? inner(t) : t
  switch (b.base) {
    case 'Nullable':
    case 'Nothing':
      return null
    case 'String':
    case 'FixedString':
      return ''
    case 'UUID':
      return '00000000-0000-0000-0000-000000000000'
    case 'IPv4':
      return '0.0.0.0'
    case 'IPv6':
      return '::'
    case 'Bool':
      return false
    case 'Array':
      return []
    case 'Tuple':
      return tupleElements(b).map((e) => defaultValue(e.type))
    case 'Map':
      return new Map()
    case 'Enum8':
    case 'Enum16': {
      const first = (b.args[0] as { lit: string } | undefined)?.lit ?? "''"
      return /^'((?:[^'\\]|\\.)*)'/.exec(first)?.[1] ?? ''
    }
    default:
      return 0
  }
}

/** Does the type contain an integer wider than 64 bits (an explicit Int128/Int256)? */
export function hasWideInt(t: CHType): boolean {
  const b = bare(t)
  if (isInt(b) && (INT_BITS[b.base] ?? 64) > 64) return true
  return b.args.some((a) => 'base' in a && hasWideInt(a))
}

/** Does the type contain a 128-bit integer component? */
export function hasInt128(t: CHType): boolean {
  const b = bare(t)
  if (isInt(b) && INT_BITS[b.base] === 128) return true
  return b.args.some((a) => 'base' in a && hasInt128(a))
}

/** A literal container narrows a 128/256-bit integer type when every value fits in 64 bits. */
export function narrowWide(t: CHType, values: unknown[]): CHType {
  const b = bare(t)
  // Only a 128-bit type narrows: an explicit Int256 stays Int256 even when the values are small.
  if (b.base === 'Int128') {
    const nums: bigint[] = []
    const ok = values.every((v) => {
      if (typeof v === 'bigint') return Boolean(nums.push(v))
      if (typeof v === 'number' && Number.isInteger(v)) return Boolean(nums.push(BigInt(v)))
      return v === null || v === undefined
    })
    if (!ok || !nums.length) return t
    const min = nums.reduce((x, y) => (x < y ? x : y))
    const max = nums.reduce((x, y) => (x > y ? x : y))
    if (min >= -9223372036854775808n && max <= 9223372036854775807n) return T('Int64')
    if (min >= 0n && max <= 18446744073709551615n) return T('UInt64')
    return t
  }
  if (b.base === 'Array')
    return {
      base: 'Array',
      args: [
        narrowWide(
          inner(b),
          values.flatMap((v) => (Array.isArray(v) ? v : []))
        ),
      ],
    }
  if (b.base === 'Tuple')
    return {
      base: 'Tuple',
      args: tupleElements(b).map((e, i) => {
        const narrowed = narrowWide(
          e.type,
          values.map((v) => (Array.isArray(v) ? v[i] : v))
        )
        return e.name ? { field: e.name, type: narrowed } : narrowed
      }),
    }
  if (b.base === 'Map') {
    const ks: unknown[] = []
    const vs: unknown[] = []
    for (const v of values)
      if (v instanceof Map)
        for (const [k, x] of v) {
          ks.push(k)
          vs.push(x)
        }
    return { base: 'Map', args: [narrowWide(inner(b, 0), ks), narrowWide(inner(b, 1), vs)] }
  }
  return t
}

/** Smallest integer type holding a literal, as ClickHouse types number literals. */
export function literalIntType(v: number | bigint): CHType {
  const n = typeof v === 'bigint' ? v : BigInt(v)
  if (n >= 0n) {
    if (n < 256n) return T('UInt8')
    if (n < 65536n) return T('UInt16')
    if (n < 4294967296n) return T('UInt32')
    if (n < 18446744073709551616n) return T('UInt64')
    return T('UInt128')
  }
  if (n >= -128n) return T('Int8')
  if (n >= -32768n) return T('Int16')
  if (n >= -2147483648n) return T('Int32')
  return T('Int64')
}

/** Whether an integer literal stays an integer: the server types anything outside Int64..UInt64 as Float64. */
export function fitsLiteralInt(v: number | bigint): boolean {
  const n = typeof v === 'bigint' ? v : BigInt(v)
  return n >= -9223372036854775808n && n <= 18446744073709551615n
}

function numericSupertype(types: CHType[]): CHType | null {
  if (!types.every((t) => isInt(t) || isFloat(t) || isDecimal(t) || bare(t).base === 'Bool')) return null
  const ts = types.map((t) => (bare(t).base === 'Bool' ? T('UInt8') : bare(t)))
  if (ts.some(isDecimal)) {
    const decs = ts.filter(isDecimal)
    const scale = Math.max(...decs.map(decimalScale))
    // Decimals alone keep the widest operand's precision; mixed with other numbers they widen to 18/38.
    const prec =
      decs.length === ts.length ? Math.max(...decs.map((t) => Number((t.args[0] as { lit: string }).lit))) : ts.some((t) => /128|256/.test(t.base)) ? 38 : 18
    return T(`Decimal(${prec}, ${scale})`)
  }
  const ints = ts.filter(isInt)
  const signed = ints.some((t) => !isUnsigned(t))
  let bits = 0
  for (const t of ints) {
    const b = INT_BITS[t.base] as number
    // An unsigned type mixed with signed needs the next signed size.
    bits = Math.max(bits, signed && isUnsigned(t) ? b * 2 : b)
  }
  if (ts.some(isFloat)) {
    // A float exactly represents integers up to its mantissa: 24 bits for Float32, 53 for Float64.
    if (bits > 53) return null
    if (bits > 24) return T('Float64')
    if (ts.some((t) => t.base === 'Float64')) return T('Float64')
    // BFloat16 has an 8-bit mantissa; anything wider needs Float32 (or Float64 above).
    if (ts.some((t) => t.base === 'Float32') || bits > 8) return T('Float32')
    return T('BFloat16')
  }
  if (signed && bits > 64 && bits < 128) bits = 128
  return intType(signed, bits)
}

/**
 * The Variant ClickHouse falls back to when there is no common supertype (26.x):
 * the distinct types, sorted by name. NULL needs no alternative of its own.
 */
export function variantOf(types: CHType[]): CHType | null {
  const alts: CHType[] = []
  const seen = new Set<string>()
  const add = (t: CHType) => {
    const key = typeToString(t)
    if (seen.has(key)) return
    seen.add(key)
    alts.push(t)
  }
  for (const t of types) {
    const b = bare(t)
    if (b.base === 'Nothing') continue
    if (b.base === 'Variant') {
      for (const x of b.args) if ('base' in x) add(x)
    } else add(b)
  }
  if (alts.length < 2) return null
  return { base: 'Variant', args: alts.sort((x, y) => (typeToString(x) < typeToString(y) ? -1 : 1)) }
}

/** Common supertype for if/multiIf/UNION/arrays; null when ClickHouse would reject the mix. */
export function supertype(types: CHType[], major = 999): CHType | null {
  const real = types.filter((t) => !isNothing(t))
  // A bare Nothing is the identity of the supertype (supertype(Nothing, String) is String);
  // only an explicit Nullable makes the result nullable.
  const anyNull = types.some((t) => hasNullable(t))
  if (real.length === 0) return types.find((t) => t.base === 'Nullable') ?? types[0] ?? T('Nothing')
  const allLC = real.every(isLowCardinality)
  const strip = real.map((t) => bare(t))
  let out: CHType | null = null
  const first = strip[0] as CHType
  if (strip.every((t) => typeToString(t) === typeToString(first))) out = first
  else if (strip.every((t) => isStringType(t))) out = T('String')
  else if (strip.every((t) => isTimeLike(t))) {
    // The finest DateTime64 wins: DateTime64(3) and DateTime64(6) are DateTime64(6).
    const d64 = strip.filter(isDateTime64)
    if (d64.length) out = d64.reduce((x, y) => (dt64Precision(y) > dt64Precision(x) ? y : x))
    else if (strip.some(isDateTime)) out = strip.find(isDateTime) as CHType
    else out = T('Date')
  } else if (strip.every((t) => t.base === 'Array')) {
    const el = supertype(
      strip.map((t) => inner(t)),
      major
    )
    out = el ? { base: 'Array', args: [el] } : null
  } else if (major >= 24 && strip.every((t) => t.base === 'Map')) {
    const kt = supertype(
      strip.map((t) => inner(t, 0)),
      major
    )
    const vt = supertype(
      strip.map((t) => inner(t, 1)),
      major
    )
    out = kt && vt ? { base: 'Map', args: [kt, vt] } : null
  } else if (strip.every((t) => t.base === 'Tuple') && new Set(strip.map((t) => t.args.length)).size === 1) {
    const els = first.args.map((_, i) =>
      supertype(
        strip.map((t) => tupleElements(t)[i]?.type as CHType),
        major
      )
    )
    out = els.every(Boolean) ? { base: 'Tuple', args: els as CHType[] } : null
  } else out = numericSupertype(strip)
  if (!out) return null
  if (anyNull) out = makeNullable(out)
  if (allLC && (out.base === 'String' || (out.base === 'Nullable' && inner(out).base === 'String'))) return { base: 'LowCardinality', args: [out] }
  return out
}

/**
 * ClickHouse's getMostSubtype: the most specific type every input converts to
 * (arrayIntersect uses it for its element type). Null when the server would
 * throw NO_COMMON_TYPE.
 */
export function mostSubtype(types: CHType[], throwIfNothing = false, force = false): CHType | null {
  const none = (): CHType | null => (throwIfNothing ? null : T('Nothing'))
  if (types.length === 0) return none()
  if (types.length === 1) {
    const only = types[0] as CHType
    if (throwIfNothing && bare(only).base === 'Nothing') return null
    return only
  }
  const first = types[0] as CHType
  if (types.every((t) => typeToString(t) === typeToString(first))) return first
  if (types.some((t) => bare(t).base === 'Nothing')) return none()
  const all = types.map((t) => bare(t))

  if (all.some((t) => t.base === 'Array')) {
    if (!all.every((t) => t.base === 'Array')) return none()
    return {
      base: 'Array',
      args: [
        mostSubtype(
          all.map((t) => inner(t)),
          false,
          force
        ) ?? T('Nothing'),
      ],
    }
  }

  if (all.some((t) => t.base === 'Tuple')) {
    if (!all.every((t) => t.base === 'Tuple') || new Set(all.map((t) => t.args.length)).size !== 1) return none()
    const size = (all[0] as CHType).args.length
    const els: CHType[] = []
    for (let i = 0; i < size; i++) {
      const st = mostSubtype(
        all.map((t) => tupleElements(t)[i]?.type as CHType),
        throwIfNothing,
        force
      )
      if (!st) return null
      els.push(st)
    }
    return { base: 'Tuple', args: els }
  }

  const nullable = types.filter((t) => t.base === 'Nullable')
  if (nullable.length) {
    const nested = types.map((t) => (t.base === 'Nullable' ? inner(t) : t))
    // force: a nullable argument makes the intersection nullable too, even when
    // another one is not (the result column keeps a null map).
    if (nullable.length === types.length || force) return makeNullable(mostSubtype(nested, false, force) ?? T('Nothing'))
    return mostSubtype(nested, throwIfNothing, force)
  }

  if (all.some((t) => isStringType(t))) {
    if (!all.every((t) => isStringType(t))) return none()
    const fixed = all.filter((t) => t.base === 'FixedString')
    if (fixed.length) {
      const width = (fixed[0] as CHType).args[0] as { lit: string }
      if (!fixed.every((t) => (t.args[0] as { lit: string }).lit === width.lit)) return none()
      return T(`FixedString(${width.lit})`)
    }
    return T('String')
  }

  if (all.some((t) => isTimeLike(t))) {
    return all.every((t) => isTimeLike(t)) ? T('Date') : none()
  }

  {
    let allNumbers = true
    let minSigned = 0
    let minUnsigned = 0
    let minMantissa = 0
    const minimize = (cur: number, v: number) => (cur === 0 || v < cur ? v : cur)
    for (const t of all) {
      const bits = INT_BITS[t.base]
      if (bits !== undefined) {
        if (isUnsigned(t)) minUnsigned = minimize(minUnsigned, bits)
        else minSigned = minimize(minSigned, bits)
      } else if (t.base === 'Float32') minMantissa = minimize(minMantissa, 24)
      else if (t.base === 'Float64') minMantissa = minimize(minMantissa, 53)
      else if (t.base === 'BFloat16') minMantissa = minimize(minMantissa, 8)
      else allNumbers = false
    }
    if (minSigned || minUnsigned || minMantissa) {
      if (!allNumbers) return none()
      if (!minSigned && !minUnsigned) return minMantissa <= 8 ? T('BFloat16') : minMantissa <= 24 ? T('Float32') : T('Float64')
      // Signed and unsigned of the same width: the unsigned type is the more specific one.
      if (minUnsigned && (!minSigned || minUnsigned <= minSigned)) return intType(false, minUnsigned)
      return intType(true, minSigned)
    }
  }

  if (all.every((t) => isDecimal(t))) {
    const scale = Math.min(...all.map((t) => decimalScale(t)))
    const prec = Math.min(...all.map((t) => Number((t.args[0] as { lit: string }).lit)))
    return T(`Decimal(${prec}, ${scale})`)
  }

  return none()
}

/** The in-memory size is fully determined by the type (no value-dependent strings or containers). */
export function fixedSizeType(t: CHType): boolean {
  const b = t.base === 'LowCardinality' ? inner(t) : t
  // A Nullable column costs one byte more when the value is not NULL, except for Nothing (always NULL).
  if (b.base === 'Nullable') return inner(b).base === 'Nothing'
  if (b.base === 'String' || b.base === 'Array' || b.base === 'Map') return false
  if (b.base === 'Tuple') return tupleElements(b).every((e) => fixedSizeType(e.type))
  return true
}

export function removeLowCardinality(t: CHType): CHType {
  if (t.base === 'LowCardinality') return removeLowCardinality(inner(t))
  if (!t.args.length) return t
  return {
    base: t.base,
    args: t.args.map((a) => ('base' in a ? removeLowCardinality(a) : 'field' in a ? { field: a.field, type: removeLowCardinality(a.type) } : a)),
  }
}

export function canBeInsideLowCardinality(t: CHType): boolean {
  const b = t.base === 'Nullable' ? inner(t) : t
  return b.base in INT_BITS || /^(Float32|Float64|String|FixedString|Date|Date32|DateTime|UUID|IPv4|IPv6)$/.test(b.base)
}

export function enumValues(t: CHType): Map<string, number> {
  const out = new Map<string, number>()
  for (const a of bare(t).args) {
    const m = /^'((?:[^'\\]|\\.)*)'\s*=\s*(-?\d+)$/.exec((a as { lit: string }).lit ?? '')
    if (m) out.set((m[1] as string).replace(/\\(.)/g, '$1'), Number(m[2]))
  }
  return out
}
