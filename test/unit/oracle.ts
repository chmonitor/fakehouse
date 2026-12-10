import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const VERSIONS = ['23.3', '24.8', '25.8', '26.10'] as const
// biome-ignore lint/suspicious/noExplicitAny: oracle JSON is checked by the compare helpers
export const loadOracle = (v: string): any => JSON.parse(readFileSync(join(import.meta.dir, '../../corpus/oracle', `${v}.json`), 'utf8'))
