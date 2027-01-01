/** Column names for unaliased expressions, as ClickHouse derives them. */

import type { Expr } from '../sql/ast'
import { fitsLiteralInt } from '../types'
import { floatText, validText } from './text'

const LIT_ESCAPES: Record<string, string> = { '\\': '\\\\', "'": "\\'", '\0': '\\0', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' }

function lit(v: unknown, raw?: string): string {
  if (v === null) return 'NULL'
  if (typeof v === 'string') return `'${validText(v).replace(/[\\'\0\b\f\n\r\t]/g, (c) => LIT_ESCAPES[c] as string)}'`
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'number' && Number.isNaN(v)) return 'nan'
  if (typeof v === 'number' && !Number.isFinite(v)) return v > 0 ? 'inf' : '-inf'
  if (typeof v === 'bigint') {
    // A literal wider than 64 bits is read as a double, and a double literal keeps a decimal point.
    if (fitsLiteralInt(v)) return String(v)
    const t = floatText(Number(v))
    return /[.eE]/.test(t) ? t : `${t}.`
  }
  if (typeof v === 'number') {
    // An integer literal keeps its text; a float one prints with a decimal point (0.0 is 0., 1e8 is 100000000.).
    // A negative zero prints as 0: the server keeps the integer value, not the sign.
    if (raw !== undefined && /^-?\d+$/.test(raw)) return Number(raw) === 0 ? '0' : raw
    if (raw !== undefined && (/[.eE]/.test(raw) || /^[-+]?0[xX]/.test(raw))) {
      if (Object.is(v, -0)) return '-0.'
      const t = floatText(v)
      return /[.eE]/.test(t) ? t : `${t}.`
    }
    return floatText(v)
  }
  return String(v)
}

/** From 24.8 the analyzer hides the constant arguments of functions with secrets (keys, IVs) in the column name. */
let secretArgNames = false
export const setSecretArgNames = (on: boolean): void => {
  secretArgNames = on
}

/** encrypt/decrypt and the MySQL AES pair: every argument after the mode is secret. */
const SECRET_FUNCTIONS = new Set(['encrypt', 'decrypt', 'aes_encrypt_mysql', 'aes_decrypt_mysql', 'trydecrypt'])
/** The mask ids are per query: each distinct hidden constant gets the next number, starting at 1. */
let secretMasks = new Map<string, number>()
let secretMaskSeq = 0
const secretMask = (key: string): number => {
  let id = secretMasks.get(key)
  if (id === undefined) {
    id = ++secretMaskSeq
    secretMasks.set(key, id)
  }
  return id
}

let aliasNames = true
/** 26.x prints a literal inside a CAST to a 128/256-bit integer as a quoted field. */
let wideCastQuoted = false
export const setWideCastQuoted = (on: boolean): void => {
  wideCastQuoted = on
}
/** Before 24.8 the name keeps each array element's own type ([1, 2., 3]); later it prints the common type ([1., 2., 3.]). */
let arrayCommon = true
export const setArrayCommonNames = (on: boolean): void => {
  arrayCommon = on
}
const OLD_PLANNER_NAMES: Record<string, string> = {
  ln: 'log',
  regexp_matches: 'match',
  regexp_replace: 'replaceRegexpAll',
  timediff: 'TimeDiff',
  positive_modulo: 'positiveModulo',
  inet_ntoa: 'IPv4NumToString',
  inet_aton: 'IPv4StringToNum',
  inet6_ntoa: 'IPv6NumToString',
  inet6_aton: 'IPv6StringToNum',
  // MySQL dialect spellings print as the ClickHouse function behind them.
  hour: 'toHour',
  minute: 'toMinute',
  second: 'toSecond',
  day: 'toDayOfMonth',
  dayofmonth: 'toDayOfMonth',
  dayofweek: 'toDayOfWeek',
  dayofyear: 'toDayOfYear',
  month: 'toMonth',
  quarter: 'toQuarter',
  year: 'toYear',
  last_day: 'toLastDayOfMonth',
  first_value: 'first_value',
  last_value: 'last_value',
  argmaxifornull: 'argMaxOrNullIf',
}

/** The analyzer names a nested alias by its name; the old planner inlines the expression. */
export const setAliasNames = (on: boolean): void => {
  aliasNames = on
}

// The mask ids are per top-level name: a nested name keeps the map of the call it belongs to.
const nameOfExpr = (e: Expr): string => nameOf(e, sub, !aliasNames)
const sub = (e: Expr): string => (aliasNames ? e.alias : undefined) ?? nameOfExpr(e)

