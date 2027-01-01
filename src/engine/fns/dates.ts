// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import {
  bare,
  type CHType,
  dt64Precision,
  hasNullable,
  isDate,
  isDateTime,
  isDateTime64,
  isInt,
  isNothing,
  isNumber,
  isStringType,
  isTimeLike,
  makeNullable,
  T,
  typeTimezone,
  typeToString,
} from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import {
  civil,
  DAY,
  DateTime64Value,
  dt64Convert,
  dt64Ticks,
  floorDivBig,
  parseDateTime,
  parseTime,
  textTicks,
  timeTicks,
  toEpochSeconds,
  toNumber,
  tzOffset,
} from '../values'
import { MONTHS, narrow } from './util'

const WDAYS = 'Monday Tuesday Wednesday Thursday Friday Saturday Sunday'.split(' ')
const pad = (n: number | string, w = 2, c = '0') => String(n).padStart(w, c)
const mod = (a: number, b: number) => ((a % b) + b) % b
const ZERO64 = -2208988800 // 1900-01-01, what a DateTime64 function answers for an impossible date

const wrong = (fn: string, i: number) => new CHError(43, `Illegal type of argument #${i + 1} of function ${fn}`)
const sig = (fn: string, a: Arg[], lo: number, hi: number) => {
  if (a.length < lo || a.length > hi) throw new CHError(42, `Number of arguments for function ${fn} doesn't match: passed ${a.length}`)
}
/** Checks argument i (a constant time zone, a number, a time value or a constant string); ret() has no env, so run() reads the value again. */
const check = (fn: string, a: Arg[], i: number, kind: 'zone' | 'tz' | 'num' | 'time' | 'timeOrString'): string | undefined => {
  const x = a[i]
  if (!x) return undefined
  const ok =
    kind === 'num'
      ? isNumber(x.type)
      : kind === 'time'
        ? isTimeLike(x.type)
        : kind === 'timeOrString'
          ? isTimeLike(x.type) || isStringType(x.type)
          : isStringType(x.type) && x.konst
  if (!ok) throw wrong(fn, i)
  if (kind === 'tz' && isDate((a[0] as Arg).type)) throw wrong(fn, i)
  if ((kind === 'zone' || kind === 'tz') && !x.value) throw new CHError(43, `Timezone argument of function ${fn} cannot be empty`)
  return x.value as string | undefined
}
/** Time zone for argument 0: the explicit zone argument, else the type's zone, else the session's. Dates have none. */
const zone = (a: Arg[], i: number, env: Env) => (isDate((a[0] as Arg).type) ? 'UTC' : ((a[i]?.value as string) ?? typeTimezone((a[0] as Arg).type) ?? env.tz))
const major = (env: Env) => Number.parseInt(env.version, 10)
const dtType = (tz?: string) => T(tz ? `DateTime('${tz}')` : 'DateTime')
const wide = (t: CHType) => /^(Date32|DateTime64)$/.test(bare(t).base)

/** Exact DateTime64 ticks at precision p of a time-like or string value. */
const exactTicks = (val: unknown, t: CHType, p: number, tz: string, env: Env): bigint => timeTicks(val, t, p, tz, major(env), env.now)

/** Calendar days since 1970-01-01 (month is 0-based; setUTCFullYear keeps years 0-99 literal). */
const utcDay = (y: number, m: number, d: number) => {
  const t = new Date(0)
  t.setUTCFullYear(y, m, d)
  return t.getTime() / 1000 / DAY
}
const ymd = (n: number) => {
  const d = new Date(n * DAY * 1000)
  return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()] as const
}
function dayNum(v: unknown, t: CHType, tz: string): number {
  if (isDate(t)) return v as number
  const s = toEpochSeconds(v, t, tz)
  return Math.floor((s + tzOffset(s, tz)) / DAY)
}
/** Local wall-clock seconds to epoch seconds. */
const unlocal = (local: number, tz: string) => local - tzOffset(local - tzOffset(local, tz), tz)

/** Day number of a valid calendar date, else null (ClickHouse answers its "zero" date then). */
const dayOf = (y: number, m: number, d: number, ymax = 9999) => (y >= 0 && y <= ymax && m >= 1 && m <= 12 && d >= 1 && d <= 31 ? utcDay(y, m - 1, d) : null)

const START: Record<string, (n: number, mode: number) => number> = {
  Year: (n) => utcDay(ymd(n)[0], 0, 1),
  Quarter: (n) => utcDay(ymd(n)[0], ymd(n)[1] - (ymd(n)[1] % 3), 1),
  Month: (n) => utcDay(ymd(n)[0], ymd(n)[1], 1),
  Week: (n, mode) => n - mod(n + 3 + (mode & 1 ? 0 : 1), 7),
}

/** toStartOfYear/Quarter/Month/Week and toLastDayOfWeek: a Date from a date or time value. */
function startOfDate(unit: string, last = false): ScalarDef {
  const name = `to${last ? 'LastDayOf' : 'StartOf'}${unit}`
  const week = unit === 'Week'
  return {
    ret: (a, env) => {
      sig(name, a, 1, week ? 3 : 2)
      check(name, a, 0, 'time')
      if (week) check(name, a, 1, 'num')
      check(name, a, week ? 2 : 1, 'tz')
      const base = bare((a[0] as Arg).type).base
      // The week functions always answer Date; 23.3's toLastDayOfWeek has no Date32 overload.
      if (week) {
        if (last && base === 'Date32' && env && major(env) < 24) throw new CHError(46, `Unknown function ${name}`)
        return T('Date')
      }
      return T(base === 'Date32' ? 'Date32' : 'Date')
    },
    run: (v, a, r, env) => {
      const day =
        (START[unit] as (n: number, m: number) => number)(dayNum(v[0], (a[0] as Arg).type, zone(a, week ? 2 : 1, env)), toNumber(v[1] ?? 0)) + (last ? 6 : 0)
      return r.base === 'Date' ? Math.max(0, day) : day
    },
  }
}

/** toYYYYMMDD and toYYYYMMDDhhmmss. */
const compact = (name: string, time: boolean): ScalarDef => ({
  ret: (a) => {
    sig(name, a, 1, 2)
    check(name, a, 0, 'time')
    check(name, a, 1, 'tz')
    return T(time ? 'UInt64' : 'UInt32')
  },
  run: (v, a, _r, env) => {
    const tz = zone(a, 1, env)
    // 23.3 rounds to the nearest second; later versions truncate.
    const c = civil(major(env) < 24 && time ? Math.round(toEpochSeconds(v[0], (a[0] as Arg).type, tz)) : toEpochSeconds(v[0], (a[0] as Arg).type, tz), tz)
    const d = c.y * 10000 + c.m * 100 + c.d
    return time ? d * 1e6 + c.h * 1e4 + c.mi * 100 + c.s : d
  },
})

/** YYYYMMDDToDate, YYYYMMDDToDate32, YYYYMMDDhhmmssToDateTime[64]: an impossible number gives the zero value. */
function fromCompact(name: string, kind: string): ScalarDef {
  const time = name.includes('hhmmss')
  const dt64 = kind === 'DateTime64'
  return {
    ret: (a) => {
      sig(name, a, 1, dt64 ? 3 : kind === 'DateTime' ? 2 : 1)
      check(name, a, 0, 'num')
      const zn = check(name, a, dt64 ? 2 : 1, 'zone')
      if (dt64) return T(`DateTime64(${Math.trunc(Number(a[1]?.value ?? 3))}${zn ? `, '${zn}'` : ''})`)
      return kind === 'DateTime' ? dtType(zn) : T(kind)
    },
    run: (v, a, _r, env) => {
      const raw = toNumber(v[0])
      if (!Number.isFinite(raw)) throw new CHError(36, `Argument of function ${name} must be finite`)
      // Before 26, DateTime64 answers an impossible date as 1900-01-01 with the sub-second part
      // complemented; 26 adds the signed fraction, so the date can fall before 1900.
      const complement = dt64 && major(env) < 26
      // The date part is the integer part; without `complement` the nearest one, with its signed fraction.
      const n = time && !complement ? Math.round(raw) : Math.trunc(raw)
      const frac = time && dt64 && !complement ? raw - n : 0
      const ymdN = time ? Math.floor(n / 1e6) : n
      const year = Math.floor(ymdN / 10000)
      // Before 26 the date tables cover 1900..2299; outside that the result is the epoch.
      const inRange = major(env) >= 26 || (year >= 1900 && year <= 2299)
      const days = n >= 0 && (inRange || kind === 'Date') ? dayOf(year, Math.floor(ymdN / 100) % 100, ymdN % 100) : null
      const hms = n % 1e6
      const h = Math.floor(hms / 1e4)
      const mi = Math.floor(hms / 100) % 100
      const s = hms % 100
      const ok = days !== null && (!time || (h < 24 && mi < 60 && s < 60)) && (kind !== 'Date' || (days >= 0 && days <= 65535))
      if (!kind.startsWith('DateTime')) return ok ? days : 0
      if (!ok) {
        if (!dt64) return 0
        const p = Math.trunc(Number(a[1]?.value ?? 3))
        const scale = 10 ** p
        // A value past Int64 makes llround overflow. 26.x saturates it to Int64 max; earlier
        // versions return Int64 min, whose unsigned magnitude is what the sub-second part shows.
        if (raw >= 2 ** 63 || raw <= -(2 ** 63)) {
          if (complement) return ZERO64 + Number(2n ** 63n % BigInt(scale)) / scale
          const decimal = raw - (raw >= 0 ? 2 ** 63 : -(2 ** 63))
          const scaled = decimal * scale
          const f = Math.abs(scaled) < 2 ** 63 ? BigInt(Math.round(scaled)) : scaled > 0 ? 2n ** 63n - 1n : -(2n ** 63n)
          return ZERO64 + Number(BigInt.asUintN(64, f) % BigInt(scale)) / scale
        }
        if (!complement) return ZERO64 + frac
        const ms = ((Math.round((n - raw) * scale) % scale) + scale) % scale
        return ZERO64 + ms / scale
      }
      let r = unlocal((days as number) * DAY + h * 3600 + mi * 60 + s, (a[dt64 ? 2 : 1]?.value as string) ?? env.tz)
      if (!dt64) return Math.min(Math.max(r, 0), 4294967295)
      if (!complement) return r + frac
      let ms = Math.round((raw - n) * 1000)
      if (ms >= 1000) {
        ms -= 1000
        r += 1
      }
      return r + ms / 1000
    },
  }
}

