import { describe, expect, test } from 'bun:test'
import { clickhouseBlocks } from '../../src/compress'
import { handle } from '../../src/index'

// Checksums are CityHash CH128 of the framed block, recorded from `clickhouse-compressor --none`
// over the same bytes (the alphabet repeated). A CityHash128 port fails these.
const CHECKSUMS: [number, string][] = [
  [1, 'aae4a0ee4d2cda1f3680255803d4ec7a'],
  [17, 'ba31d94524f808b65f25b84f9413cf81'],
  [100, 'a4767bf57d42d52e631db44b3bab97f0'],
  [200, '7e47e72018c188b59c68082e012515c7'],
  [1024, 'c4405936cbb12ab9d8b5bacff7f4e800'],
]

const alphabet = (n: number) => {
  const unit = 'abcdefghijklmnopqrstuvwxyz012345'
  return new TextEncoder().encode(unit.repeat(Math.ceil(n / unit.length)).slice(0, n))
}

/** Payloads of a NONE frame. Throws if the method or the sizes are not what ch-go accepts. */
function nonePayloads(frame: Uint8Array): Uint8Array {
  const out: number[] = []
  const v = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  let i = 0
  while (i < frame.length) {
    if (frame[i + 16] !== 0x02) throw new Error(`method 0x${frame[i + 16]?.toString(16)}`)
    const raw = v.getUint32(i + 17, true)
    const data = v.getUint32(i + 21, true)
    const payload = frame.subarray(i + 25, i + 16 + raw)
    if (payload.length !== data) throw new Error(`size ${payload.length} != ${data}`)
    out.push(...payload)
    i += 16 + raw
  }
  if (i !== frame.length) throw new Error('trailing bytes')
  return Uint8Array.from(out)
}

describe('compress=1 blocks', () => {
  test('NONE frames match clickhouse-compressor checksums', () => {
    expect(clickhouseBlocks(new Uint8Array()).length).toBe(0)
    for (const [n, sum] of CHECKSUMS) {
      const frame = clickhouseBlocks(alphabet(n))
      expect(Buffer.from(frame.subarray(0, 16)).toString('hex')).toBe(sum)
      expect(Buffer.from(nonePayloads(frame)).equals(Buffer.from(alphabet(n)))).toBe(true)
    }
  })

  test('a body longer than the block size is several blocks', () => {
    const raw = alphabet(25)
    const frame = clickhouseBlocks(raw, 10)
    expect(Buffer.from(nonePayloads(frame)).equals(Buffer.from(raw))).toBe(true)
    // 10 + 10 + 5, each with a 25-byte header.
    expect(frame.length).toBe(25 * 3 + 25)
  })

  test('the HTTP response is framed, and so is an error body', async () => {
    const url = new URL('http://fakehouse.test/?compress=1')
    const res = await handle(new Request(url, { method: 'POST', body: 'SELECT 1' }), { MOCK_CLICKHOUSE_VERSION: '25.8', INSTANCES: '1' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBeNull()
    const body = new Uint8Array(await res.arrayBuffer())
    expect(Buffer.from(nonePayloads(body)).toString('utf8')).toBe('1\n')

    const bad = await handle(new Request(url, { method: 'POST', body: 'SELECT * FROM default.no_such_table' }), {
      MOCK_CLICKHOUSE_VERSION: '25.8',
      INSTANCES: '1',
    })
    expect(bad.status).toBe(404)
    const err = new TextDecoder().decode(nonePayloads(new Uint8Array(await bad.arrayBuffer())))
    expect(err.startsWith('Code: 60.')).toBe(true)
  })
})
