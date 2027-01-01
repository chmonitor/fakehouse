import { expect, test } from 'bun:test'
import { parseClusterConfig } from '../../src/cluster'
import { runSql } from '../../src/engine/run'
import { DateTime64Value } from '../../src/engine/values'
import { json, query } from './http'

// Clients branch on error codes. A function the real server has must never
// look unknown (46): that tells the user it does not exist in ClickHouse.
const code = async (sql: string, version = '25.8') => {
  const r = await query(sql, { headers: { 'X-ClickHouse-Version': version } })
  return Number(/Code: (\d+)\./.exec(r.body)?.[1])
}

test('a function fakehouse lacks but ClickHouse has is error 48, not 46', async () => {
  // h3PointDistKm exists on every recorded version and fakehouse does not define it anywhere.
  expect(await code('SELECT h3PointDistKm(1)')).toBe(48)
})

test('calling an existing function without its arguments is error 42', async () => {
  expect(await code('SELECT h3ToParent()')).toBe(42)
})

test('a function no ClickHouse version has stays error 46', async () => {
  expect(await code('SELECT noSuchFunctionAnywhere(1)')).toBe(46)
})

test('wrong argument kinds are error 43, not an internal error', async () => {
  // arrayZip over a string fails inside the implementation; ClickHouse rejects it while analysing.
  expect(await code("SELECT arrayZip('a', 'b')")).toBe(43)
})

test('Decimal values keep every digit through casts, arithmetic and text', async () => {
  // 128- and 256-bit decimals exceed a double, so a rounded representation would lose the low digits
  // of the integer casts and of the exact product.
  const r = await json(
    "SELECT toString(toInt64(toDecimal128('9223372036854775807', 6))) AS a, toString(toUInt64(toDecimal128('18446744073709551615', 0))) AS b, toDecimalString('-128.78932312332132985464123123'::Decimal128(26), 20) AS c, toDecimalString(toDecimal256(1e38, 0) * toDecimal256(1e38, 0), 0) AS d, toString(toDecimal64(999999999999999999, 0)) AS e, isDecimalOverflow(toDecimal64(999999999999999999, 0), 18) AS f"
  )
  expect(r.data).toEqual([
    {
      a: '9223372036854775807',
      b: '18446744073709551615',
      c: '-128.78932312332132985464',
      d: '9999999999999999549761964691206810981457210968052673725548729052027498266624',
      e: '999999999999999999',
      f: 0,
    },
  ])
})

test('partitionId renders integer keys as text and SipHash-128s everything else', async () => {
  const r = await json(
    "SELECT partitionId(10, 3) AS a, partitionId('hello') AS b, partitionId([1, 2, 3]) AS c, partitionId(toUUID('61f0c404-5cb3-11e7-907b-a6006ad3dba0')) AS d"
  )
  expect(r.data).toEqual([{ a: '10-3', b: '21818ffeee1ae033898614f81c7c3c75', c: '5ddc6428345b9ae5c4c7b87d1415997f', d: '48406fdb38e23228b776558b4edfa795' }])
})

test('partitionId: a Date is YYYYMMDD, a DateTime its Unix time', async () => {
  const r = await json(
    "SELECT partitionId(toDate('2024-03-15')) AS a, partitionId(toDateTime('2024-03-15 10:20:30', 'UTC')) AS b, partitionId(toDate('2024-03-15'), 7) AS c"
  )
  expect(r.data).toEqual([{ a: '20240315', b: '1710498030', c: '20240315-7' }])
})

test('Time and Time64 print as times of day, clamped to 999:59:59', async () => {
  const r = await json("SELECT toTime(37230) AS a, toTime(3.5, 2) AS b, toTime(toUInt64(18446744073709551615)) AS c, toTimeOrNull('hello') AS d", {
    headers: { 'X-ClickHouse-Version': '26.10' },
  })
  expect(r.data).toEqual([{ a: '10:20:30', b: '00:00:03.50', c: '999:59:59', d: null }])
})

test('kqlToTimespan reads a number as days and unparsable text as NULL', async () => {
  const r = await json("SELECT kqlToTimespan(1) AS a, kqlToTimespan('hello') AS b", { headers: { 'X-ClickHouse-Version': '26.10' } })
  expect(r.data).toEqual([{ a: '86400000000000', b: null }])
})