/**
 * if() calls the compiler folded to one branch because the other one cannot be analyzed.
 * The name follows the fold, so a nested if() folds too.
 */
const foldedIf = new WeakMap<Expr, Expr>()
export const noteFoldedIf = (e: Expr, chosen: Expr): void => {
  foldedIf.set(e, chosen)
}

const isLit = (x: Expr): boolean => x.k === 'lit' || ((x.k === 'array' || x.k === 'tuple') && x.items.every(isLit))
/** An array literal with a NULL is parsed as the array() function, so `::` does not quote it. */
const hasNull = (x: Expr): boolean => (x.k === 'lit' ? x.v === null : (x.k === 'array' || x.k === 'tuple') && x.items.some(hasNull))

/** The aliases in scope, to see through a name that stands for a constant (the analyzer resolves them). */
let nameAliases: Map<string, Expr> = new Map()
/** How a qualified column id is displayed: the short name unless the qualifier is needed for a clash. */
let displayId: (parts: string[]) => string | null = () => null
function constLike(x: Expr, depth = 0): boolean {
  if (isLit(x)) return true
  if (depth > 20) return false
  if (x.k === 'id' && x.parts.length === 1) {
    const a = nameAliases.get(x.parts[0] as string)
    return a !== undefined && a !== x && constLike(a, depth + 1)
  }
  if (x.k === 'cast') return constLike(x.e, depth + 1)
  if (x.k === 'fn') return x.args.every((y) => constLike(y, depth + 1))
  return false
}

export function exprName(e: Expr, aliases: Map<string, Expr> = new Map(), display?: (parts: string[]) => string | null): string {
  secretMasks = new Map()
  secretMaskSeq = 0
  nameAliases = aliases
  displayId = display ?? (() => null)
  return nameOfExpr(e)
}

/** The old planner names a column by the expression with its aliases inlined. */
export function exprNameInlined(e: Expr, aliases: Map<string, Expr>, display: (parts: string[]) => string | null = () => null): string {
  secretMasks = new Map()
  secretMaskSeq = 0
  displayId = display
  nameAliases = new Map()
  const seen = new Set<string>()
  const shadow = new Set<string>()
  // The alias inlined at an argument, without expanding it for the caller.
  const resolve = (y: Expr): Expr => {
    if (y.k === 'id' && y.parts.length === 1) {
      const name = y.parts[0] as string
      const a = aliases.get(name)
      if (a && a.k !== 'subq' && !seen.has(name) && !shadow.has(name)) return a
    }
    return y
  }
  // The old planner rewrites a few aggregate calls before naming them:
  // uniq(toString(x)) is uniq(x), and a distributive aggregate over arithmetic moves outside.
  const rewriteAgg = (x: Expr): string | null => {
    if (x.k !== 'fn' || x.params) return null
    if (/^uniq(Combined|Combined64|Exact|HLL12|Theta)?$/i.test(x.name)) {
      const a = x.args.map((y) => (y.k === 'fn' && /^toString$/i.test(y.name) && y.args.length === 1 ? (y.args[0] as Expr) : y))
      if (a.some((y, i) => y !== x.args[i])) return `${x.name}(${a.map(go).join(', ')})`
    }
    if (x.args.length !== 1) return null
    const arg = resolve(x.args[0] as Expr)
    if (arg.k !== 'fn') return null
    if (/^(sum|min|max|avg)$/i.test(x.name) && /^(plus|minus|multiply|divide)$/i.test(arg.name) && arg.args.length === 2) {
      const [p, q] = arg.args as [Expr, Expr]
      if (q.k === 'lit') return `${arg.name}(${x.name.toLowerCase()}(${go(p)}), ${go(q)})`
    }
    return null
  }
  const go = (x: Expr): string => {
    // A literal condition is folded before the column is named (NULL is not).
    if (x.k === 'fn' && /^if$/i.test(x.name) && x.args.length === 3 && x.args[0]?.k === 'lit' && x.args[0].v !== null) {
      const c = x.args[0].v
      const chosen = c && c !== 0 && c !== '' ? x.args[1] : x.args[2]
      if (chosen) return go(chosen)
    }
    const rewritten = rewriteAgg(x)
    if (rewritten) return rewritten
    if (x.k === 'lambda') {
      const saved = x.params.map((p) => [p, shadow.has(p)] as const)
      for (const p of x.params) shadow.add(p)
      try {
        return nameOf(x, go, true, resolve)
      } finally {
        for (const [p, had] of saved) if (!had) shadow.delete(p)
      }
    }
    if (x.k === 'id' && x.parts.length === 1) {
      const name = x.parts[0] as string
      const a = aliases.get(name)
      // A subquery alias keeps its name: the old planner names it after the alias.
      if (a && a.k !== 'subq' && !seen.has(name) && !shadow.has(name)) {
        seen.add(name)
        try {
          return go(a)
        } finally {
          seen.delete(name)
        }
      }
    }
    return nameOf(x, go, true, resolve)
  }
  const top = e.k === 'fn' ? rewriteAgg(e) : null
  if (top) return top
  return e.k === 'fn' && /^if$/i.test(e.name) && e.args.length === 3 && e.args[0]?.k === 'lit' && e.args[0].v !== null ? go(e) : nameOf(e, go, true)
}