/** makeDate and makeDate32: (year, month, day) or (year, day of year). */
const makeDate = (name: string, wideDate: boolean): ScalarDef => ({
  ret: (a, env) => {
    // Before 24 the (year, day of year) form does not exist, and arity is checked before types.
    sig(name, a, env && major(env) < 24 ? 3 : 2, 3)
    // 23.3 refuses NULL arguments as an arity error; later versions return NULL.
    if (env && major(env) < 24 && a.some((x) => bare(x.type).base === 'Nullable'))
      throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    for (let i = 0; i < a.length; i++) check(name, a, i, 'num')
    return T(wideDate ? 'Date32' : 'Date')
  },
  run: (v, _a, _r, env) => {
    if (v.length === 2 && wideDate && major(env) < 24) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 2`)
    const [y, m, d] = v.map((x) => Math.trunc(toNumber(x))) as [number, number, number]
    // The day-of-year form rejects a day past the year's length (the server answers the epoch).
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
    const days = v.length === 3 ? dayOf(y, m, d) : m >= 1 && m <= (leap ? 366 : 365) && dayOf(y, 1, 1) !== null ? utcDay(y, 0, m) : null
    // Date32 covers 1900-01-01 to 2299-12-31 (all of Int32 from 26); anything outside that (or Date's 1970..2149) is the epoch.
    const outOfRange = wideDate ? major(env) < 26 && (y < 1900 || y > 2299) : days !== null && (days < 0 || days > 65535)
    return days === null || outOfRange ? 0 : days
  },
})

/** makeDateTime and makeDateTime64: out-of-range parts give the zero value, big years saturate, hours/minutes/seconds roll over. */
const makeDateTime = (name: string, is64: boolean): ScalarDef => ({
  ret: (a) => {
    sig(name, a, 6, is64 ? 9 : 7)
    for (let i = 0; i < (is64 ? 8 : 6); i++) check(name, a, i, 'num')
    const zn = check(name, a, is64 ? 8 : 6, 'zone')
    const p = Math.trunc(Number(a[7]?.value ?? 3))
    if (p < 0 || p > 9) throw new CHError(69, `Precision ${p} is out of bounds of function ${name}`)
    return is64 ? T(`DateTime64(${p}${zn ? `, '${zn}'` : ''})`) : dtType(zn)
  },
  run: (v, a, r, env) => {
    const [y, m, d, h, mi, s] = v.slice(0, 6).map((x) => Math.trunc(toNumber(x))) as number[] as [number, number, number, number, number, number]
    const days = dayOf(y, m, d, Number.POSITIVE_INFINITY)
    if (days === null || [h, mi, s].some((x) => !(x >= 0 && x <= 65535))) {
      if (!is64) return 0
      const p = dt64Precision(r)
      return new DateTime64Value(BigInt(ZERO64) * 10n ** BigInt(p), p)
    }
    const t = unlocal(days * DAY + h * 3600 + mi * 60 + s, (a[is64 ? 8 : 6]?.value as string) ?? env.tz)
    if (!is64) return Math.min(Math.max(t, 0), 4294967295)
    const p = dt64Precision(r)
    const scale = 10n ** BigInt(p)
    const frac = toNumber(v[6] ?? 0)
    // A NaN fraction gives the zero date.
    if (Number.isNaN(frac)) return new DateTime64Value(BigInt(ZERO64) * scale, p)
    // The fraction is already a count of ticks at the result precision.
    let ticks = BigInt(Math.trunc(t)) * scale + BigInt(Math.min(Math.max(Math.trunc(frac), 0), 10 ** p - 1))
    if (ticks > 9223372036854775807n) throw new CHError(407, `Value is out of range for DateTime64`)
    const max = Date.UTC(2299, 11, 31, 23, 59, 59) / 1000
    if (t > max) ticks = BigInt(max) * scale + scale - 1n
    else if (t < ZERO64) ticks = BigInt(ZERO64) * scale
    return new DateTime64Value(ticks, p)
  },
})

const UNIT_SECONDS: Record<string, number> = {
  nanosecond: 1e-9,
  microsecond: 1e-6,
  millisecond: 1e-3,
  second: 1,
  minute: 60,
  hour: 3600,
  day: DAY,
  week: 7 * DAY,
}
const unitName = (fn: string, a: Arg[]) => {
  if (!isStringType((a[0] as Arg).type) || !(a[0] as Arg).konst) throw wrong(fn, 0)
  return String((a[0] as Arg).value)
    .toLowerCase()
    .replace(/s$/, '')
}

/** age(unit, start, end[, tz]): whole units from start to end. */
const age: ScalarDef = {
  ret: (a) => {
    sig('age', a, 3, 4)
    unitName('age', a)
    check('age', a, 1, 'time')
    check('age', a, 2, 'time')
    check('age', a, 3, 'zone')
    return T('Int64')
  },
  run: (v, a, _r, env) => {
    const unit = unitName('age', a)
    const tz = (a[3]?.value as string) ?? typeTimezone((a[1] as Arg).type) ?? env.tz
    const x = toEpochSeconds(v[1], (a[1] as Arg).type, tz)
    const y = toEpochSeconds(v[2], (a[2] as Arg).type, tz)
    if (/^(month|quarter|year)$/.test(unit)) {
      const p = civil(x, tz)
      const q = civil(y, tz)
      let months = (q.y - p.y) * 12 + q.m - p.m
      // From 24 the time of day is compared with its fraction: civil() drops sub-second parts.
      const frac = major(env) >= 24
      const rest = (q.d - p.d) * DAY + mod(q.local + (frac ? y - Math.floor(y) : 0), DAY) - mod(p.local + (frac ? x - Math.floor(x) : 0), DAY)
      if (months > 0 && rest < 0) months--
      else if (months < 0 && rest > 0) months++
      return Math.trunc(months / (unit === 'year' ? 12 : unit === 'quarter' ? 3 : 1))
    }
    const size = UNIT_SECONDS[unit]
    if (!size || (size < 1 && major(env) < 24)) throw new CHError(36, `Function age does not support '${unit}' unit`)
    // Sub-second units count the unit boundaries between the values, exactly, in integer ticks:
    // .299999 to the next second crosses 701 millisecond boundaries, not 700.
    if (size < 1) {
      const ns = (val: unknown, t: CHType) => timeTicks(val, t, 9, tz, major(env), env.now)
      const unitNs = BigInt(Math.round(size * 1e9))
      const span = ns(v[2], (a[2] as Arg).type) - ns(v[1], (a[1] as Arg).type)
      const q = span / unitNs
      // BigInt division truncates; the server's count is a floor.
      return Number(span < 0n && span % unitNs !== 0n ? q - 1n : q)
    }
    // 23.3 drops the sub-second part of both values (truncating, not flooring) before subtracting.
    const whole = major(env) < 24 ? Math.trunc : (n: number) => n
    return Math.trunc((whole(y) - whole(x)) / size)
  },
}

/** dateTrunc(unit, value[, tz]). */
const dateTrunc: ScalarDef = {
  ret: (a, env) => {
    sig('dateTrunc', a, 2, 3)
    const u = unitName('dateTrunc', a)
    // 23.3 knows only the lowercase unit names.
    if (env && major(env) < 24 && String((a[0] as Arg).value) !== u)
      throw new CHError(36, `Unknown value '${(a[0] as Arg).value}' of first argument of function dateTrunc`)
    const zn = check('dateTrunc', a, 2, 'zone')
    check('dateTrunc', a, 1, 'time')
    const t = (a[1] as Arg).type
    const base = bare(t).base
    // Date32 became an argument in 25.x; 23.3 reports it as a bad argument, 24.x as an illegal type.
    if (base === 'Date32' && env) {
      if (major(env) < 24) throw new CHError(36, 'Illegal type Date32 of argument of function dateTrunc')
      if (major(env) < 25) throw wrong('dateTrunc', 1)
    }
    // Before 25.x a DateTime64 truncates to Date or DateTime; from 25.x to Date32 or DateTime64(0).
    const old = env && major(env) < 25
    if (START[u[0]?.toUpperCase() + u.slice(1)]) return T(wide(t) && !(old && base === 'DateTime64') ? 'Date32' : 'Date')
    if (!UNIT_SECONDS[u]) throw new CHError(36, `Unknown value '${u}' of first argument of function dateTrunc`)
    if (isDate(t) && (UNIT_SECONDS[u] as number) < DAY) throw wrong('dateTrunc', 1)
    // Sub-second units need DateTime64; a plain DateTime is too coarse (23.3 rejects the unit's case first).
    if (isDateTime(t) && (UNIT_SECONDS[u] as number) < 1 && (!env || major(env) >= 24)) throw wrong('dateTrunc', 1)
    const tzName = zn ?? typeTimezone(t)
    if (UNIT_SECONDS[u] < 1) return T(`DateTime64(${u[0] === 'n' ? 9 : u.startsWith('mic') ? 6 : 3}${tzName ? `, '${tzName}'` : ''})`)
    if (base === 'DateTime64' && old) return dtType(tzName)
    if (u === 'day' && base === 'DateTime64') return T(`DateTime64(0${tzName ? `, '${tzName}'` : ''})`)
    if (base === 'DateTime64') return zn ? T(`DateTime64(0, '${zn}')`) : t
    return base === 'Date32' ? T('DateTime64(0)') : dtType(zn ?? typeTimezone(t))
  },
  run: (v, a, _r, env) => {
    const u = unitName('dateTrunc', a)
    if (major(env) < 24 && String((a[0] as Arg).value) !== u)
      throw new CHError(36, `Unknown value '${(a[0] as Arg).value}' of first argument of function dateTrunc`)
    const t = (a[1] as Arg).type
    const tz = (a[2]?.value as string) ?? (isDate(t) ? env.tz : (typeTimezone(t) ?? env.tz))
    const start = START[u[0]?.toUpperCase() + u.slice(1)]
    if (start) return start(dayNum(v[1], t, tz), u === 'week' ? 1 : 0)
    const size = UNIT_SECONDS[u] as number
    // Sub-second truncation works on exact ticks: a double cannot hold .012345678.
    if (size < 1) {
      const p = dt64Precision(_r)
      const ticks = dt64Convert(v[1], p, major(env))
      const unitTicks = BigInt(Math.round(size * 10 ** p))
      return new DateTime64Value(floorDivBig(ticks, unitTicks) * unitTicks, p)
    }
    // A DateTime64 value is a float: round it to its own precision first, or .012 becomes .0119999.
    const k = bare(t).base === 'DateTime64' ? 10 ** dt64Precision(t) : 1
    const secs = Math.round(toEpochSeconds(v[1], t, tz) * k) / k
    const off = tzOffset(secs, tz)
    return Math.floor((secs + off) / size) * size - off
  },
}

/** MySQL week algorithm: [year the week belongs to, week number] of a day number; ClickHouse's modes 0-9. */
export function weekOf(n: number, mode: number): [number, number] {
  // Modes 8 and 9: the week containing January 1 is week 1, and the week's last day names its year.
  if (mode >= 8) {
    const start = n - mod(n + (mode & 1 ? 3 : 4), 7)
    const end = start + 6
    const y = ymd(end)[0]
    return [y, Math.floor((end - utcDay(y, 0, 1)) / 7) + 1]
  }
  const mon = mode & 1
  const fw = (mode & 4) ^ (mon ? 0 : 4)
  const [y0, m0, d0] = ymd(n)
  let y = y0
  let first = utcDay(y, 0, 1)
  let wd = mod(first + 3 + (mon ? 0 : 1), 7)
  let wy = mode & 2
  const len = (yy: number) => utcDay(yy + 1, 0, 1) - utcDay(yy, 0, 1)
  // The first week of the year has fewer than four days (or starts mid-week in the Sunday modes): it still belongs to the last year.
  const partial = () => (fw && wd !== 0) || (!fw && wd >= 4)
  if (m0 === 0 && d0 <= 7 - wd && partial()) {
    if (!wy) return [y, 0]
    wy = 1
    y--
    first -= len(y)
    wd = mod(wd + 53 * 7 - len(y), 7)
  }
  const days = partial() ? n - (first + 7 - wd) : n - (first - wd)
  if (wy && days >= 52 * 7 && ((!fw && mod(wd + len(y), 7) < 4) || (fw && mod(wd + len(y), 7) === 0))) return [y + 1, 1]
  return [y, Math.floor(days / 7) + 1]
}

const toWeek: ScalarDef = {
  ret: (a) => {
    sig('toWeek', a, 1, 3)
    check('toWeek', a, 0, 'timeOrString')
    check('toWeek', a, 1, 'num')
    check('toWeek', a, 2, 'tz')
    return T('UInt8')
  },
  run: (v, a, _r, env) => weekOf(dayNum(v[0], (a[0] as Arg).type, zone(a, 2, env)), toNumber(v[1] ?? 0))[1],
}

const DURATIONS = [1, 10, 30, 60, 120, 180, 240, 300, 600, 1200, 1800, 3600, 7200, 18000, 36000]
const roundDuration: ScalarDef = {
  ret: (a) => {
    sig('roundDuration', a, 1, 1)
    check('roundDuration', a, 0, 'num')
    return T('UInt16')
  },
  run: (v) => DURATIONS.filter((d) => d <= toNumber(v[0])).pop() ?? 0,
}

/** ISO 8601 duration in seconds: P[n]Y[n]M[n]W[n]DT[n]H[n]M[n]S, a year as 365 days and a month as 30. */
const parseISO8601Duration: ScalarDef = {
  args: [1, 1],
  ret: () => T('Float64'),
  nothing: T('Float64'),
  run: (v) => {
    const s = String(v[0])
    const m =
      /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
        s
      )
    if (!m) throw new CHError(36, `Cannot parse ISO 8601 duration: ${s}`)
    const [y = 0, mo = 0, w = 0, d = 0, h = 0, mi = 0, se = 0] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)))
    return (((y * 365 + mo * 30 + w * 7 + d) * 24 + h) * 60 + mi) * 60 + se
  },
}

type Parts = ReturnType<typeof civil> & { doy: number; frac: number; n: number }
const parts = (secs: number, tz: string): Parts => {
  const c = civil(secs, tz)
  const n = Math.floor(c.local / DAY)
  return { ...c, n, doy: n - utcDay(c.y, 0, 1) + 1, frac: secs - Math.floor(secs) }
}
const h12 = (c: Parts) => c.h % 12 || 12
const ampm = (c: Parts) => (c.h < 12 ? 'AM' : 'PM')
const isoYear = (c: Parts) => weekOf(c.n, 3)[0]
/** formatDateTime (MySQL style) specifiers. */
const MYSQL: Record<string, (c: Parts) => string | number> = {
  a: (c) => (WDAYS[c.dow - 1] as string).slice(0, 3),
  b: (c) => (MONTHS[c.m - 1] as string).slice(0, 3),
  c: (c) => pad(c.m),
  C: (c) => pad(Math.floor(c.y / 100)),
  d: (c) => pad(c.d),
  D: (c) => `${pad(c.m)}/${pad(c.d)}/${pad(c.y % 100)}`,
  e: (c) => pad(c.d, 2, ' '),
  f: (c) => pad(Math.round(c.frac * 1e6), 6),
  F: (c) => `${c.y}-${pad(c.m)}-${pad(c.d)}`,
  g: (c) => pad(isoYear(c) % 100),
  G: isoYear,
  h: (c) => pad(h12(c)),
  H: (c) => pad(c.h),
  i: (c) => pad(c.mi),
  j: (c) => pad(c.doy, 3),
  k: (c) => pad(c.h),
  M: (c) => MONTHS[c.m - 1] as string,
  m: (c) => pad(c.m),
  n: () => '\n',
  p: ampm,
  Q: (c) => Math.ceil(c.m / 3),
  r: (c) => `${pad(h12(c))}:${pad(c.mi)} ${ampm(c)}`,
  R: (c) => `${pad(c.h)}:${pad(c.mi)}`,
  s: (c) => pad(c.s),
  t: () => '\t',
  T: (c) => `${pad(c.h)}:${pad(c.mi)}:${pad(c.s)}`,
  u: (c) => c.dow,
  V: (c) => pad(weekOf(c.n, 3)[1]),
  w: (c) => c.dow % 7,
  W: (c) => WDAYS[c.dow - 1] as string,
  y: (c) => pad(c.y % 100),
  Y: (c) => c.y,
  z: (c) => (c.local >= 0 ? '+0000' : '+0000'),
  '%': () => '%',
}
MYSQL.I = MYSQL.h as (c: Parts) => string
MYSQL.l = MYSQL.h as (c: Parts) => string
MYSQL.S = MYSQL.s as (c: Parts) => string

/** Joda-time pattern letters; a run of the same letter sets the width. */
function joda(c: Parts, f: string, tz: string): string {
  return f.replace(/'((?:[^']|'')*)'|([A-Za-z])\2*/g, (m, lit: string | undefined, ch: string) => {
    if (lit !== undefined) return lit.replace(/''/g, "'") || "'"
    const n = m.length
    const num = (x: number) => pad(x, n)
    const text = (full: string[], i: number) => (n >= 4 ? full[i] : (full[i] as string).slice(0, 3))
    switch (ch) {
      case 'G':
        return n >= 4 ? 'Anno Domini' : 'AD'
      case 'C':
        return num(Math.floor(c.y / 100))
      case 'Y':
      case 'y':
        return n === 2 ? pad(c.y % 100) : num(c.y)
      case 'x':
        return n === 2 ? pad(isoYear(c) % 100) : num(isoYear(c))
      case 'w':
        return num(weekOf(c.n, 3)[1])
      case 'e':
        return num(c.dow)
      case 'E':
        return text(WDAYS, c.dow - 1) as string
      case 'D':
        return num(c.doy)
      case 'M':
        return n >= 3 ? (text(MONTHS, c.m - 1) as string) : num(c.m)
      case 'd':
        return num(c.d)
      case 'a':
        return ampm(c)
      case 'z':
        return tz
      case 'K':
        return num(c.h % 12)
      case 'h':
        return num(h12(c))
      case 'H':
        return num(c.h)
      case 'k':
        return num(c.h || 24)
      case 'm':
        return num(c.mi)
      case 's':
        return num(c.s)
      case 'S':
        return pad(Math.round(c.frac * 1e6) * 1000, 9)
          .slice(0, n)
          .padEnd(n, '0')
      default:
        return m
    }
  })
}

/** formatDateTime / DATE_FORMAT (MySQL), fromUnixTimestamp / FROM_UNIXTIME and the Joda variants. */
function formatter(name: string, kind: 'mysql' | 'joda', unix: boolean): ScalarDef {
  const fmtAt = unix ? 1 : 1
  return {
    ret: (a) => {
      sig(name, a, unix ? 1 : 2, unix ? 3 : 3)
      if (unix ? !isTimeLike((a[0] as Arg).type) && !isNumber((a[0] as Arg).type) : !isTimeLike((a[0] as Arg).type)) throw wrong(name, 0)
      if (a[fmtAt] && !isStringType(a[fmtAt].type)) throw wrong(name, fmtAt)
      const zn = check(name, a, 2, 'zone')
      return a.length === 1 ? dtType(zn) : T('String')
    },
    run: (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const tz = (a[2]?.value as string) ?? typeTimezone(t) ?? env.tz
      if (v.length === 1) return Math.min(Math.max(toNumber(v[0]), 0), 4294967295)
      const secs = isTimeLike(t) ? toEpochSeconds(v[0], t, tz) : toNumber(v[0])
      const c = parts(secs, isDate(t) ? 'UTC' : tz)
      const f = String(v[1])
      if (kind === 'joda') return joda(c, f, tz)
      // %e lost its space padding in 25.x.
      const day = Number.parseInt(env.version, 10) >= 25 ? String(c.d) : pad(c.d, 2, ' ')
      return f.replace(/%(.)/gs, (m, k: string) => String(k === 'e' ? day : (MYSQL[k]?.(c) ?? m)))
    },
  }
}

const BEST_MONTHS = MONTHS.map((m) => m.slice(0, 3).toLowerCase())
/** Epoch seconds of the many date notations parseDateTimeBestEffort accepts, or null. */
function bestEffort(text: string, us: boolean, tz: string): number | null {
  let s = text.trim()
  const unix = /^(\d{9,10})$/.exec(s)
  if (unix) return Number(unix[1])
  // A compact date with a time and/or a zone: 20220101-010203+0100.
  const compact = /^(\d{8})([+-].+)$/.exec(s)
  if (compact) {
    const stamp = compact[1] as string
    const day = utcDay(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)))
    let rest = compact[2] as string
    let ch = 0
    let cm = 0
    let cs = 0
    const tm = /^[+-](\d{2})(\d{2})(\d{2})/.exec(rest)
    if (tm) {
      ;[ch, cm, cs] = [Number(tm[1]), Number(tm[2]), Number(tm[3])]
      rest = rest.slice(tm[0].length)
    }
    const om = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(rest)
    if (rest && !om) return null
    const coff = om ? (om[1] === '-' ? -1 : 1) * (Number(om[2]) * 3600 + Number(om[3] ?? 0) * 60) : null
    const local = day * DAY + ch * 3600 + cm * 60 + cs
    return coff === null ? unlocal(local, tz) : local - coff
  }
  let h = 0
  let mi = 0
  let sec = 0
  let off: number | null = null
  const time = /(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?\s*(am|pm)?\s*(Z|GMT|UTC|[+-]\d{2}(?::?\d{2})?)?/i.exec(s)
  if (time) {
    s = s.replace(time[0], ' ')
    h = (Number(time[1]) % (time[4] ? 12 : 24)) + (/pm/i.test(time[4] ?? '') ? 12 : 0)
    mi = Number(time[2])
    sec = Number(time[3] ?? 0)
    const z = time[5]
    if (z) off = /^[+-]/.test(z) ? (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 3600 + Number(z.slice(-2) === z.slice(1, 3) ? 0 : z.slice(-2)) * 60) : 0
  }
  s = s.replace(time ? /^[\s,T]+|[\s,T]+$/g : /^[\s,T]+|[\sT]+$/g, '')
  let y: number
  let mo: number
  let d: number
  const iso = /^(\d{4})(\d{2})(\d{2})(?:[T\s-]?(\d{2})(\d{2})(\d{2})?)?$/.exec(s)
  const dashed = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(s)
  const slashed = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s)
  if (iso) {
    ;[y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    if (iso[4]) [h, mi, sec] = [Number(iso[4]), Number(iso[5]), Number(iso[6] ?? 0)]
  } else if (dashed) [y, mo, d] = [Number(dashed[1]), Number(dashed[3]), Number(dashed[4])]
  else if (slashed) {
    const [p, q] = [Number(slashed[1]), Number(slashed[2])]
    // Day first, month first for the US variant; a month above 12 means the other order.
    ;[mo, d] = (us ? p : q) > 12 ? (us ? [q, p] : [p, q]) : us ? [p, q] : [q, p]
    y = Number(slashed[3])
  } else {
    const name = /[a-z]{3,}/i.exec(s)
    const nums = s.match(/\d+/g)?.map(Number)
    mo = name ? BEST_MONTHS.indexOf(name[0].slice(0, 3).toLowerCase()) + 1 : 0
    if (!mo || !nums) return null
    const day = nums.findIndex((x) => x <= 31)
    d = nums.splice(day < 0 ? 0 : day, 1)[0] as number
    y = nums[0] ?? new Date().getUTCFullYear()
  }
  if (y < 100) y += y < 70 ? 2000 : 1900
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60 && sec < 62)) return null
  const local = utcDay(y, mo - 1, d) * DAY + h * 3600 + mi * 60 + sec
  return off === null ? unlocal(local, tz) : local - off
}

function parseBest(name: string, us: boolean, orNull: boolean, orZero: boolean): ScalarDef {
  return {
    ret: (a) => {
      sig(name, a, 1, 2)
      if (!isStringType((a[0] as Arg).type)) throw wrong(name, 0)
      const second = a[1]
      const t = second && !isStringType(second.type) ? T(`DateTime64(${Math.trunc(Number(second.value))})`) : dtType(check(name, a, 1, 'zone'))
      return orNull ? makeNullable(t) : t
    },
    run: (v, a, _r, env) => {
      const tz = (a[1] && isStringType(a[1].type) ? (a[1].value as string) : undefined) ?? env.tz
      const text = String(v[0])
      const r = bestEffort(text, us, tz)
      if (r !== null) {
        // The server reads a run of separators as a malformed field and a trailing one as a bad tail.
        if (!orNull && !orZero) {
          if (/,\s*,/.test(text)) throw new CHError(41, `Cannot parse DateTime ${text}`)
          if (/,\s*$/.test(text)) throw new CHError(6, `Cannot parse DateTime ${text}`)
        }
        return r
      }
      if (orNull) return null
      if (orZero) return 0
      throw new CHError(41, `Cannot parse DateTime ${v[0]}`)
    },
  }
}

export const DATES_FUNCTIONS: Record<string, ScalarDef> = {
  toStartOfWeek: startOfDate('Week'),
  toLastDayOfWeek: startOfDate('Week', true),
  toStartOfQuarter: startOfDate('Quarter'),
  toStartOfYear: startOfDate('Year'),
  toYYYYMMDD: compact('toYYYYMMDD', false),
  toYYYYMMDDhhmmss: compact('toYYYYMMDDhhmmss', true),
  YYYYMMDDToDate: fromCompact('YYYYMMDDToDate', 'Date'),
  YYYYMMDDToDate32: fromCompact('YYYYMMDDToDate32', 'Date32'),
  YYYYMMDDhhmmssToDateTime: fromCompact('YYYYMMDDhhmmssToDateTime', 'DateTime'),
  YYYYMMDDhhmmssToDateTime64: fromCompact('YYYYMMDDhhmmssToDateTime64', 'DateTime64'),
  makeDate: makeDate('makeDate', false),
  makeDate32: makeDate('makeDate32', true),
  makeDateTime: makeDateTime('makeDateTime', false),
  makeDateTime64: makeDateTime('makeDateTime64', true),
  age,
  dateTrunc,
  date_trunc: dateTrunc,
  DATE_TRUNC: dateTrunc,
  toWeek,
  roundDuration,
  parseISO8601Duration,
  formatDateTime: formatter('formatDateTime', 'mysql', false),
  DATE_FORMAT: formatter('DATE_FORMAT', 'mysql', false),
  fromUnixTimestamp: formatter('fromUnixTimestamp', 'mysql', true),
  FROM_UNIXTIME: formatter('FROM_UNIXTIME', 'mysql', true),
  fromUnixTimestampInJodaSyntax: formatter('fromUnixTimestampInJodaSyntax', 'joda', true),
  formatDateTimeInJodaSyntax: formatter('formatDateTimeInJodaSyntax', 'joda', false),
}
for (const us of [false, true]) {
  for (const [suffix, orNull, orZero] of [
    ['', false, false],
    ['OrNull', true, false],
    ['OrZero', false, true],
  ] as const) {
    const name = `parseDateTimeBestEffort${us ? 'US' : ''}${suffix}`
    DATES_FUNCTIONS[name] = parseBest(name, us, orNull, orZero)
  }
}

// Number of ticks of 10^-k seconds past the whole second, as ClickHouse prints it for a value of type t.
const subSecond = (s: number, t: CHType, k: number) => {
  const p = bare(t).base === 'DateTime64' ? dt64Precision(t) : 0
  const f = Math.round((s - Math.floor(s)) * 10 ** p)
  return k >= p ? f * 10 ** (k - p) : Math.floor(f / 10 ** (p - k))
}
const quarterOf = (n: number) => Math.floor(ymd(n)[1] / 3)

/** [name, result type, value from (local day number, epoch seconds, zone, type)]: functions of one date or time and an optional time zone. */
const PARTS: [string, string, (n: number, s: number, tz: string, t: CHType) => number][] = [
  ['toQuarter', 'UInt8', (n) => quarterOf(n) + 1],
  ['QUARTER', 'UInt8', (n) => quarterOf(n) + 1],
  ['toISOWeek', 'UInt8', (n) => weekOf(n, 3)[1]],
  ['toISOYear', 'UInt16', (n) => weekOf(n, 3)[0]],
  [
    'toStartOfISOYear',
    'Date',
    (n) => {
      const j = utcDay(weekOf(n, 3)[0], 0, 4)
      return j - mod(j + 3, 7)
    },
  ],
  ['toRelativeYearNum', 'UInt16', (n) => ymd(n)[0]],
  ['toRelativeQuarterNum', 'UInt32', (n) => ymd(n)[0] * 4 + quarterOf(n)],
  ['toRelativeMonthNum', 'UInt32', (n) => ymd(n)[0] * 12 + ymd(n)[1] + 1],
  ['toRelativeDayNum', 'UInt32', (n) => n],
  [
    'toRelativeHourNum',
    'UInt32',
    (_n, s, tz) => {
      // A zone whose offset at the epoch is not whole hours counts hours from its own midnight.
      const off = tzOffset(0, tz)
      return off % 3600 ? Math.floor((s + DAY - off) / 3600) - Math.floor((DAY - off) / 3600) : Math.floor(s / 3600)
    },
  ],
  ['toRelativeMinuteNum', 'UInt32', (_n, s) => Math.floor(s / 60)],
  ['toRelativeSecondNum', 'UInt32', (_n, s) => Math.floor(s)],
  ['toMonthNumSinceEpoch', 'UInt32', (n) => (ymd(n)[0] - 1970) * 12 + ymd(n)[1]],
  ['toYearNumSinceEpoch', 'UInt16', (n) => ymd(n)[0] - 1970],
  ['__toYearCalendarOnly', 'UInt16', (n) => ymd(n)[0]],
  ['YEAR', 'UInt16', (n) => ymd(n)[0]],
  ['MONTH', 'UInt8', (n) => ymd(n)[1] + 1],
  ['DAY', 'UInt8', (n) => ymd(n)[2]],
  ['DAYOFMONTH', 'UInt8', (n) => ymd(n)[2]],
  ['DAYOFYEAR', 'UInt16', (n) => n - utcDay(ymd(n)[0], 0, 1) + 1],
  ['DAYOFWEEK', 'UInt8', (n) => mod(n + 3, 7) + 1],
  ['HOUR', 'UInt8', (_n, s, tz) => civil(s, tz).h],
  ['MINUTE', 'UInt8', (_n, s, tz) => civil(s, tz).mi],
  ['SECOND', 'UInt8', (_n, s, tz) => civil(s, tz).s],
  // Only DateTime and DateTime64 have a part below the second.
  ['toMillisecond', 'UInt16', (_n, s, _tz, t) => subSecond(s, t, 3)],
  ['MILLISECOND', 'UInt16', (_n, s, _tz, t) => subSecond(s, t, 3)],
  ['toMicrosecond', 'UInt32', (_n, s, _tz, t) => subSecond(s, t, 6)],
  ['toNanosecond', 'UInt32', (_n, s, _tz, t) => subSecond(s, t, 9)],
]

const part = (name: string, ret: string, f: (typeof PARTS)[number][2]): ScalarDef => ({
  ret: (a) => {
    sig(name, a, 1, 2)
    check(name, a, 0, 'time')
    check(name, a, 1, 'tz')
    if (/^(to(Milli|Micro|Nano)second|MILLISECOND)$/.test(name) && isDate((a[0] as Arg).type)) throw wrong(name, 0)
    return T(ret)
  },
  run: (v, a, _r, env) => {
    const t = (a[0] as Arg).type
    const tz = zone(a, 1, env)
    const s = toEpochSeconds(v[0], t, tz)
    return f(dayNum(v[0], t, tz), s, tz, t)
  },
})
for (const [name, ret, f] of PARTS) DATES_FUNCTIONS[name] = part(name, ret, f)

const ADD_UNITS = ['Year', 'Quarter', 'Month', 'Week', 'Day', 'Hour', 'Minute', 'Second', 'Millisecond', 'Microsecond', 'Nanosecond']
const SUB_SECOND: Record<string, number> = { Millisecond: 3, Microsecond: 6, Nanosecond: 9 }
/** The day number n days or months on; a month is clamped to the length of the target month. */
const shiftDay = (day: number, unit: string, n: number) => {
  if (unit === 'Week' || unit === 'Day') return day + n * (unit === 'Week' ? 7 : 1)
  const [y, m, d] = ymd(day)
  const t = y * 12 + m + n * (unit === 'Year' ? 12 : unit === 'Quarter' ? 3 : 1)
  const first = utcDay(Math.floor(t / 12), mod(t, 12), 1)
  return first + Math.min(d, utcDay(Math.floor(t / 12), mod(t, 12) + 1, 1) - first) - 1
}

/** addYears ... addNanoseconds and subtract*: calendar units keep the wall-clock time, the others move the instant. */
function shift(unit: string, sign: number): ScalarDef {
  const name = `${sign > 0 ? 'add' : 'subtract'}${unit}s`
  const k = SUB_SECOND[unit] ?? 0
  const calendar = ADD_UNITS.indexOf(unit) < 5
  const size = UNIT_SECONDS[unit.toLowerCase()] ?? 0
  return {
    ret: (a, env) => {
      sig(name, a, 2, 3)
      check(name, a, 1, 'num')
      const zn = check(name, a, 2, 'zone')
      const t = (a[0] as Arg).type
      const b = bare(t).base
      // Before 24 the first argument had to be a date or time value; later a string stands for a DateTime64.
      if (isStringType(t)) {
        if (env && major(env) < 24) throw wrong(name, 0)
        return T(`DateTime64(${k || 3})`)
      }
      check(name, a, 0, 'time')
      const tz = zn ?? typeTimezone(t)
      const at = tz ? `, '${tz}'` : ''
      if (b === 'DateTime64') return T(`DateTime64(${Math.max(k, dt64Precision(t))}${at})`)
      if (k) return T(`DateTime64(${k}${at})`)
      if (isDate(t)) return calendar ? T(b) : b === 'Date' ? dtType(zn) : T('DateTime64(0)')
      return dtType(tz)
    },
    run: (v, a, r, env) => {
      const t = (a[0] as Arg).type
      const n = toNumber(v[1])
      // An integer argument keeps its exact value: Int64 max must not read as 2^63.
      const big = typeof v[1] === 'bigint' ? v[1] : null
      if (big !== null ? big > 9223372036854775807n || big < -9223372036854775808n : !Number.isFinite(n) || Math.abs(n) >= 2 ** 63)
        throw new CHError(407, `Cannot convert argument #2 of function ${name}: value is out of range`)
      const tz = (a[2]?.value as string) ?? typeTimezone(t) ?? env.tz
      // DateTime64 keeps its sub-second digits in exact ticks: a double rounds .123 + 1 ns.
      if (bare(r).base === 'DateTime64') {
        const p = dt64Precision(r)
        const scale = 10n ** BigInt(p)
        const d = Math.trunc(n) * sign
        const base = exactTicks(v[0], t, p, tz, env)
        if (calendar) {
          const s = Number(floorDivBig(base, scale))
          const frac = base - BigInt(s) * scale
          const local = s + tzOffset(s, tz)
          const day = Math.floor(local / DAY)
          const out = unlocal(shiftDay(day, unit, d) * DAY + (local - day * DAY), tz)
          return new DateTime64Value(BigInt(out) * scale + frac, p)
        }
        const unitTicks = size < 1 ? BigInt(Math.round(size * 10 ** p)) : BigInt(size) * scale
        return new DateTime64Value(base + BigInt(d) * unitTicks, p)
      }
      const s = toEpochSeconds(v[0], t, tz)
      // DateTime is UInt32 seconds: a huge shift wraps instead of overflowing.
      if (big !== null && bare(r).base === 'DateTime') {
        // Calendar units before 26 wrap like plain seconds arithmetic; 26.x goes through the day LUT.
        const secs = calendar ? (unit === 'Year' ? 365 * DAY : unit === 'Week' ? 7 * DAY : unit === 'Day' ? DAY : 0) : size
        if (secs && Number.isInteger(secs) && (!calendar || major(env) < 26)) {
          const M = 1n << 32n
          const out = (BigInt(Math.floor(s)) + big * BigInt(secs) * BigInt(sign)) % M
          return Number((out + M) % M)
        }
      }
      const d = Math.trunc(n) * sign
      if (isDate(t) && calendar) {
        const day = shiftDay(v[0] as number, unit, d)
        return bare(t).base === 'Date' ? mod(day, 65536) : day
      }
      let out: number
      if (calendar) {
        const local = Math.floor(s) + tzOffset(s, tz)
        const day = Math.floor(local / DAY)
        out = unlocal(shiftDay(day, unit, d) * DAY + (local - day * DAY), tz) + (s - Math.floor(s))
      } else out = s + d * size
      // A DateTime64 value is a float: round it to the result precision.
      return bare(r).base === 'DateTime64' ? Math.round(out * 10 ** dt64Precision(r)) / 10 ** dt64Precision(r) : Math.floor(out)
    },
  }
}
for (const unit of ADD_UNITS) {
  DATES_FUNCTIONS[`add${unit}s`] = shift(unit, 1)
  DATES_FUNCTIONS[`subtract${unit}s`] = shift(unit, -1)
}

