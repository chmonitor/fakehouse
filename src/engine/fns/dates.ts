// Date and time functions: dateTrunc, toStartOf*/toLastDayOf* with time zones, toYYYYMMDD, toWeek, makeDate*, age, FROM_UNIXTIME, DATE_FORMAT, parseDateTimeBestEffort*, ...
// Import values only from ../../types, ../values and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { bare, type CHType, dt64Precision, isDate, isNumber, isStringType, isTimeLike, makeNullable, T, typeTimezone } from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { civil, DAY, toEpochSeconds, toNumber, tzOffset } from '../values'
import { MONTHS } from './util'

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
    ret: (a) => {
      sig(name, a, 1, week ? 3 : 2)
      check(name, a, 0, 'time')
      if (week) check(name, a, 1, 'num')
      check(name, a, week ? 2 : 1, 'tz')
      return T(bare((a[0] as Arg).type).base === 'Date32' ? 'Date32' : 'Date')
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
    const c = civil(toEpochSeconds(v[0], (a[0] as Arg).type, tz), tz)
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
      if (!Number.isFinite(toNumber(v[0]))) throw new CHError(36, `Argument of function ${name} must be finite`)
      const n = Math.trunc(toNumber(v[0]))
      const ymdN = time ? Math.floor(n / 1e6) : n
      const year = Math.floor(ymdN / 10000)
      // Before 26 the extended range stopped at 1900-01-01.
      const days = n >= 0 && (year >= 1900 || major(env) >= 26 || kind === 'Date') ? dayOf(year, Math.floor(ymdN / 100) % 100, ymdN % 100) : null
      const hms = n % 1e6
      const h = Math.floor(hms / 1e4)
      const mi = Math.floor(hms / 100) % 100
      const s = hms % 100
      const ok = days !== null && (!time || (h < 24 && mi < 60 && s < 60)) && (kind !== 'Date' || (days >= 0 && days <= 65535))
      if (!kind.startsWith('DateTime')) return ok ? days : 0
      if (!ok) return dt64 ? ZERO64 : 0
      const r = unlocal((days as number) * DAY + h * 3600 + mi * 60 + s, (a[dt64 ? 2 : 1]?.value as string) ?? env.tz)
      return dt64 ? r : Math.min(Math.max(r, 0), 4294967295)
    },
  }
}

/** makeDate and makeDate32: (year, month, day) or (year, day of year). */
const makeDate = (name: string, wideDate: boolean): ScalarDef => ({
  ret: (a) => {
    sig(name, a, 2, 3)
    for (let i = 0; i < a.length; i++) check(name, a, i, 'num')
    return T(wideDate ? 'Date32' : 'Date')
  },
  run: (v, _a, _r, env) => {
    if (v.length === 2 && wideDate && major(env) < 24) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed 2`)
    const [y, m, d] = v.map((x) => Math.trunc(toNumber(x))) as [number, number, number]
    const days = v.length === 3 ? dayOf(y, m, d) : m >= 1 && m <= 366 && dayOf(y, 1, 1) !== null ? utcDay(y, 0, m) : null
    return days === null || (!wideDate && (days < 0 || days > 65535)) ? 0 : days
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
    if (days === null || [h, mi, s].some((x) => !(x >= 0 && x <= 65535))) return is64 ? ZERO64 : 0
    const t = unlocal(days * DAY + h * 3600 + mi * 60 + s, (a[is64 ? 8 : 6]?.value as string) ?? env.tz)
    if (!is64) return Math.min(Math.max(t, 0), 4294967295)
    const k = 10 ** dt64Precision(r)
    const max = Date.UTC(2299, 11, 31, 23, 59, 59) / 1000
    if (t > max) return max + (k - 1) / k
    if (t < ZERO64) return ZERO64
    return t + Math.min(Math.max(Math.trunc(toNumber(v[6] ?? 0)) || 0, 0), k - 1) / k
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
      const rest = (q.d - p.d) * DAY + mod(q.local, DAY) - mod(p.local, DAY)
      if (months > 0 && rest < 0) months--
      else if (months < 0 && rest > 0) months++
      return Math.trunc(months / (unit === 'year' ? 12 : unit === 'quarter' ? 3 : 1))
    }
    const size = UNIT_SECONDS[unit]
    if (!size || (size < 1 && major(env) < 24)) throw new CHError(36, `Function age does not support '${unit}' unit`)
    const q = (y - x) / size
    // DateTime64 values are floats: 5.1 s / 1 ms can come out as 5099.9999.
    return Math.trunc(size < 1 ? Math.round(q * 1e3) / 1e3 : q)
  },
}

/** dateTrunc(unit, value[, tz]). */
const dateTrunc: ScalarDef = {
  ret: (a, env) => {
    sig('dateTrunc', a, 2, 3)
    const u = unitName('dateTrunc', a)
    const zn = check('dateTrunc', a, 2, 'zone')
    check('dateTrunc', a, 1, 'time')
    const t = (a[1] as Arg).type
    const base = bare(t).base
    // Before 25.x a DateTime64 truncates to Date or DateTime; from 25.x to Date32 or DateTime64(0).
    const old = env && major(env) < 25
    if (START[u[0]?.toUpperCase() + u.slice(1)]) return T(wide(t) && !(old && base === 'DateTime64') ? 'Date32' : 'Date')
    if (!UNIT_SECONDS[u]) throw new CHError(36, `Unknown value '${u}' of first argument of function dateTrunc`)
    if (isDate(t) && (UNIT_SECONDS[u] as number) < DAY) throw wrong('dateTrunc', 1)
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
    // A DateTime64 value is a float: round it to its own precision first, or .012 becomes .0119999.
    const k = bare(t).base === 'DateTime64' ? 10 ** dt64Precision(t) : 1
    const secs = Math.round(toEpochSeconds(v[1], t, tz) * k) / k
    const size = UNIT_SECONDS[u] as number
    if (size < 1) return Math.floor(secs / size) * size
    const off = tzOffset(secs, tz)
    return Math.floor((secs + off) / size) * size - off
  },
}

/** MySQL week algorithm: [year the week belongs to, week number] of a day number; ClickHouse's modes 0-9. */
function weekOf(n: number, mode: number): [number, number] {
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
      const r = bestEffort(String(v[0]), us, tz)
      if (r !== null) return r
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
