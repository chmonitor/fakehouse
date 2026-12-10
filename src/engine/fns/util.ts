// Helpers shared by the function families in this directory.
import { T } from '../../types'

export const S = T('String')
export const F64 = T('Float64')
export const U32 = T('UInt32')
export const U64 = T('UInt64')
export const AS = T('Array(String)')
export const enc = new TextEncoder()
export const MONTHS = 'January February March April May June July August September October November December'.split(' ')

/** A bigint as a number when it is exactly representable, else unchanged. */
export const narrow = (n: bigint): number | bigint => (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n)