const DATE_RANGE: Record<string, [number, number]> = {
  Date: [0, 65535],
  Date32: [-25567, 120529],
  DateTime: [0, 4294967295],
  DateTime64: [-(2 ** 62), 2 ** 62],
}

/**
 * toDate/toDate32/toDateTime/toDateTime64 with OrNull, OrZero and OrDefault: undefined when the value does not convert.
 * Numbers saturate in toDate (strict) and fail elsewhere; before 24 the OrDefault functions only read text.
 */
function dateFamily(base: string, mode: 'null' | 'zero' | 'default' | 'strict'): ScalarDef {
  const name = mode === 'strict' ? 'DATE' : `to${base}${{ null: 'OrNull', zero: 'OrZero', default: 'OrDefault' }[mode]}`
  const dt64 = base === 'DateTime64'
  const isDay = base.startsWith('Date') && !base.startsWith('DateTime')
  const [lo, hi] = DATE_RANGE[base] as [number, number]
  return {
    ret: (a) => {
      sig(name, a, 1, mode === 'default' ? 4 : dt64 ? 3 : 2)
      const zn = mode === 'default' && !dt64 ? undefined : check(name, a, dt64 ? 2 : 1, 'zone')
      const t = dt64
        ? T(`DateTime64(${Math.trunc(Number(a[1]?.value ?? 3))}${zn ? `, '${zn}'` : ''})`)
        : base === 'DateTime'
          ? dtType(zn)
          : T(base === 'Date32' ? 'Date32' : 'Date')
      return mode === 'null' ? makeNullable(t) : t
    },
    run: (v, a, r, env) => {
      const x = v[0]
      const t = (a[0] as Arg).type
      const b = bare(t).base
      const tz = typeTimezone(r) ?? env.tz
      let out: number | undefined
      if (x === null) out = undefined
      else if (typeof x === 'string') {
        // '' is the zero DateTime64; other bare digits are no date (a DateTime also reads a Unix timestamp of 9 or 10 digits).
        const s = /^\d+$/.test(x) ? (base === 'DateTime' && x.length > 8 && x.length < 11 ? Number(x) : null) : parseDateTime(x, isDay ? 'UTC' : tz)
        out = dt64 && x === '' && major(env) >= 24 ? 0 : s === null ? undefined : isDay ? Math.floor(s / DAY) : s
      } else if (b.startsWith('Date') && !b.startsWith('DateTime')) out = isDay ? (x as number) : toEpochSeconds(x, t, tz)
      else if (b === 'DateTime' || b === 'DateTime64') out = isDay ? Math.floor((Number(x) + tzOffset(Number(x), typeTimezone(t) ?? tz)) / DAY) : Number(x)
      else if (!(mode === 'default' && major(env) < 24 && !dt64)) {
        const n = typeof x === 'bigint' || dt64 ? x : Math.trunc(toNumber(x))
        const strict = mode === 'default' && major(env) >= 26 && !dt64 && !Number.isInteger(toNumber(x))
        // Date32 reads a number as an Int32, wrapping, until 26.
        const w = base === 'Date32' && major(env) < 26 ? Number(BigInt.asIntN(32, BigInt(n as number | bigint))) : Number(n)
        out = strict ? undefined : mode === 'strict' ? (w > hi ? (major(env) >= 26 ? Math.floor(Math.min(w, 4294967295) / DAY) : hi) : Math.max(w, 0)) : w
      }
      if (out !== undefined && !(out >= lo && out <= hi)) out = undefined
      if (out !== undefined) return out
      if (mode === 'null') return null
      if (mode === 'default' && v.length > (dt64 ? 3 : 1)) return v[dt64 ? 3 : 1]
      return base === 'Date32' ? -25567 : 0
    },
    nulls: mode === 'default' ? 'skip' : undefined,
  }
}
for (const base of ['Date', 'Date32', 'DateTime', 'DateTime64']) {
  for (const mode of ['null', 'zero', 'default'] as const) {
    // convert.ts keeps toDateTimeOrDefault: its second argument is a time zone.
    if (mode !== 'default' || base !== 'DateTime')
      DATES_FUNCTIONS[`to${base}${{ null: 'OrNull', zero: 'OrZero', default: 'OrDefault' }[mode]}`] = dateFamily(base, mode)
  }
}
DATES_FUNCTIONS.DATE = dateFamily('Date', 'strict')

