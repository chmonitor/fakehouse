// Other functions: pointInPolygon stub, JSON helpers, UTF8 and overlay helpers, name/date helpers, ...
// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { jsonValue } from '../../formats/values'
import {
  bare,
  type CHType,
  INT_BITS,
  inner,
  intType,
  isArray,
  isDate,
  isInt,
  isNothing,
  isNumber,
  isStringType,
  isTimeLike,
  isUnsigned,
  T,
  typeTimezone,
  typeToString,
} from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { civil, DAY, toEpochSeconds, toNumber } from '../values'
import { AS, MONTHS, S, U32 } from './util'

const utcDay = (y: number, m = 0, d = 1) => Date.UTC(y, m, d) / 1000 / DAY

const KINDS: Record<string, (t: CHType) => boolean> = {
  s: isStringType,
  n: isNumber,
  a: isArray,
  t: isTimeLike,
  T: (t) => isTimeLike(t) || isStringType(t),
}

/** Wrong argument count is error 42; `kinds` has a letter per position (see KINDS, else any type), a wrong kind is error 43. */
function def(name: string, kinds: string, ret: CHType | ((a: Arg[]) => CHType), run: ScalarDef['run'], lo = kinds.length, hi = kinds.length): ScalarDef {
  return {
    ret: (a) => {
      if (a.length < lo || a.length > hi) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      a.forEach((x, i) => {
        const ok = KINDS[kinds[i] as string]
        if (ok && !isNothing(x.type) && !ok(x.type)) throw new CHError(43, `Illegal type ${typeToString(x.type)} of argument #${i + 1} of function ${name}`)
      })
      return typeof ret === 'function' ? ret(a) : ret
    },
    run,
  }
}

/** Not implemented: a call fails loudly instead of answering wrong rows (no arguments is still the server's error 42). */
const todo = (name: string, none = 42): ScalarDef => ({
  ret: (a) => {
    throw new CHError(
      a.length ? 48 : none,
      a.length ? `fakehouse does not implement function ${name}` : `Number of arguments for function ${name} doesn't match: passed 0`
    )
  },
  run: () => null,
})

/** Calendar parts of a time value; a Date has no zone, a time zone argument wins over the type's. */
function cal(v: unknown, t: CHType, env: Env, tz?: unknown) {
  const z = isDate(t) ? 'UTC' : ((tz as string) ?? typeTimezone(t) ?? env.tz)
  return civil(toEpochSeconds(v, t, z), z)
}
const dayNum = (v: unknown, a: Arg[], env: Env, tz?: unknown) => Math.floor(cal(v, (a[0] as Arg).type, env, tz).local / DAY)

const uuidText = (s: unknown) =>
  /^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i.test(String(s))
    ? String(s)
        .replace(/-/g, '')
        .toLowerCase()
        .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
    : undefined
const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

const side = (name: string, left: boolean) =>
  def(name, 'sn', S, (v) => {
    const c = [...(v[0] as string)]
    const n = toNumber(v[1])
    return (left ? (n >= 0 ? c.slice(0, n) : c.slice(0, n)) : n >= 0 ? c.slice(Math.max(0, c.length - n)) : c.slice(-n)).join('')
  })

const overlay = (name: string, utf8: boolean) =>
  def(
    name,
    'ssnn',
    S,
    (v) => {
      const c = utf8 ? [...(v[0] as string)] : (v[0] as string).split('')
      const r = utf8 ? [...(v[1] as string)] : (v[1] as string).split('')
      const off = toNumber(v[2])
      const at = off > 0 ? off - 1 : off < 0 ? c.length + off : 0
      c.splice(Math.max(0, at), v[3] === undefined ? r.length : toNumber(v[3]), ...r)
      return c.join('')
    },
    3,
    4
  )

const splitter = (name: string, sep: RegExp) =>
  def(
    name,
    'sn',
    AS,
    (v) =>
      (v[0] as string)
        .split(sep)
        .filter(Boolean)
        .slice(0, v[1] === undefined ? undefined : toNumber(v[1]) || undefined),
    1,
    2
  )

/** A JSON path: numbers index arrays from 1 (negative from the end), strings pick object keys. */
function jsonAt(text: string, path: unknown[]): unknown {
  let x: unknown
  try {
    x = JSON.parse(text)
  } catch {
    return undefined
  }
  for (const p of path) {
    if (Array.isArray(x) && typeof p === 'number') x = x[p > 0 ? p - 1 : x.length + p]
    else if (x && typeof x === 'object' && typeof p === 'string') x = (x as Record<string, unknown>)[p]
    else return undefined
  }
  return x
}

