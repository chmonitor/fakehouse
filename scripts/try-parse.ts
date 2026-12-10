import { parse } from '../src/sql/parser'
import { loadCorpus } from './lib/corpus'
const c = loadCorpus()
let ok = 0
const fails: string[] = []
for (const q of c.queries) {
  const sqls = typeof q.sql === 'string' ? [q.sql] : q.sql.map((v) => v.sql)
  for (const [i, s] of sqls.entries()) {
    try { parse(s); ok++ } catch (e) { fails.push(`${q.id}[${i}]: ${(e as Error).message.slice(0, 200)}`) }
  }
}
console.log(ok, 'ok', fails.length, 'fail')
console.log(fails.slice(0, 40).join('\n'))
