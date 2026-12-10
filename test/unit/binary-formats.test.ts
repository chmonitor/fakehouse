import { describe, expect, test } from 'bun:test'
import { TYPED_SELECT } from '../../scripts/lib/samples'
import { handle } from '../../src/index'
import { VERSIONS } from './oracle'

// Expected bytes come from `clickhouse local ... FORMAT <name>` (identical on 23.3, 24.8, 25.8 and 26.10),
// stored as base64. SDKs such as clickhouse-connect parse these bytes directly.

/** TYPED_SELECT with a NULL whose hidden value is the default: ClickHouse keeps 'v' under the NULL of `if(.., NULL, 'v')`. */
const TYPED_DEFAULT_NULL = TYPED_SELECT.replace("if(number = 0, NULL, 'v') AS ns", "nullIf(if(number = 0, '', 'v'), '') AS ns")

/** Types the typed sample does not cover: nullable cells in composites, enums, IPs, wide integers, nested arrays. */
const EXTRA_SELECT =
  "SELECT\n  toDateTime(1704164645, 'Europe/Paris') AS dtp,\n  toDateTime(1704164645) AS dtn,\n  toLowCardinality(if(number = 0, NULL, 'q')) AS lcn,\n  nullIf(if(number = 0, '', 'v'), '') AS nsc,\n  toNullable(number) AS nn,\n  CAST(NULL AS Nullable(UInt8)) AS nul,\n  NULL AS nothing,\n  CAST('b', 'Enum8(\\'a\\' = 1, \\'b\\' = 2)') AS e8,\n  toIPv4('1.2.3.4') AS ip4,\n  CAST('2001:db8::1', 'IPv6') AS ip6,\n  CAST(-5, 'Int128') AS i128,\n  CAST(7, 'UInt256') AS u256,\n  CAST('ab', 'FixedString(4)') AS fs,\n  CAST(-12.5, 'Decimal(38, 3)') AS d128,\n  CAST('1960-01-01', 'Date32') AS d32,\n  CAST(-3, 'Int8') AS i8,\n  CAST(-300, 'Int16') AS i16,\n  CAST(-70000, 'Int32') AS i32,\n  [toLowCardinality('x'), 'y', 'x'] AS alc,\n  [[1, 2], [3]] AS aa,\n  [(1, 'a'), (2, 'b')] AS at\nFROM system.numbers LIMIT 3"

/** Dictionary larger than 256 entries (UInt16 indexes), nullable LowCardinality. */
const WIDE_SELECT =
  "SELECT toLowCardinality(toString(number)) AS lc300, toLowCardinality(nullIf(toString(number % 2), '0')) AS lcn FROM system.numbers LIMIT 300"