/** Time/Time64 hold seconds since midnight, within +/-999:59:59. */
const TIME_MAX = 999 * 3600 + 59 * 60 + 59

/** A time argument as seconds: a Date is midnight, a DateTime keeps its time of day, text parses H:MM[:SS]. */
function timeOfDay(v: unknown, t: CHType, tz: string): number | undefined {
  if (v === null || v === undefined) return undefined
  if (isDate(t)) return 0
  if (isDateTime(t) || isDateTime64(t)) {
    const s = toNumber(v)
    return s - Math.floor((s + tzOffset(s, tz)) / DAY) * DAY
  }
  if (isStringType(t)) return parseTime(v as string) ?? undefined
  return toNumber(v)
}

/**
 * toTime/toTime64 with OrNull and OrZero. The second argument is a scale: without one
 * toTime is a Time and toTime64 a Time64(3); with one both return Time64(scale).
 */
function timeFamily(base: 'Time' | 'Time64', mode: 'strict' | 'null' | 'zero'): ScalarDef {
  const name = `${base}${mode === 'strict' ? '' : mode === 'null' ? 'OrNull' : 'OrZero'}`
  // Before 26, toTime was toTimeWithFixedDate: a DateTime on 1970-01-02 plus the time of day (use_legacy_to_time).
  const legacy = (env?: Env) => base === 'Time' && mode === 'strict' && env !== undefined && major(env) < 26
  return {
    ret: (a, env) => {
      sig(name, a, 1, 2)
      if (a[1] && !a[1].konst) throw wrong(name, 1)
      if (legacy(env)) {
        if (a[1] && !isStringType(a[1].type)) throw wrong(name, 1)
        return dtType((a[1]?.value as string | undefined) ?? typeTimezone((a[0] as Arg).type) ?? env?.tz)
      }
      if (a[1] && !isNumber(a[1].type)) throw wrong(name, 1)
      const scale = a[1] ? Math.trunc(toNumber(a[1].value)) : base === 'Time' ? undefined : 3
      return mode === 'null' ? makeNullable(scale === undefined ? T('Time') : T(`Time64(${scale})`)) : scale === undefined ? T('Time') : T(`Time64(${scale})`)
    },
    run: (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      if (legacy(env)) {
        const tz = (a[1]?.value as string | undefined) ?? typeTimezone(t) ?? env.tz
        const s = isDate(t) ? 0 : Math.floor(toNumber(v[0]))
        return 86400 + ((((s + tzOffset(s, tz)) % DAY) + DAY) % DAY)
      }
      const scale = a[1] ? Math.trunc(toNumber(a[1].value)) : base === 'Time' ? 0 : 3
      const secs = timeOfDay(v[0], t, typeTimezone(t) ?? env.tz)
      if (secs === undefined) {
        if (mode === 'null') return null
        if (mode === 'strict') throw new CHError(6, `Cannot parse time: ${String(v[0])}`)
      }
      const limit = scale ? TIME_MAX + 1 - 10 ** -scale : TIME_MAX
      const x = Math.max(-limit, Math.min(limit, secs ?? 0))
      return Math.trunc(x * 10 ** scale) / 10 ** scale
    },
  }
}
DATES_FUNCTIONS.toTime = timeFamily('Time', 'strict')
DATES_FUNCTIONS.toTimeOrNull = timeFamily('Time', 'null')
DATES_FUNCTIONS.toTimeOrZero = timeFamily('Time', 'zero')
DATES_FUNCTIONS.toTime64 = timeFamily('Time64', 'strict')
DATES_FUNCTIONS.toTime64OrNull = timeFamily('Time64', 'null')
DATES_FUNCTIONS.toTime64OrZero = timeFamily('Time64', 'zero')