function nameOf(e: Expr, sub: (e: Expr) => string, old = false, resolve: (e: Expr) => Expr = (x) => x): string {
  // What the old planner treats as a literal inside an array: literals, tuple constructors and text that renders as one.
  // An alias is inlined first, so `[x]` with x = [[(1., 1.)]] prints as a nested literal.
  const litEl = (x: Expr): boolean => {
    const y = resolve(x)
    return isLit(y) || (y.k === 'fn' && /^tuple$/i.test(y.name)) || /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(sub(x)) || /^'.*'$/s.test(sub(x))
  }
  switch (e.k) {
    case 'lit':
      return lit(e.v, e.raw)
    case 'id':
      return displayId(e.parts) ?? e.parts.join('.')
    case 'star':
      return '*'
    case 'columns':
      return `COLUMNS('${e.re}')`
    case 'param':
      return `_CAST(${e.name}, '${e.type}')`
    case 'array': {
      // The name prints each element after conversion to the array's common type:
      // a float element turns the integer ones into floats too ([1, 2., 3] is [1., 2., 3.]).
      const floatish = arrayCommon && e.items.some((x) => x.k === 'lit' && typeof x.v === 'number' && (!Number.isInteger(x.v) || /[.eE]/.test(x.raw ?? '')))
      const el = (x: Expr): string => {
        // Elements print as their common type's values: Bool is 1/0 inside an array.
        if (x.k === 'lit' && typeof x.v === 'boolean') return x.v ? '1' : '0'
        if (floatish && x.k === 'lit' && typeof x.v === 'number' && Number.isInteger(x.v) && !/[.eE]/.test(x.raw ?? '')) {
          const t = floatText(x.v)
          return /[.eE]/.test(t) ? t : `${t}.`
        }
        return sub(x)
      }
      const items = e.items.map(el).join(', ')
      // The old planner writes a non-literal array as the array() call.
      return old && !e.items.every(litEl) ? `array(${items})` : `[${items}]`
    }
    case 'tuple': {
      const items = e.items.map(sub).join(', ')
      // A one-element tuple holding a tuple keeps the tuple() call to stay unambiguous.
      if (old && e.items.length === 1 && e.items[0]?.k === 'tuple') return `tuple(${items})`
      // The old planner writes a non-literal tuple as the tuple() call.
      return old && !e.items.every(isLit) ? `tuple(${items})` : `(${items})`
    }
    case 'subq':
      return `_subquery_${e.n ?? 1}`
    case 'cast':
      return castName(e, sub, old)
    case 'lambda':
      return `lambda(tuple(${e.params.join(', ')}), ${sub(e.body)})`
    case 'case': {
      // The old planner folds literal conditions of a searched CASE.
      if (old && !e.base) {
        let whens = e.whens
        while (whens.length) {
          const [w] = whens[0] as [Expr, Expr]
          if (w.k !== 'lit' || w.v === null) break
          if (w.v) return sub((whens[0] as [Expr, Expr])[1])
          whens = whens.slice(1)
        }
      }
      // A CASE with a base is named caseWithExpression; a searched CASE stays multiIf.
      if (e.base) {
        const parts = [sub(e.base), ...e.whens.flatMap(([w, t]) => [sub(w), sub(t)])]
        // The implicit default is the NULL the planner passes as the last argument.
        parts.push(e.else ? sub(e.else) : 'NULL')
        return `caseWithExpression(${parts.join(', ')})`
      }
      // The old planner writes a single WHEN with an ELSE as if().
      if (old && e.whens.length === 1 && e.else) {
        const [w, t] = e.whens[0] as [Expr, Expr]
        return `if(${sub(w)}, ${sub(t)}, ${sub(e.else)})`
      }
      return `multiIf(${e.whens
        .flatMap(([w, t]) => [sub(w), sub(t)])
        .concat(e.else ? [sub(e.else)] : ['NULL'])
        .join(', ')})`
    }
    case 'fn': {
      const folded = foldedIf.get(e)
      if (folded) return sub(folded)
      // The old planner folds multiIf() with a literal condition and writes a three-argument one as if().
      if (old && /^multiIf$/i.test(e.name) && e.args[0]?.k === 'lit' && e.args[0].v !== null) {
        const chosen = e.args[0].v ? e.args[1] : e.args[2]
        if (chosen) return sub(chosen)
      }
      // A negated literal cast is named with the sign inside the CAST argument.
      if (/^negate$/i.test(e.name) && e.args.length === 1) {
        const a = e.args[0]
        if (a && a.k === 'cast' && a.e.k === 'lit' && !a.e.alias) {
          const v = a.e.v
          if (typeof v === 'number' || typeof v === 'bigint') {
            const raw = a.e.raw === undefined ? undefined : a.e.raw.startsWith('-') ? a.e.raw.slice(1) : `-${a.e.raw}`
            return nameOf({ ...a, e: { ...a.e, v: -v, raw } }, sub, old)
          }
          if (typeof v === 'string') return nameOf({ ...a, e: { ...a.e, v: v.startsWith('-') ? v.slice(1) : `-${v}` } }, sub, old)
        }
      }
      // EXISTS (subquery) is named as the server's in(1, subquery) rewrite.
      if (/^exists$/i.test(e.name) && e.args.length === 1 && e.args[0]?.k === 'subq') return `in(1, ${sub(e.args[0])})`
      let name = old && /^multiIf$/i.test(e.name) && e.args.length === 3 ? 'if' : e.name
      if (e.distinct) {
        // The analyzer keeps countDistinct; the old planner names it uniqExact and puts Distinct
        // before the -If combinator (sumIf(DISTINCT ...) is sumDistinctIf).
        if (aliasNames) name = /^count$/i.test(e.name) ? 'countDistinct' : `${e.name}Distinct`
        else {
          const m = /^count(.*)$/i.exec(e.name)
          name = m && !/State$/.test(e.name) ? `uniqExact${m[1]}` : /If$/.test(e.name) ? `${e.name.slice(0, -2)}DistinctIf` : `${e.name}Distinct`
        }
      }
      // The old planner shows globalIn as in(), but keeps the name of the *IgnoreSet variants.
      if (!aliasNames && /^global(In|NotIn|NullIn|NotNullIn)$/i.test(name)) name = name.slice(6, 7).toLowerCase() + name.slice(7)
      const params = e.params ? `(${e.params.map(sub).join(', ')})` : ''
      // arrayElement constant-folds its first argument, so a cast array literal there
      // is named by the folded value, which the server dumps without spaces.
      const secret = secretArgNames && SECRET_FUNCTIONS.has(e.name.toLowerCase())
      const args = e.args
        .map((x, i) => {
          // A secret constant argument (a key or IV) is named by its mask id, never by its value.
          if (secret && i >= 1 && constLike(x)) return `[HIDDEN id: ${secretMask(sub(x))}]`
          if (i === 0 && /^arrayElement$/i.test(e.name) && x.k === 'cast' && x.e.k === 'array' && !hasNull(x.e) && x.e.items.every(isLit))
            return castName(x, sub, old, true)
          // The old planner prints a numeric string index of tupleElement as a number.
          if (old && i === 1 && /^tupleElement$/i.test(e.name) && x.k === 'lit' && typeof x.v === 'string' && /^\d+$/.test(x.v)) return x.v
          return sub(x)
        })
        .join(', ')
      // The old planner shows a few functions under their ClickHouse name, not the alias written.
      if (!aliasNames) name = OLD_PLANNER_NAMES[name.toLowerCase()] ?? name
      // The old planner rewrites count(<integer literal>) to count().
      if (!aliasNames && !params && /^count$/i.test(e.name) && e.args.length === 1) {
        const only = e.args[0]
        if (only?.k === 'lit' && typeof only.v === 'number' && !only.alias) return 'count()'
      }
      // sum of the literal 1 is count() times 1, which the old planner names count().
      if (!aliasNames && !params && /^sum$/i.test(e.name) && e.args.length === 1) {
        const only = e.args[0]
        if (only?.k === 'lit' && only.v === 1 && !only.alias) return 'count()'
      }
      // array()/tuple() like their literals; the old planner folds literal arguments only.
      if (!params && /^array$/i.test(name) && (aliasNames || e.args.every(litEl))) return `[${args}]`
      if (!params && /^tuple$/i.test(name) && (aliasNames || (e.args.length !== 1 && e.args.every(litEl)))) return `(${args})`
      const base = `${name}${params}(${args})`
      if (!e.over) return base
      // A bare named window prints without parentheses.
      return e.over.ref && !e.over.partitionBy.length && !e.over.orderBy.length && !e.over.frame
        ? `${base} OVER ${e.over.ref}`
        : `${base} OVER (${windowName(e.over)})`
    }
  }
}

