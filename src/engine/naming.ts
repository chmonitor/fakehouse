/** Column names for unaliased expressions, as ClickHouse derives them. */

import type { Expr } from '../sql/ast'
import { floatText } from './text'

function lit(v: unknown, raw?: string): string {
  if (v === null) return 'NULL'
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\0/g, '\\0')}'`
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'number' && Number.isNaN(v)) return 'nan'
  if (typeof v === 'number' && !Number.isFinite(v)) return v > 0 ? 'inf' : '-inf'
  if (raw !== undefined && /^-?\d+$/.test(raw)) return raw
  return typeof v === 'number' ? floatText(v) : String(v)
}

/** A nested `expr AS x` is written as x. */
let aliasNames = true

/** The analyzer names a nested alias by its name; the old planner inlines the expression. */
export const setAliasNames = (on: boolean): void => {
  aliasNames = on
}

const sub = (e: Expr): string => (aliasNames ? e.alias : undefined) ?? exprName(e)

export function exprName(e: Expr): string {
  switch (e.k) {
    case 'lit':
      return lit(e.v, e.raw)
    case 'id':
      return e.parts.join('.')
    case 'star':
      return '*'
    case 'columns':
      return `COLUMNS('${e.re}')`
    case 'param':
      return `_CAST(${e.name}, '${e.type}')`
    case 'array':
      return `[${e.items.map(sub).join(', ')}]`
    case 'tuple':
      return `(${e.items.map(sub).join(', ')})`
    case 'subq':
      return '_subquery'
    case 'cast':
      return `CAST(${sub(e.e)}, '${e.type.replace(/[\\']/g, '\\$&')}')`
    case 'lambda':
      return `lambda(tuple(${e.params.join(', ')}), ${sub(e.body)})`
    case 'case':
      return `multiIf(${e.whens
        .flatMap(([w, t]) => [sub(w), sub(t)])
        .concat(e.else ? [sub(e.else)] : ['NULL'])
        .join(', ')})`
    case 'fn': {
      const name = e.distinct ? (/^count$/i.test(e.name) ? 'countDistinct' : `${e.name}Distinct`) : e.name
      const params = e.params ? `(${e.params.map(sub).join(', ')})` : ''
      const base = `${name}${params}(${e.args.map(sub).join(', ')})`
      return e.over ? `${base} OVER (${windowName(e.over)})` : base
    }
  }
}

function windowName(w: NonNullable<(Expr & { k: 'fn' })['over']>): string {
  const parts: string[] = []
  if (w.ref) parts.push(w.ref)
  if (w.partitionBy.length) parts.push(`PARTITION BY ${w.partitionBy.map(sub).join(', ')}`)
  if (w.orderBy.length) parts.push(`ORDER BY ${w.orderBy.map((o) => `${sub(o.e)}${o.desc ? ' DESC' : ' ASC'}`).join(', ')}`)
  return parts.join(' ')
}
