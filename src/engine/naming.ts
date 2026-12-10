/** Column names for unaliased expressions, as ClickHouse derives them. */

import type { Expr } from '../sql/ast'

function lit(v: unknown, raw?: string): string {
  if (v === null) return 'NULL'
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'number' && Number.isNaN(v)) return 'nan'
  if (typeof v === 'number' && !Number.isFinite(v)) return v > 0 ? 'inf' : '-inf'
  if (raw !== undefined && /^-?\d+$/.test(raw)) return raw
  return String(v)
}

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
      return `[${e.items.map(exprName).join(', ')}]`
    case 'tuple':
      return `(${e.items.map(exprName).join(', ')})`
    case 'subq':
      return '_subquery'
    case 'cast':
      return `CAST(${exprName(e.e)}, '${e.type}')`
    case 'lambda':
      return `lambda(tuple(${e.params.join(', ')}), ${exprName(e.body)})`
    case 'case':
      return `multiIf(${e.whens
        .flatMap(([w, t]) => [exprName(w), exprName(t)])
        .concat(e.else ? [exprName(e.else)] : ['NULL'])
        .join(', ')})`
    case 'fn': {
      const name = e.distinct && /^count$/i.test(e.name) ? 'countDistinct' : e.name
      const params = e.params ? `(${e.params.map(exprName).join(', ')})` : ''
      const base = `${name}${params}(${e.args.map(exprName).join(', ')})`
      return e.over ? `${base} OVER (${windowName(e.over)})` : base
    }
  }
}

function windowName(w: NonNullable<(Expr & { k: 'fn' })['over']>): string {
  const parts: string[] = []
  if (w.ref) parts.push(w.ref)
  if (w.partitionBy.length) parts.push(`PARTITION BY ${w.partitionBy.map(exprName).join(', ')}`)
  if (w.orderBy.length) parts.push(`ORDER BY ${w.orderBy.map((o) => `${exprName(o.e)}${o.desc ? ' DESC' : ' ASC'}`).join(', ')}`)
  return parts.join(' ')
}