const FIXTURES = {
  typedNative:
    'FQIBbgZVSW50NjQAAAAAAAAAAAEAAAAAAAAAAnU4BVVJbnQ4AQIDdTY0BlVJbnQ2NP///////////v////////8DaTY0BUludDY01v/////////W/////////wNmNjQHRmxvYXQ2NAAAAAAAAOA/AAAAAAAA+D8DZjMyB0Zsb2F0MzIAAIA+AACAPgRmbmFuB0Zsb2F0NjQAAAAAAAD4fwAAAAAAAPh/BGZpbmYHRmxvYXQ2NAAAAAAAAPD/AAAAAAAA8P8BcwZTdHJpbmcUaGUgc2FpZCAiaGkiCXRhYgpubFwUaGUgc2FpZCAiaGkiCXRhYgpubFwCZHQIRGF0ZVRpbWUlfZNlJX2TZQFkBERhdGUMTQxNBGR0NjQURGF0ZVRpbWU2NCgzLCAnVVRDJykD2SDIjAEAAAPZIMiMAQAAAWIFVUludDgBAANkZWMORGVjaW1hbCgxOCwgMinSBAAAAAAAANIEAAAAAAAAA2FycgxBcnJheShVSW50OCkDAAAAAAAAAAYAAAAAAAAAAQIDAQIDBHNhcnINQXJyYXkoU3RyaW5nKQIAAAAAAAAABAAAAAAAAAABYQFiAWEBYgN0dXAUVHVwbGUoU3RyaW5nLCBVSW50OCkBeAF4AQEBbRJNYXAoU3RyaW5nLCBVSW50OCkBAAAAAAAAAAIAAAAAAAAAAWsBawEBAm5zEE51bGxhYmxlKFN0cmluZykBAAABdgJsYxZMb3dDYXJkaW5hbGl0eShTdHJpbmcpAQAAAAAAAAAABgAAAAAAAAIAAAAAAAAAAAJsYwIAAAAAAAAAAQEEdXVpZARVVUlEAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAA=',
  typedRB:
    'AAAAAAAAAAAB///////////W/////////wAAAAAAAOA/AACAPgAAAAAAAPh/AAAAAAAA8P8UaGUgc2FpZCAiaGkiCXRhYgpubFwlfZNlDE0D2SDIjAEAAAHSBAAAAAAAAAMBAgMCAWEBYgF4AQEBawEBAmxjAAAAAAAAAAABAAAAAAAAAAEAAAAAAAAAAv7/////////1v////////8AAAAAAAD4PwAAgD4AAAAAAAD4fwAAAAAAAPD/FGhlIHNhaWQgImhpIgl0YWIKbmxcJX2TZQxNA9kgyIwBAAAA0gQAAAAAAAADAQIDAgFhAWIBeAEBAWsBAAF2AmxjAAAAAAAAAAABAAAAAAAAAA==',
  typedRBN:
    'FQFuAnU4A3U2NANpNjQDZjY0A2YzMgRmbmFuBGZpbmYBcwJkdAFkBGR0NjQBYgNkZWMDYXJyBHNhcnIDdHVwAW0CbnMCbGMEdXVpZAAAAAAAAAAAAf//////////1v////////8AAAAAAADgPwAAgD4AAAAAAAD4fwAAAAAAAPD/FGhlIHNhaWQgImhpIgl0YWIKbmxcJX2TZQxNA9kgyIwBAAAB0gQAAAAAAAADAQIDAgFhAWIBeAEBAWsBAQJsYwAAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAL+/////////9b/////////AAAAAAAA+D8AAIA+AAAAAAAA+H8AAAAAAADw/xRoZSBzYWlkICJoaSIJdGFiCm5sXCV9k2UMTQPZIMiMAQAAANIEAAAAAAAAAwECAwIBYQFiAXgBAQFrAQABdgJsYwAAAAAAAAAAAQAAAAAAAAA=',
  typedRBNT:
    'FQFuAnU4A3U2NANpNjQDZjY0A2YzMgRmbmFuBGZpbmYBcwJkdAFkBGR0NjQBYgNkZWMDYXJyBHNhcnIDdHVwAW0CbnMCbGMEdXVpZAZVSW50NjQFVUludDgGVUludDY0BUludDY0B0Zsb2F0NjQHRmxvYXQzMgdGbG9hdDY0B0Zsb2F0NjQGU3RyaW5nD0RhdGVUaW1lKCdVVEMnKQREYXRlFERhdGVUaW1lNjQoMywgJ1VUQycpBVVJbnQ4DkRlY2ltYWwoMTgsIDIpDEFycmF5KFVJbnQ4KQ1BcnJheShTdHJpbmcpFFR1cGxlKFN0cmluZywgVUludDgpEk1hcChTdHJpbmcsIFVJbnQ4KRBOdWxsYWJsZShTdHJpbmcpFkxvd0NhcmRpbmFsaXR5KFN0cmluZykEVVVJRAAAAAAAAAAAAf//////////1v////////8AAAAAAADgPwAAgD4AAAAAAAD4fwAAAAAAAPD/FGhlIHNhaWQgImhpIgl0YWIKbmxcJX2TZQxNA9kgyIwBAAAB0gQAAAAAAAADAQIDAgFhAWIBeAEBAWsBAQJsYwAAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAL+/////////9b/////////AAAAAAAA+D8AAIA+AAAAAAAA+H8AAAAAAADw/xRoZSBzYWlkICJoaSIJdGFiCm5sXCV9k2UMTQPZIMiMAQAAANIEAAAAAAAAAwECAwIBYQFiAXgBAQFrAQABdgJsYwAAAAAAAAAAAQAAAAAAAAA=',
  extraNative:
    'FQMDZHRwCERhdGVUaW1lJX2TZSV9k2UlfZNlA2R0bghEYXRlVGltZSV9k2UlfZNlJX2TZQNsY24gTG93Q2FyZGluYWxpdHkoTnVsbGFibGUoU3RyaW5nKSkBAAAAAAAAAAAGAAAAAAAAAwAAAAAAAAAAAAFxAwAAAAAAAAAAAgIDbnNjEE51bGxhYmxlKFN0cmluZykBAAAAAXYBdgJubhBOdWxsYWJsZShVSW50NjQpAAAAAAAAAAAAAAABAAAAAAAAAAIAAAAAAAAAA251bA9OdWxsYWJsZShVSW50OCkBAQEAAAAHbm90aGluZxFOdWxsYWJsZShOb3RoaW5nKQEBATAwMAJlOBdFbnVtOCgnYScgPSAxLCAnYicgPSAyKQICAgNpcDQESVB2NAQDAgEEAwIBBAMCAQNpcDYESVB2NiABDbgAAAAAAAAAAAAAAAEgAQ24AAAAAAAAAAAAAAABIAENuAAAAAAAAAAAAAAAAQRpMTI4BkludDEyOPv////////////////////7////////////////////+////////////////////wR1MjU2B1VJbnQyNTYHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACZnMORml4ZWRTdHJpbmcoNClhYgAAYWIAAGFiAAAEZDEyOA5EZWNpbWFsKDM4LCAzKSzP//////////////////8sz///////////////////LM///////////////////wNkMzIGRGF0ZTMyu/H//7vx//+78f//Amk4BEludDj9/f0DaTE2BUludDE21P7U/tT+A2kzMgVJbnQzMpDu/v+Q7v7/kO7+/wNhbGMNQXJyYXkoU3RyaW5nKQMAAAAAAAAABgAAAAAAAAAJAAAAAAAAAAF4AXkBeAF4AXkBeAF4AXkBeAJhYRNBcnJheShBcnJheShVSW50OCkpAgAAAAAAAAAEAAAAAAAAAAYAAAAAAAAAAgAAAAAAAAADAAAAAAAAAAUAAAAAAAAABgAAAAAAAAAIAAAAAAAAAAkAAAAAAAAAAQIDAQIDAQIDAmF0G0FycmF5KFR1cGxlKFVJbnQ4LCBTdHJpbmcpKQIAAAAAAAAABAAAAAAAAAAGAAAAAAAAAAECAQIBAgFhAWIBYQFiAWEBYg==',
  extraRB:
    'JX2TZSV9k2UBAQAAAAAAAAAAAAEBAgQDAgEgAQ24AAAAAAAAAAAAAAAB+////////////////////wcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYWIAACzP//////////////////+78f///dT+kO7+/wMBeAF5AXgCAgECAQMCAQFhAgFiJX2TZSV9k2UAAXEAAXYAAQAAAAAAAAABAQIEAwIBIAENuAAAAAAAAAAAAAAAAfv///////////////////8HAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGFiAAAsz///////////////////u/H///3U/pDu/v8DAXgBeQF4AgIBAgEDAgEBYQIBYiV9k2UlfZNlAAFxAAF2AAIAAAAAAAAAAQECBAMCASABDbgAAAAAAAAAAAAAAAH7////////////////////BwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABhYgAALM///////////////////7vx///91P6Q7v7/AwF4AXkBeAICAQIBAwIBAWECAWI=',
  wideNative:
    'AqwCBWxjMzAwFkxvd0NhcmRpbmFsaXR5KFN0cmluZykBAAAAAAAAAAEGAAAAAAAALQEAAAAAAAAAATABMQEyATMBNAE1ATYBNwE4ATkCMTACMTECMTICMTMCMTQCMTUCMTYCMTcCMTgCMTkCMjACMjECMjICMjMCMjQCMjUCMjYCMjcCMjgCMjkCMzACMzECMzICMzMCMzQCMzUCMzYCMzcCMzgCMzkCNDACNDECNDICNDMCNDQCNDUCNDYCNDcCNDgCNDkCNTACNTECNTICNTMCNTQCNTUCNTYCNTcCNTgCNTkCNjACNjECNjICNjMCNjQCNjUCNjYCNjcCNjgCNjkCNzACNzECNzICNzMCNzQCNzUCNzYCNzcCNzgCNzkCODACODECODICODMCODQCODUCODYCODcCODgCODkCOTACOTECOTICOTMCOTQCOTUCOTYCOTcCOTgCOTkDMTAwAzEwMQMxMDIDMTAzAzEwNAMxMDUDMTA2AzEwNwMxMDgDMTA5AzExMAMxMTEDMTEyAzExMwMxMTQDMTE1AzExNgMxMTcDMTE4AzExOQMxMjADMTIxAzEyMgMxMjMDMTI0AzEyNQMxMjYDMTI3AzEyOAMxMjkDMTMwAzEzMQMxMzIDMTMzAzEzNAMxMzUDMTM2AzEzNwMxMzgDMTM5AzE0MAMxNDEDMTQyAzE0MwMxNDQDMTQ1AzE0NgMxNDcDMTQ4AzE0OQMxNTADMTUxAzE1MgMxNTMDMTU0AzE1NQMxNTYDMTU3AzE1OAMxNTkDMTYwAzE2MQMxNjIDMTYzAzE2NAMxNjUDMTY2AzE2NwMxNjgDMTY5AzE3MAMxNzEDMTcyAzE3MwMxNzQDMTc1AzE3NgMxNzcDMTc4AzE3OQMxODADMTgxAzE4MgMxODMDMTg0AzE4NQMxODYDMTg3AzE4OAMxODkDMTkwAzE5MQMxOTIDMTkzAzE5NAMxOTUDMTk2AzE5NwMxOTgDMTk5AzIwMAMyMDEDMjAyAzIwMwMyMDQDMjA1AzIwNgMyMDcDMjA4AzIwOQMyMTADMjExAzIxMgMyMTMDMjE0AzIxNQMyMTYDMjE3AzIxOAMyMTkDMjIwAzIyMQMyMjIDMjIzAzIyNAMyMjUDMjI2AzIyNwMyMjgDMjI5AzIzMAMyMzEDMjMyAzIzMwMyMzQDMjM1AzIzNgMyMzcDMjM4AzIzOQMyNDADMjQxAzI0MgMyNDMDMjQ0AzI0NQMyNDYDMjQ3AzI0OAMyNDkDMjUwAzI1MQMyNTIDMjUzAzI1NAMyNTUDMjU2AzI1NwMyNTgDMjU5AzI2MAMyNjEDMjYyAzI2MwMyNjQDMjY1AzI2NgMyNjcDMjY4AzI2OQMyNzADMjcxAzI3MgMyNzMDMjc0AzI3NQMyNzYDMjc3AzI3OAMyNzkDMjgwAzI4MQMyODIDMjgzAzI4NAMyODUDMjg2AzI4NwMyODgDMjg5AzI5MAMyOTEDMjkyAzI5MwMyOTQDMjk1AzI5NgMyOTcDMjk4AzI5OSwBAAAAAAAAAQACAAMABAAFAAYABwAIAAkACgALAAwADQAOAA8AEAARABIAEwAUABUAFgAXABgAGQAaABsAHAAdAB4AHwAgACEAIgAjACQAJQAmACcAKAApACoAKwAsAC0ALgAvADAAMQAyADMANAA1ADYANwA4ADkAOgA7ADwAPQA+AD8AQABBAEIAQwBEAEUARgBHAEgASQBKAEsATABNAE4ATwBQAFEAUgBTAFQAVQBWAFcAWABZAFoAWwBcAF0AXgBfAGAAYQBiAGMAZABlAGYAZwBoAGkAagBrAGwAbQBuAG8AcABxAHIAcwB0AHUAdgB3AHgAeQB6AHsAfAB9AH4AfwCAAIEAggCDAIQAhQCGAIcAiACJAIoAiwCMAI0AjgCPAJAAkQCSAJMAlACVAJYAlwCYAJkAmgCbAJwAnQCeAJ8AoAChAKIAowCkAKUApgCnAKgAqQCqAKsArACtAK4ArwCwALEAsgCzALQAtQC2ALcAuAC5ALoAuwC8AL0AvgC/AMAAwQDCAMMAxADFAMYAxwDIAMkAygDLAMwAzQDOAM8A0ADRANIA0wDUANUA1gDXANgA2QDaANsA3ADdAN4A3wDgAOEA4gDjAOQA5QDmAOcA6ADpAOoA6wDsAO0A7gDvAPAA8QDyAPMA9AD1APYA9wD4APkA+gD7APwA/QD+AP8AAAEBAQIBAwEEAQUBBgEHAQgBCQEKAQsBDAENAQ4BDwEQAREBEgETARQBFQEWARcBGAEZARoBGwEcAR0BHgEfASABIQEiASMBJAElASYBJwEoASkBKgErASwBA2xjbiBMb3dDYXJkaW5hbGl0eShOdWxsYWJsZShTdHJpbmcpKQEAAAAAAAAAAAYAAAAAAAADAAAAAAAAAAAAATEsAQAAAAAAAAACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAg==',
  wideRB:
    'ATABATEAATEBMgEBMwABMQE0AQE1AAExATYBATcAATEBOAEBOQABMQIxMAECMTEAATECMTIBAjEzAAExAjE0AQIxNQABMQIxNgECMTcAATECMTgBAjE5AAExAjIwAQIyMQABMQIyMgECMjMAATECMjQBAjI1AAExAjI2AQIyNwABMQIyOAECMjkAATECMzABAjMxAAExAjMyAQIzMwABMQIzNAECMzUAATECMzYBAjM3AAExAjM4AQIzOQABMQI0MAECNDEAATECNDIBAjQzAAExAjQ0AQI0NQABMQI0NgECNDcAATECNDgBAjQ5AAExAjUwAQI1MQABMQI1MgECNTMAATECNTQBAjU1AAExAjU2AQI1NwABMQI1OAECNTkAATECNjABAjYxAAExAjYyAQI2MwABMQI2NAECNjUAATECNjYBAjY3AAExAjY4AQI2OQABMQI3MAECNzEAATECNzIBAjczAAExAjc0AQI3NQABMQI3NgECNzcAATECNzgBAjc5AAExAjgwAQI4MQABMQI4MgECODMAATECODQBAjg1AAExAjg2AQI4NwABMQI4OAECODkAATECOTABAjkxAAExAjkyAQI5MwABMQI5NAECOTUAATECOTYBAjk3AAExAjk4AQI5OQABMQMxMDABAzEwMQABMQMxMDIBAzEwMwABMQMxMDQBAzEwNQABMQMxMDYBAzEwNwABMQMxMDgBAzEwOQABMQMxMTABAzExMQABMQMxMTIBAzExMwABMQMxMTQBAzExNQABMQMxMTYBAzExNwABMQMxMTgBAzExOQABMQMxMjABAzEyMQABMQMxMjIBAzEyMwABMQMxMjQBAzEyNQABMQMxMjYBAzEyNwABMQMxMjgBAzEyOQABMQMxMzABAzEzMQABMQMxMzIBAzEzMwABMQMxMzQBAzEzNQABMQMxMzYBAzEzNwABMQMxMzgBAzEzOQABMQMxNDABAzE0MQABMQMxNDIBAzE0MwABMQMxNDQBAzE0NQABMQMxNDYBAzE0NwABMQMxNDgBAzE0OQABMQMxNTABAzE1MQABMQMxNTIBAzE1MwABMQMxNTQBAzE1NQABMQMxNTYBAzE1NwABMQMxNTgBAzE1OQABMQMxNjABAzE2MQABMQMxNjIBAzE2MwABMQMxNjQBAzE2NQABMQMxNjYBAzE2NwABMQMxNjgBAzE2OQABMQMxNzABAzE3MQABMQMxNzIBAzE3MwABMQMxNzQBAzE3NQABMQMxNzYBAzE3NwABMQMxNzgBAzE3OQABMQMxODABAzE4MQABMQMxODIBAzE4MwABMQMxODQBAzE4NQABMQMxODYBAzE4NwABMQMxODgBAzE4OQABMQMxOTABAzE5MQABMQMxOTIBAzE5MwABMQMxOTQBAzE5NQABMQMxOTYBAzE5NwABMQMxOTgBAzE5OQABMQMyMDABAzIwMQABMQMyMDIBAzIwMwABMQMyMDQBAzIwNQABMQMyMDYBAzIwNwABMQMyMDgBAzIwOQABMQMyMTABAzIxMQABMQMyMTIBAzIxMwABMQMyMTQBAzIxNQABMQMyMTYBAzIxNwABMQMyMTgBAzIxOQABMQMyMjABAzIyMQABMQMyMjIBAzIyMwABMQMyMjQBAzIyNQABMQMyMjYBAzIyNwABMQMyMjgBAzIyOQABMQMyMzABAzIzMQABMQMyMzIBAzIzMwABMQMyMzQBAzIzNQABMQMyMzYBAzIzNwABMQMyMzgBAzIzOQABMQMyNDABAzI0MQABMQMyNDIBAzI0MwABMQMyNDQBAzI0NQABMQMyNDYBAzI0NwABMQMyNDgBAzI0OQABMQMyNTABAzI1MQABMQMyNTIBAzI1MwABMQMyNTQBAzI1NQABMQMyNTYBAzI1NwABMQMyNTgBAzI1OQABMQMyNjABAzI2MQABMQMyNjIBAzI2MwABMQMyNjQBAzI2NQABMQMyNjYBAzI2NwABMQMyNjgBAzI2OQABMQMyNzABAzI3MQABMQMyNzIBAzI3MwABMQMyNzQBAzI3NQABMQMyNzYBAzI3NwABMQMyNzgBAzI3OQABMQMyODABAzI4MQABMQMyODIBAzI4MwABMQMyODQBAzI4NQABMQMyODYBAzI4NwABMQMyODgBAzI4OQABMQMyOTABAzI5MQABMQMyOTIBAzI5MwABMQMyOTQBAzI5NQABMQMyOTYBAzI5NwABMQMyOTgBAzI5OQABMQ==',
}

