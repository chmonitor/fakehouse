import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Oracle } from '../../scripts/lib/compare'

export const VERSIONS = ['23.3', '24.8', '25.8', '26.10'] as const

export type OracleFile = Oracle & {
  formatSamples: NonNullable<Oracle['formatSamples']>
  errorSamples: NonNullable<Oracle['errorSamples']>
}

export const loadOracle = (v: string): OracleFile => JSON.parse(readFileSync(join(import.meta.dir, '../../corpus/oracle', `${v}.json`), 'utf8')) as OracleFile