/** KQL timespan text → days, or undefined: a unit suffix (1.5d, 2h, 30m, 10s, 5ms) or [d.]hh:mm:ss[.ffff]. */
function kqlDays(text: string): number | undefined {
  const s = text.trim()
  const unit = /^(\d+(?:\.\d+)?)(tick|ms|us|ns|d|h|m|s)$/i.exec(s)
  if (unit) {
    const per: Record<string, number> = {
      d: 1,
      h: 1 / 24,
      m: 1 / 1440,
      s: 1 / 86400,
      ms: 1 / 86400000,
      us: 1 / 86400000000,
      ns: 1 / 86400000000000,
      tick: 1 / 8640000000,
    }
    return Number(unit[1]) * (per[unit[2]!.toLowerCase()] as number)
  }
  const clock = /^(-)?(?:(\d+)\.)?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(s)
  if (!clock) return undefined
  const [, sign, d, h, m, sec, frac] = clock
  const days = Number(d ?? 0) + Number(h) / 24 + Number(m) / 1440 + (Number(sec ?? 0) + Number(`0.${frac ?? 0}`)) / 86400
  return sign ? -days : days
}

DATES_FUNCTIONS.kqlToTimespan = {
  ret: (a) => {
    sig('kqlToTimespan', a, 1, 1)
    const t = (a[0] as Arg).type
    return isStringType(t) || hasNullable(t) || isNothing(bare(t)) ? makeNullable(T('IntervalNanosecond')) : T('IntervalNanosecond')
  },
  nulls: 'skip',
  run: (v, a) => {
    if (v[0] === null || v[0] === undefined) return null
    if (isStringType((a[0] as Arg).type)) {
      const days = kqlDays(v[0] as string)
      return days === undefined ? null : Math.round(days * 86400e9)
    }
    return Math.round(toNumber(v[0]) * 86400e9)
  },
}