test('tokenizeQuery keeps whitespace and comments as tokens, with byte offsets', async () => {
  const r = await json(
    "SELECT arrayStringConcat(arrayMap(x -> concat(toString(x.1), ':', toString(x.2), '=', toString(x.3)), tokenizeQuery('a 1 --c')), ' ') AS t",
    { headers: { 'X-ClickHouse-Version': '26.10' } }
  )
  expect(r.data).toEqual([{ t: '0:1=BareWord 1:2=Whitespace 2:3=Number 3:4=Whitespace 4:7=Comment' }])
})

test('highlightQuery marks a statement and returns nothing for a bare expression', async () => {
  // The server highlights while parsing, so `hello` (not a statement) has no tokens.
  const r = await json(
    "SELECT arrayStringConcat(arrayMap(x -> concat(toString(x.1), ':', toString(x.2), '=', toString(x.3)), highlightQuery('SELECT sum(a) FROM t')), ' ') AS h, highlightQuery('hello') AS n",
    { headers: { 'X-ClickHouse-Version': '26.10' } }
  )
  expect(r.data).toEqual([{ h: '0:6=keyword 7:10=function 11:12=identifier 14:18=keyword 19:20=identifier', n: [] }])
})

test('toDateTime64 day.month is this year, or last year when that day is still ahead', () => {
  // Recorded on 2026-09-23 this would stay in 2026; on 2027-01-01 the same text is still in the future.
  const cluster = parseClusterConfig({ MOCK_CLICKHOUSE_VERSION: '26.10' }, '26.10')
  const now = Date.UTC(2027, 0, 1, 6, 0, 0) / 1000
  const ticks = (sql: string) => {
    const v = runSql(sql, { cluster, instance: 0, now }).rows[0]?.[0]
    if (!(v instanceof DateTime64Value)) throw new Error(`expected DateTime64, got ${typeof v}`)
    return v.ticks
  }
  expect(ticks("SELECT toDateTime64('23.9', 3, 'UTC')")).toBe(BigInt(Date.UTC(2026, 8, 23)))
  expect(ticks("SELECT toDateTime64('2.1', 3, 'UTC')")).toBe(BigInt(Date.UTC(2026, 0, 2)))
  expect(ticks("SELECT toDateTime64('01.01', 3, 'UTC')")).toBe(BigInt(Date.UTC(2027, 0, 1)))
})

test('deltaSumTimestamp keeps arrival order and sorts only a merged state', async () => {
  // Positive deltas follow the rows as they arrive. Sorting by the timestamp would
  // make this 3; a merge of the same rows, ordered by time, is a different sum.
  const plain = await json(
    'SELECT deltaSumTimestamp(x, t) AS d FROM (SELECT toUInt32(x) AS x, toUInt32(t) AS t FROM (SELECT [3, 1, 4, 2, 5] AS xs, [10, 30, 20, 40, 15] AS ts) ARRAY JOIN xs AS x, ts AS t)'
  )
  const merged = await json(
    'SELECT deltaSumTimestampMerge(state) AS d FROM (SELECT deltaSumTimestampState(value, timestamp) AS state FROM (SELECT toDate(number) AS timestamp, [4, 5, 5, 5][number - 4] AS value FROM numbers(5, 4)) UNION ALL SELECT deltaSumTimestampState(value, timestamp) AS state FROM (SELECT toDate(number) AS timestamp, [0, 4, 8, 3][number] AS value FROM numbers(1, 4)))'
  )
  expect(plain.data).toEqual([{ d: 6 }])
  expect(merged.data).toEqual([{ d: 10 }])
})

test('contingency counts empty cells from 26.1 and keeps the old n² divisor before', async () => {
  const sql = 'SELECT contingency(number, number % 3) AS c FROM numbers(10)'
  const before = await json(sql, { headers: { 'X-ClickHouse-Version': '25.8' } })
  const after = await json(sql, { headers: { 'X-ClickHouse-Version': '26.10' } })
  expect(before.data).toEqual([{ c: 0.34375250520170975 }])
  expect(after.data).toEqual([{ c: 0.816496580927726 }])
})