/** Name of a CAST expression; `compact` joins an all-literal array without spaces. */
function castName(e: Expr & { k: 'cast' }, sub: (e: Expr) => string, _old: boolean, compact = false): string {
  // `x::T` prints literal operands (and tuple/array literals) as a string field; everything else stays an expression.
  // Elements keep their own literal form here: [-1.1, 2, -3] is not re-typed like a bare array argument.
  // Booleans print as 1/0 and are not literals there: [true, false] is array(true, false), which stays unquoted.
  const boolInArray = e.e.k === 'array' && e.e.items.some((x) => x.k === 'lit' && typeof x.v === 'boolean')
  let inner =
    e.e.k === 'array' && e.e.items.every(isLit)
      ? `[${e.e.items.map((x) => (x.k === 'lit' && typeof x.v === 'boolean' ? (x.v ? '1' : '0') : sub(x))).join(compact ? ',' : ', ')}]`
      : // A literal keeps the exact text it was written with inside a CAST, even past 64 bits.
        e.e.k === 'lit' && typeof e.e.v === 'bigint' && e.e.raw !== undefined && /^-?\d+$/.test(e.e.raw)
        ? e.e.raw
        : // A float literal keeps the text it was written with inside a CAST (0.0 is not shortened to 0.).
          e.e.k === 'lit' && typeof e.e.v === 'number' && e.e.raw !== undefined && /[.eE]/.test(e.e.raw)
          ? e.e.raw
          : sub(e.e)
  // A tuple operand of `::` keeps the exact source text it was written with.
  if (e.e.k === 'tuple' && e.raw !== undefined) inner = e.raw
  // From 26.x a wide-integer CAST quotes its literal too (a negative one stays an expression, unquoted).
  const wide =
    wideCastQuoted &&
    (/^(U?Int)(128|256)$/.test(e.type) || /Decimal/.test(e.type)) &&
    !(e.e.k === 'lit' && typeof e.e.raw === 'string' && e.e.raw.startsWith('-'))
  if (
    (e.op || wide) &&
    (e.e.k === 'lit' || e.e.k === 'tuple' || (e.e.k === 'array' && !hasNull(e.e) && !boolInArray && e.e.items.every(isLit))) &&
    inner !== 'NULL' &&
    !/^'.*'$/s.test(inner)
  )
    inner = `'${inner.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  // The type argument is named as written, with ClickHouse's argument separator: an alias or
  // identifier keeps its name, a literal type gets a space after each comma.
  const type = e.typeExpr ? sub(e.typeExpr) : `'${spacedType(e.type).replace(/[\\']/g, '\\$&')}'`
  return `CAST(${inner}, ${type})`
}

