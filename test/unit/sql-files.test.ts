import { expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Each recorded SQL oracle needs its test file in test/sql, or that version's baseline is never checked.
test('every SQL oracle version has a test file', () => {
  const dir = join(import.meta.dir, '../../corpus/sql/oracle')
  const versions = existsSync(dir) ? readdirSync(dir).map((f) => f.replace(/\.json$/, '')) : []
  expect(versions.filter((v) => !existsSync(join(import.meta.dir, `../sql/${v}.test.ts`)))).toEqual([])
})
