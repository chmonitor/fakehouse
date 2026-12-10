import { expect, test } from 'bun:test'
import { query } from './http'

// Clients branch on error codes. A function the real server has must never
// look unknown (46): that tells the user it does not exist in ClickHouse.
const code = async (sql: string, version = '25.8') => {
  const r = await query(sql, { headers: { 'X-ClickHouse-Version': version } })
  return Number(/Code: (\d+)\./.exec(r.body)?.[1])
}

test('a function fakehouse lacks but ClickHouse has is error 48, not 46', async () => {
  // pointInPolygon exists on every recorded version; fakehouse does not implement it.
  expect(await code('SELECT pointInPolygon((0, 0), [(0, 0), (1, 0), (1, 1)])')).toBe(48)
})

test('calling an existing function without its arguments is error 42', async () => {
  expect(await code('SELECT pointInPolygon()')).toBe(42)
})

test('a function no ClickHouse version has stays error 46', async () => {
  expect(await code('SELECT noSuchFunctionAnywhere(1)')).toBe(46)
})

test('wrong argument kinds are error 43, not an internal error', async () => {
  // arrayZip over a string fails inside the implementation; ClickHouse rejects it while analysing.
  expect(await code("SELECT arrayZip('a', 'b')")).toBe(43)
})
