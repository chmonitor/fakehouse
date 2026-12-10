// Hash functions: xxHash*, murmurHash*, cityHash64, farmHash64, sipHash*, halfMD5, javaHash, ....
// Import values only from ../../types and ../values; import types from ../functions with `import type` (it imports this file).
import type { ScalarDef } from '../functions'

export const HASH_FUNCTIONS: Record<string, ScalarDef> = {}