/** fromUnixTimestamp64Second ... Nano and toUnixTimestamp64Second ... Nano. */
for (const [unit, k] of [
  ['Second', 0],
  ['Milli', 3],
  ['Micro', 6],
  ['Nano', 9],
] as const) {
  const from = `fromUnixTimestamp64${unit}`
  const to = `toUnixTimestamp64${unit}`
  DATES_FUNCTIONS[from] = {
    ret: (a) => {
      sig(from, a, 1, 2)
      if (!isInt((a[0] as Arg).type) && bare((a[0] as Arg).type).base !== 'Bool') throw wrong(from, 0)
      const zn = check(from, a, 1, 'zone')
      return T(`DateTime64(${k}${zn ? `, '${zn}'` : ''})`)
    },
    // Unsigned values wrap to Int64.
    run: (v) => new DateTime64Value(BigInt.asIntN(64, BigInt(typeof v[0] === 'bigint' ? v[0] : Math.trunc(toNumber(v[0])))), k),
  }
  DATES_FUNCTIONS[to] = {
    ret: (a) => {
      sig(to, a, 1, 1)
      if (bare((a[0] as Arg).type).base !== 'DateTime64') throw wrong(to, 0)
      return T('Int64')
    },
    run: (v, a) => {
      const p = dt64Precision((a[0] as Arg).type)
      const ticks = dt64Ticks(v[0], p)
      return k >= p ? narrow(ticks * 10n ** BigInt(k - p)) : narrow(floorDivBig(ticks, 10n ** BigInt(p - k)))
    },
  }
}