export const MISC_FUNCTIONS: Record<string, ScalarDef> = {
  pointInPolygon: todo('pointInPolygon', 35),
  regexpQuoteMeta: def('regexpQuoteMeta', 's', S, (v) => (v[0] as string).replace(/[|()^$.[\]?*+{}:-]/g, '\\$&').replace(/\0/g, '\\0')),
  JSONArrayLength: def(
    'JSONArrayLength',
    's',
    T('Nullable(UInt64)'),
    (v) => {
      const x = jsonAt(v[0] as string, v.slice(1))
      return Array.isArray(x) ? x.length : null
    },
    1,
    99
  ),
  toJSONString: def('toJSONString', '.', S, (v, a, _r, env) => jsonValue(v[0], (a[0] as Arg).type, { quote64: true, tz: env.tz })),
  arrayROCAUC: todo('arrayROCAUC'),
  arrayAUCPR: todo('arrayAUCPR'),
  getTypeSerializationStreams: todo('getTypeSerializationStreams'),
  arrayPopBack: def(
    'arrayPopBack',
    'a',
    (a) => (a[0] as Arg).type,
    (v) => (v[0] as unknown[]).slice(0, -1)
  ),
  arrayResize: todo('arrayResize'),
  arrayDifference: def(
    'arrayDifference',
    'a',
    (a) => {
      const e = inner(bare((a[0] as Arg).type))
      // Unsigned elements widen to the next signed size, so a difference can be negative.
      return T(`Array(${typeToString(isInt(e) && isUnsigned(e) ? intType(true, Math.min((INT_BITS[bare(e).base] as number) * 2, 64)) : e)})`)
    },
    (v) => (v[0] as number[]).map((x, i, arr) => (i ? Number(x) - Number(arr[i - 1]) : 0))
  ),
  leftUTF8: side('leftUTF8', true),
  rightUTF8: side('rightUTF8', false),
  overlay: overlay('overlay', false),
  overlayUTF8: overlay('overlayUTF8', true),
  splitByNonAlpha: splitter('splitByNonAlpha', /[\s!-/:-@[-`{-~]+/),
  splitByWhitespace: splitter('splitByWhitespace', /[ \t\n\v\f\r]+/),
  compareSubstrings: todo('compareSubstrings'),
  monthName: def('monthName', 't', S, (v, a, _r, env) => MONTHS[cal(v[0], (a[0] as Arg).type, env).m - 1] as string),
  dateName: todo('dateName'),
  toYearWeek: todo('toYearWeek'),
  toLastDayOfMonth: def(
    'toLastDayOfMonth',
    'ts',
    (a) => T(bare((a[0] as Arg).type).base === 'Date32' ? 'Date32' : 'Date'),
    (v, a, _r, env) => {
      const c = cal(v[0], (a[0] as Arg).type, env, v[1])
      return utcDay(c.y, c.m, 0)
    },
    1,
    2
  ),
  // Weeks start on Monday and 1970-01-01 was a Thursday.
  toRelativeWeekNum: def('toRelativeWeekNum', 'ts', U32, (v, a, _r, env) => Math.floor((dayNum(v[0], a, env, v[1]) + 3) / 7), 1, 2),
  addMicroseconds: todo('addMicroseconds'),
  addMilliseconds: todo('addMilliseconds'),
  toDateTime32: def(
    'toDateTime32',
    '.s',
    (a) => {
      const tz = (a[1]?.value as string) ?? typeTimezone((a[0] as Arg).type)
      return T(tz ? `DateTime('${tz}')` : 'DateTime')
    },
    (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const x = KINDS.T?.(t) ? toEpochSeconds(v[0], t, (a[1]?.value as string) ?? typeTimezone(t) ?? env.tz) : toNumber(v[0])
      return Math.min(Math.max(Math.floor(x), 0), 4294967295)
    },
    1,
    2
  ),
  toUUIDOrDefault: { ...def('toUUIDOrDefault', '..', T('UUID'), (v) => uuidText(v[0]) ?? (v[1] as string) ?? ZERO_UUID, 1, 2), nulls: 'skip' },
  UUIDStringToNum: def(
    'UUIDStringToNum',
    'sn',
    T('FixedString(16)'),
    (v) => (uuidText(v[0])?.replace(/-/g, '') ?? '0'.repeat(32)).replace(/../g, (h) => String.fromCharCode(Number.parseInt(h, 16))),
    1,
    2
  ),
}