/** Type text as the server names it: `, ` between args, outside quoted enum bodies. */
function spacedType(s: string): string {
  let out = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (quoted && c === '\\') {
      out += c + (s[i + 1] ?? '')
      i++
      continue
    }
    if (c === "'") quoted = !quoted
    out += c
    if (c === ',' && !quoted && s[i + 1] !== ' ') out += ' '
  }
  return out
}

function windowName(w: NonNullable<(Expr & { k: 'fn' })['over']>): string {
  const parts: string[] = []
  if (w.ref) parts.push(w.ref)
  if (w.partitionBy.length) parts.push(`PARTITION BY ${w.partitionBy.map(sub).join(', ')}`)
  if (w.orderBy.length) parts.push(`ORDER BY ${w.orderBy.map((o) => `${sub(o.e)}${o.desc ? ' DESC' : ' ASC'}`).join(', ')}`)
  if (w.frame) {
    const bound = (b: NonNullable<typeof w.frame>['start'], start: boolean): string => {
      if (b.kind === 'unbounded') return `UNBOUNDED ${start ? 'PRECEDING' : 'FOLLOWING'}`
      if (b.kind === 'current') return 'CURRENT ROW'
      const off = b as { kind: 'preceding' | 'following'; n: number; raw?: string }
      return `${lit(off.n, off.raw)} ${off.kind === 'preceding' ? 'PRECEDING' : 'FOLLOWING'}`
    }
    parts.push(`${w.frame.unit} BETWEEN ${bound(w.frame.start, true)} AND ${bound(w.frame.end, false)}`)
  }
  return parts.join(' ')
}