DATES_FUNCTIONS.roundAge = {
  ret: (a) => {
    sig('roundAge', a, 1, 1)
    check('roundAge', a, 0, 'num')
    return T('UInt8')
  },
  run: (v) => [0, 17, 18, 25, 35, 45, 55][[1, 18, 25, 35, 45, 55].filter((x) => x <= toNumber(v[0])).length] as number,
}

const lastDay = (n: number) => utcDay(ymd(n)[0], ymd(n)[1] + 1, 1) - 1
DATES_FUNCTIONS.last_day = part('last_day', 'Date', lastDay)
DATES_FUNCTIONS.LAST_DAY = DATES_FUNCTIONS.last_day

/** toStartOfSecond ... toStartOfNanosecond: a DateTime64 cut to the unit, with at least that precision except for seconds. */
for (const [unit, k] of [
  ['Second', 0],
  ['Millisecond', 3],
  ['Microsecond', 6],
  ['Nanosecond', 9],
] as const) {
  const name = `toStartOf${unit}`
  DATES_FUNCTIONS[name] = {
    ret: (a) => {
      sig(name, a, 1, 2)
      if (bare((a[0] as Arg).type).base !== 'DateTime64') throw wrong(name, 0)
      const tz = check(name, a, 1, 'zone') ?? typeTimezone((a[0] as Arg).type)
      return T(`DateTime64(${k || dt64Precision((a[0] as Arg).type)}${tz ? `, '${tz}'` : ''})`)
    },
    run: (v, a) => {
      const p = dt64Precision((a[0] as Arg).type)
      const x = v[0]
      const ticks = x instanceof DateTime64Value ? x.ticks : BigInt(Math.round(toNumber(x) * 10 ** p))
      // Widening is exact in ticks: the seconds double cannot hold nanoseconds.
      if (p < k) return new DateTime64Value(ticks * 10n ** BigInt(k - p), k)
      return p > k ? Math.floor(Math.round(toNumber(x) * 10 ** p) / 10 ** (p - k)) / 10 ** k : toNumber(x)
    },
  }
}

/** timeSlot and timeSlots: half-hour slots of a DateTime. */
const slotArg = (name: string, a: Arg[]) => {
  if (isDate((a[0] as Arg).type)) throw wrong(name, 0)
  check(name, a, 0, 'time')
}
DATES_FUNCTIONS.timeSlot = {
  ret: (a) => {
    sig('timeSlot', a, 1, 2)
    slotArg('timeSlot', a)
    return dtType(check('timeSlot', a, 1, 'zone') ?? typeTimezone((a[0] as Arg).type))
  },
  run: (v) => Math.floor(toNumber(v[0]) / 1800) * 1800,
}
DATES_FUNCTIONS.timeSlots = {
  ret: (a) => {
    sig('timeSlots', a, 2, 3)
    slotArg('timeSlots', a)
    check('timeSlots', a, 1, 'num')
    check('timeSlots', a, 2, 'num')
    const t = (a[0] as Arg).type
    const tz = typeTimezone(t)
    const p = isDateTime64(t) ? dt64Precision(t) : 0
    return T(`Array(${typeToString(p > 0 ? T(`DateTime64(${p}${tz ? `, '${tz}'` : ''})`) : dtType(tz))})`)
  },
  run: (v, a) => {
    // The grid is computed in the argument's own ticks, so a fractional step stays exact.
    const p = isDateTime64((a[0] as Arg).type) ? dt64Precision((a[0] as Arg).type) : 0
    const unit = 10 ** p
    const ticks = v[0] instanceof DateTime64Value ? (v[0] as DateTime64Value).ticks : BigInt(Math.round(toNumber(v[0]) * unit))
    const size = BigInt(Math.round(toNumber(v[2] ?? 1800) * unit))
    if (size <= 0n) throw new CHError(44, 'Third argument for function timeSlots must be greater than zero')
    const end = ticks + BigInt(Math.round(toNumber(v[1]) * unit))
    const out: unknown[] = []
    for (let t = floorDivBig(ticks, size) * size; t <= end; t += size) out.push(p > 0 ? new DateTime64Value(t, p) : Number(t))
    return out
  },
}

/** toTimeWithFixedDate: the time of day on 1970-01-02. */
DATES_FUNCTIONS.toTimeWithFixedDate = {
  ret: (a) => {
    sig('toTimeWithFixedDate', a, 1, 2)
    slotArg('toTimeWithFixedDate', a)
    return dtType(check('toTimeWithFixedDate', a, 1, 'zone') ?? typeTimezone((a[0] as Arg).type))
  },
  run: (v, a, _r, env) => {
    const tz = zone(a, 1, env)
    const s = Math.floor(toNumber(v[0]))
    return unlocal(DAY + mod(s + tzOffset(s, tz), DAY), tz)
  },
}

/** toTimeZone: the same instant shown in another zone. */
const toTimeZone: ScalarDef = {
  ret: (a) => {
    sig('toTimeZone', a, 2, 2)
    slotArg('toTimeZone', a)
    const zn = check('toTimeZone', a, 1, 'zone')
    const t = (a[0] as Arg).type
    return bare(t).base === 'DateTime64' ? T(`DateTime64(${dt64Precision(t)}, '${zn}')`) : dtType(zn)
  },
  run: (v) => v[0],
}
DATES_FUNCTIONS.toTimeZone = toTimeZone
DATES_FUNCTIONS.toTimezone = toTimeZone

/** Modified Julian day 0 is 1858-11-17. */
const MJD = 40587
const julianText = (n: number) => {
  const [y, m, d] = ymd(n)
  return `${pad(y, 4)}-${pad(m + 1)}-${pad(d)}`
}
for (const orNull of [false, true]) {
  const from = `fromModifiedJulianDay${orNull ? 'OrNull' : ''}`
  const to = `toModifiedJulianDay${orNull ? 'OrNull' : ''}`
  DATES_FUNCTIONS[from] = {
    ret: (a) => {
      sig(from, a, 1, 1)
      if (!isInt((a[0] as Arg).type) && bare((a[0] as Arg).type).base !== 'Bool') throw wrong(from, 0)
      return orNull ? makeNullable(T('String')) : T('String')
    },
    run: (v, _a, _r, env) => {
      const raw = BigInt(v[0] as number | bigint | boolean)
      // 24.x+ wraps the value to a signed 64-bit day number; 23.x treats it as out of range.
      const n = Number.parseInt(env.version, 10) < 24 ? raw : BigInt.asIntN(64, raw)
      // Years 0000 to 9999.
      if (n < -678941n || n > 2973483n) {
        if (orNull) return null
        throw new CHError(490, `Julian Day number ${n} is out of range`)
      }
      return julianText(Number(n) - MJD)
    },
  }
  DATES_FUNCTIONS[to] = {
    ret: (a) => {
      sig(to, a, 1, 1)
      if (!isStringType((a[0] as Arg).type)) throw wrong(to, 0)
      return orNull ? makeNullable(T('Int32')) : T('Int32')
    },
    run: (v) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v[0] as string)
      const day = m ? dayOf(Number(m[1]), Number(m[2]), Number(m[3])) : null
      if (day !== null && julianText(day) === v[0]) return day + MJD
      if (orNull) return null
      throw new CHError(38, `Unable to parse Julian day from '${v[0]}'`)
    },
  }
}

