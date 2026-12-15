import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(import.meta.dir, '../../src')
// Anything that could reach the network from the Worker. fakehouse is demo-only.
const OUTBOUND = /\b(?:fetch|connect)\s*\(|new\s+(?:WebSocket|XMLHttpRequest)\b|['"]node:(?:http|https|net|tls|dgram)['"]|(?:Bun|Deno)\.connect\b/

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return sources(p)
    return e.name.endsWith('.ts') ? [p] : []
  })
}

describe('worker isolation', () => {
  test('the Worker source makes no outbound calls', () => {
    const hits = sources(SRC).flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .flatMap((line, i) => (OUTBOUND.test(line) ? [`${f.slice(SRC.length + 1)}:${i + 1}: ${line.trim()}`] : []))
    )
    expect(hits).toEqual([])
  })
})
