// Type conversions: toFixedString, toDecimal*, toInt128/256, toUInt128/256, *OrDefault, reinterpretAs*, makeDate*, bin, unhex.
// Import values only from ../../types and ../values; import types from ../functions with `import type` (it imports this file).
import type { ScalarDef } from '../functions'

export const CONVERT_FUNCTIONS: Record<string, ScalarDef> = {}