/** fromDaysSinceYearZero and fromDaysSinceYearZero32; 1970-01-01 is day 719528. */
for (const wideDate of [false, true]) {
  const name = `fromDaysSinceYearZero${wideDate ? '32' : ''}`
  DATES_FUNCTIONS[name] = {
    ret: (a) => {
      sig(name, a, 1, 1)
      check(name, a, 0, 'num')
      return T(wideDate ? 'Date32' : 'Date')
    },
    run: (v, _a, _r, env) => {
      const day = Number(BigInt.asIntN(32, BigInt(typeof v[0] === 'bigint' ? v[0] : Math.trunc(toNumber(v[0]))))) - 719528
      // Before 26 the Date32 range is 1900..2299; a day below it renders as the last day of the range.
      if (wideDate && major(env) < 26 && day < utcDay(1900, 0, 1)) return utcDay(2299, 11, 31)
      return wideDate ? Math.max(day, -719528) : mod(day, 65536)
    },
  }
}

// parseTimeDelta: seconds in each unit; a year is 365 days and a month 30.5.
const DELTA: Record<string, number> = {}
for (const [names, size] of [
  ['y yr yrs year years', 31536000],
  ['mo month months', 2635200],
  ['w week weeks', 604800],
  ['d day days', DAY],
  ['h hr hrs hour hours', 3600],
  ['m min mins minute minutes', 60],
  ['s sec secs second seconds', 1],
  ['ms millisecond milliseconds', 1e-3],
  ['us μs microsecond microseconds', 1e-6],
  ['ns nanosecond nanoseconds', 1e-9],
] as const)
  for (const n of names.split(' ')) DELTA[n] = size
DATES_FUNCTIONS.parseTimeDelta = {
  ret: (a, env) => {
    if (a.length < 1)
      throw new CHError(env && major(env) < 24 ? 42 : 35, `Number of arguments for function parseTimeDelta doesn't match: passed 0, should be 1`)
    if (a.length > 1) throw new CHError(34, `Number of arguments for function parseTimeDelta doesn't match: passed ${a.length}, should be 1`)
    if (!isStringType((a[0] as Arg).type)) throw wrong('parseTimeDelta', 0)
    return T('Float64')
  },
  run: (v) => {
    const text = v[0] as string
    const bad = () => new CHError(36, `Cannot parse time delta '${text}'`)
    let total = 0
    let at = 0
    // Pairs of number and unit; between pairs spaces and one of ; + - , : may stand, and a final dot is let through.
    for (;;) {
      const m = /^(\d+(?:\.\d+)?)\s*([a-zA-Zμ]+)([\s;+,:-]*)/.exec(text.slice(at))
      const size = m && DELTA[m[2] as string]
      if (!m || !size) throw bad()
      total += Number(m[1]) * size
      at += m[0].length
      if (at >= text.length || text.slice(at) === '.') {
        if (m[3]?.trim()) throw bad()
        return total
      }
    }
  },
}

// parseDateTime* with MySQL (%Y-%m-%d ...) and Joda (yyyy-MM-dd ...) formats: the common specifiers only.
const MYSQL_SPEC: Record<string, string> = {
  Y: '(\\d{4})',
  y: '(\\d{2})',
  m: '(\\d{2})',
  d: '(\\d{2})',
  e: '\\s?(\\d{1,2})',
  H: '(\\d{2})',
  i: '(\\d{2})',
  S: '(\\d{2})',
}
const MYSQL_EXPAND: Record<string, string> = { F: '%Y-%m-%d', T: '%H:%i:%S', D: '%m/%d/%y' }
const JODA_TO_MYSQL: Record<string, string> = { yyyy: '%Y', MM: '%m', dd: '%d', HH: '%H', mm: '%i', ss: '%S' }
function parseWith(text: string, format: string, joda: boolean, tz: string): number | null {
  const fmt = (joda ? format.replace(/yyyy|MM|dd|HH|mm|ss/g, (x) => JODA_TO_MYSQL[x] as string) : format).replace(
    /%([FTD])/g,
    (_, c) => MYSQL_EXPAND[c] as string
  )
  const order: string[] = []
  const re = fmt.replace(/%(.)|[^%]/g, (x, c) => {
    if (!c) return x.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&')
    order.push(c)
    return MYSQL_SPEC[c] ?? '(?!)'
  })
  const m = new RegExp(`^${re}$`).exec(text)
  if (!m) return null
  const f: Record<string, number> = { Y: 1970, m: 1, d: 1, H: 0, i: 0, S: 0 }
  order.forEach((c, i) => {
    const n = Number(m[i + 1])
    if (c === 'y') f.Y = n < 70 ? 2000 + n : 1900 + n
    else f[c === 'e' ? 'd' : c] = n
  })
  const [y, mo, d, h, mi, s] = [f.Y, f.m, f.d, f.H, f.i, f.S] as [number, number, number, number, number, number]
  const day = dayOf(y, mo, d)
  if (day === null || ymd(day)[2] !== d || h > 23 || mi > 59 || s > 59) return null
  return unlocal(day * DAY + h * 3600 + mi * 60 + s, tz)
}
for (const joda of [false, true]) {
  for (const wide of [false, true]) {
    for (const [suffix, orNull, orZero] of [
      ['', false, false],
      ['OrNull', true, false],
      ['OrZero', false, true],
    ] as const) {
      const name = `parseDateTime${wide ? '64' : ''}${joda ? 'InJodaSyntax' : ''}${suffix}`
      DATES_FUNCTIONS[name] = {
        ret: (a, env) => {
          sig(name, a, 1, 3)
          if (!isStringType((a[0] as Arg).type)) throw wrong(name, 0)
          const tz = check(name, a, 2, 'zone') ?? env?.tz
          const at = tz ? `, '${tz}'` : ''
          const t = T(wide ? `DateTime64(${joda ? 0 : 6}${at})` : tz ? `DateTime('${tz}')` : 'DateTime')
          return orNull ? makeNullable(t) : t
        },
        run: (v, a, _r, env) => {
          const r = parseWith(
            v[0] as string,
            (v[1] as string | undefined) ?? (joda ? 'yyyy-MM-dd HH:mm:ss' : '%Y-%m-%d %H:%i:%S'),
            joda,
            (a[2]?.value as string) ?? env.tz
          )
          if (r !== null) return r
          if (orNull) return null
          if (orZero) return 0
          throw new CHError(41, `Cannot parse string '${v[0]}' with format`)
        },
      }
    }
  }
}
// The 32-bit best-effort parsers answer like parseDateTimeBestEffort, under their own name
// (the old planner prints the name the factory registered, so they must not share the def).
for (const k of Object.keys(DATES_FUNCTIONS).filter((n) => n.startsWith('parseDateTimeBestEffort')))
  DATES_FUNCTIONS[k.replace('parseDateTime', 'parseDateTime32')] = { ...(DATES_FUNCTIONS[k] as ScalarDef) }

// An alias from 24 on.
DATES_FUNCTIONS.MAKEDATE = {
  ...(DATES_FUNCTIONS.makeDate as ScalarDef),
  run: (v, a, r, env) => {
    if (major(env) < 24) throw new CHError(46, 'Unknown function MAKEDATE')
    return (DATES_FUNCTIONS.makeDate as ScalarDef).run(v, a, r, env)
  },
}

/** changeYear ... changeSecond: one calendar or clock field replaced. */
;['Year', 'Month', 'Day', 'Hour', 'Minute', 'Second'].forEach((unit, field) => {
  const name = `change${unit}`
  DATES_FUNCTIONS[name] = {
    ret: (a) => {
      sig(name, a, 2, 2)
      check(name, a, 0, 'time')
      check(name, a, 1, 'num')
      // A clock field of a Date answers a DateTime (the date at midnight, then the field).
      if (field > 2 && isDate((a[0] as Arg).type)) return T('DateTime')
      return bare((a[0] as Arg).type)
    },
    run: (v, a, _r, env) => {
      const t = (a[0] as Arg).type
      const tz = typeTimezone(t) ?? env.tz
      const s = isDate(t) ? 0 : toNumber(v[0])
      const c = civil(s, tz)
      // Year, month (0-based), day, hour, minute, second.
      const f = isDate(t) ? [...ymd(v[0] as number), 0, 0, 0] : [c.y, c.m - 1, c.d, c.h, c.mi, c.s]
      f[field] = Math.trunc(toNumber(v[1])) - (field === 1 ? 1 : 0)
      const local = utcDay(f[0] as number, f[1] as number, f[2] as number) * DAY + (f[3] as number) * 3600 + (f[4] as number) * 60 + (f[5] as number)
      const day = local / DAY
      if (isDate(t) && field <= 2) {
        // A Date outside its range is the zero date.
        return bare(t).base === 'Date' && !(day >= 0 && day <= 65535) ? 0 : day
      }
      const out = unlocal(local, tz)
      return out + (s - Math.floor(s))
    },
  }
})

/** timestamp(x[, time]): MySQL's TIMESTAMP, a DateTime64(6). */
DATES_FUNCTIONS.timestamp = {
  ret: (a) => {
    sig('timestamp', a, 1, 2)
    check('timestamp', a, 0, 'timeOrString')
    if (a[1] && !isStringType(a[1].type)) throw wrong('timestamp', 1)
    return T('DateTime64(6)')
  },
  run: (v, a, _r, env) => {
    const s = toEpochSeconds(v[0], (a[0] as Arg).type, env.tz)
    if (v[1] === undefined) return s
    const m = /^(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(v[1] as string)
    if (!m) throw new CHError(41, `Cannot parse time '${v[1]}'`)
    return s + (m[1] ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]))
  },
}