const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'))

async function fetchBytes(version: string, sql: string, format: string, headers: Record<string, string> = {}, search: Record<string, string> = {}) {
  const url = new URL('http://fakehouse.test/')
  url.searchParams.set('query', `${sql} FORMAT ${format}`)
  for (const [k, v] of Object.entries(search)) url.searchParams.set(k, v)
  const res = await handle(new Request(url, { headers }), { MOCK_CLICKHOUSE_VERSION: version, INSTANCES: '1' })
  return { res, body: new Uint8Array(await res.arrayBuffer()) }
}

const CASES: [string, string, string, string][] = [
  ['typed Native', TYPED_DEFAULT_NULL, 'Native', FIXTURES.typedNative],
  ['typed RowBinary', TYPED_SELECT, 'RowBinary', FIXTURES.typedRB],
  ['typed RowBinaryWithNames', TYPED_SELECT, 'RowBinaryWithNames', FIXTURES.typedRBN],
  ['typed RowBinaryWithNamesAndTypes', TYPED_SELECT, 'RowBinaryWithNamesAndTypes', FIXTURES.typedRBNT],
  ['extra Native', EXTRA_SELECT, 'Native', FIXTURES.extraNative],
  ['extra RowBinary', EXTRA_SELECT, 'RowBinary', FIXTURES.extraRB],
  ['wide Native', WIDE_SELECT, 'Native', FIXTURES.wideNative],
  ['wide RowBinary', WIDE_SELECT, 'RowBinary', FIXTURES.wideRB],
]

