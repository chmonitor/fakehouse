import { parse } from '../src/sql/parser'
import { loadCorpus } from './lib/corpus'
const c = loadCorpus()
const fns = new Map<string, number>()
const tfs = new Map<string, number>()
const walk = (n: any) => {
  if (!n || typeof n !== 'object') return
  if (Array.isArray(n)) return n.forEach(walk)
  if (n.k === 'fn') fns.set(n.name + (n.params ? '(p)' : '') + (n.over ? '#over' : ''), (fns.get(n.name) ?? 0) + 1)
  if (n.k === 'func') tfs.set(n.name, (tfs.get(n.name) ?? 0) + 1)
  for (const v of Object.values(n)) walk(v)
}
for (const q of c.queries) for (const s of typeof q.sql === 'string' ? [q.sql] : q.sql.map((v) => v.sql)) walk(parse(s))
console.log([...fns.keys()].sort().join(' '))
console.log('TABLE FUNCS', [...tfs.entries()].join(' '))