describe.each(VERSIONS)('ClickHouse %s binary formats', (v) => {
  test.each(CASES)('%s matches clickhouse local byte for byte', async (_name, sql, format, want) => {
    const { res, body } = await fetchBytes(v, sql, format)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(Buffer.from(body).toString('hex')).toBe(Buffer.from(bytes(want)).toString('hex'))
  })

  test('an empty Native result has no bytes, an empty RowBinaryWithNamesAndTypes still has its header', async () => {
    const sql = "SELECT 1 AS x, 'a' AS y WHERE 0"
    expect((await fetchBytes(v, sql, 'Native')).body.length).toBe(0)
    expect((await fetchBytes(v, sql, 'RowBinary')).body.length).toBe(0)
    const head = await fetchBytes(v, sql, 'RowBinaryWithNamesAndTypes')
    expect(Buffer.from(head.body).toString('latin1')).toBe('\x02\x01x\x01y\x05UInt8\x06String')
  })

  test('26.x sends binary formats as an attachment', async () => {
    const { res } = await fetchBytes(v, 'SELECT 1', 'RowBinary')
    expect(res.headers.get('content-disposition')).toBe(v === '26.10' ? 'attachment; filename="result.RowBinary"' : null)
  })
})

describe('response compression', () => {
  const want = bytes(FIXTURES.typedRB)
  const ask = { 'accept-encoding': 'gzip, deflate, zstd' }

  test('gzip when the client enables it', async () => {
    const { res, body } = await fetchBytes('25.8', TYPED_SELECT, 'RowBinary', ask, { enable_http_compression: '1' })
    expect(res.headers.get('content-encoding')).toBe('gzip')
    const plain = await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    expect(Buffer.from(plain).equals(Buffer.from(want))).toBe(true)
  })

  test('deflate when gzip is not offered', async () => {
    const { res, body } = await fetchBytes('25.8', TYPED_SELECT, 'RowBinary', { 'accept-encoding': 'deflate' }, { enable_http_compression: '1' })
    expect(res.headers.get('content-encoding')).toBe('deflate')
    const plain = await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer()
    expect(Buffer.from(plain).equals(Buffer.from(want))).toBe(true)
  })

  test('uncompressed when the setting is off or only unsupported encodings are offered', async () => {
    for (const [headers, search] of [
      [ask, {}],
      [{ 'accept-encoding': 'zstd, br' }, { enable_http_compression: '1' }],
    ] as const) {
      const { res, body } = await fetchBytes('25.8', TYPED_SELECT, 'RowBinary', headers, search)
      expect(res.headers.get('content-encoding')).toBeNull()
      expect(Buffer.from(body).equals(Buffer.from(want))).toBe(true)
    }
  })
})

// clickhouse-go sends client_protocol_version and reads Native as the TCP protocol
// writes it: BlockInfo first and a custom-serialization byte after each type.
// Bytes recorded from 23.3 and 26.10 servers (identical).
describe('Native with client_protocol_version', () => {
  const cases: [string, string][] = [
    ['SELECT number FROM numbers(2)', '010002ffffffff000102066e756d6265720655496e7436340000000000000000000100000000000000'],
    [
      "SELECT toLowCardinality('a') AS l, toNullable(1) AS n",
      '010002ffffffff000201016c164c6f7743617264696e616c69747928537472696e672900010000000000000000060000000000000200000000000000000161010000000000000001016e0f4e756c6c61626c652855496e743829000001',
    ],
    ['SELECT 1 AS x WHERE 0', ''],
  ]
  for (const [sql, hex] of cases) {
    test(sql, async () => {
      const url = new URL('http://fakehouse.test/')
      url.searchParams.set('default_format', 'Native')
      url.searchParams.set('client_protocol_version', '54460')
      const res = await handle(new Request(url, { method: 'POST', body: sql }), {})
      expect(Buffer.from(await res.arrayBuffer()).toString('hex')).toBe(hex)
    })
  }
})
