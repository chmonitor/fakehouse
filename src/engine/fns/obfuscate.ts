/**
 * obfuscateQuery and obfuscateQueryWithSeed: rewrite a SQL text so identifiers
 * become dictionary nouns, keeping the query's structure. The noun list and the
 * seeded SipHash stream are ClickHouse's (src/Parsers/obfuscateQueries.cpp).
 */

import { CHError } from '../../errors'
import { T } from '../../types'
import type { Env, ScalarDef } from '../functions'
import { sipHash64Bytes, sipHash64Text } from './hash'
import { OBFUSCATE_NOUNS } from './nouns'
import { KEYWORDS, tokenizeQueryString } from './queryTokens'

/** Words kept verbatim inside quoted text (interval units), as the server keeps them. */
const KEEP_WORDS = new Set([
  'DAY',
  'HOUR',
  'ID',
  'NAME',
  'NANOSECOND',
  'MICROSECOND',
  'MILLISECOND',
  'SECOND',
  'MINUTE',
  'NUM',
  'VALUE',
  'WEEK',
  'MONTH',
  'QUARTER',
  'YEAR',
])

const enc = new TextEncoder()
const dec = new TextDecoder()

/** One obfuscation run: the word map and the nouns already used are per query. */
interface Run {
  seed: bigint
  map: Map<string, string>
  used: Set<string>
}

const le64 = (x: bigint): Uint8Array => {
  const out = new Uint8Array(8)
  for (let i = 0; i < 8; i++) out[i] = Number((x >> BigInt(8 * i)) & 0xffn)
  return out
}

/** obfuscateWord: the noun for a word, hashing the seed then the word (and a NUL per collision). */
function obfuscateWord(src: string, run: Run): string {
  const hit = run.map.get(src)
  if (hit !== undefined) return hit
  const seed = le64(run.seed)
  const word = enc.encode(src)
  const extra: number[] = []
  const pick = (): string => {
    const bytes = new Uint8Array(seed.length + word.length + extra.length)
    bytes.set(seed)
    bytes.set(word, seed.length)
    bytes.set(extra, seed.length + word.length)
    return OBFUSCATE_NOUNS[Number(sipHash64Bytes(bytes) % BigInt(OBFUSCATE_NOUNS.length))] as string
  }
  let noun = pick()
  while (run.used.has(noun)) {
    extra.push(0)
    noun = pick()
  }
  run.used.add(noun)
  run.map.set(src, noun)
  return noun
}

/** obfuscateIdentifier: split snake_case / CamelCase / ALL_CAPS and match each word's style. */
function obfuscateIdentifier(src: string, run: Run): string {
  let out = ''
  let start = 0
  const flush = (end: number) => {
    if (end <= start) return
    const word = src.slice(start, end)
    const upper = word.toUpperCase()
    if (KEEP_WORDS.has(upper)) {
      out += word
      return
    }
    const noun = obfuscateWord(word, run)
    const firstCaps = /^[A-Z]/.test(word)
    const allCaps = firstCaps && word.length >= 2 && /^[A-Z]/.test(word[1] as string)
    for (let i = 0; i < noun.length; i++) {
      const c = noun[i] as string
      out += allCaps || (i === 0 && firstCaps) ? c.toUpperCase() : c
    }
  }
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string
    if (c === '_') {
      flush(i)
      out += '_'
      start = i + 1
    } else if (i > start && /[A-Z]/.test(c) && /[a-z]/.test(src[i - 1] as string)) {
      flush(i)
      start = i
    }
  }
  flush(src.length)
  return out
}

/** obfuscateQueries over tokens: keep whitespace, drop comments, keep keywords, rewrite identifiers. */
function obfuscateQueryText(src: string, run: Run): string {
  const bytes = enc.encode(src)
  let out = ''
  for (const tok of tokenizeQueryString(src)) {
    const text = dec.decode(bytes.subarray(tok.begin, tok.end))
    switch (tok.type) {
      case 'Whitespace':
        out += text
        break
      case 'Comment':
        // A space, so tokens on either side do not merge.
        out += ' '
        break
      case 'BareWord': {
        const upper = text.toUpperCase()
        out += KEYWORDS.has(upper) || KEEP_WORDS.has(upper) ? text : obfuscateIdentifier(text, run)
        break
      }
      case 'QuotedIdentifier':
        out += text[0] + obfuscateIdentifier(text.slice(1, -1), run) + text[text.length - 1]
        break
      default:
        out += text
    }
  }
  return out
}

const seedOf = (v: unknown): bigint => {
  if (typeof v === 'string') return sipHash64Text(v)
  const n = Number(v)
  // getUInt reads the column's raw value; wrapping to 64 bits keeps a negative or float seed defined.
  return BigInt.asUintN(64, BigInt(Number.isFinite(n) ? Math.trunc(n) : 0))
}

const obfuscate = (name: string): ScalarDef => ({
  ret: (a) => {
    // The seeded form takes exactly (query, seed); the plain one takes (query[, tag]).
    if (name === 'obfuscateQueryWithSeed' ? a.length !== 2 : a.length < 1 || a.length > 2)
      throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
    return T('String')
  },
  run: (v: unknown[], _a, _r, _env: Env) => {
    const query = String(v[0])
    if (!query) return ''
    // The unseeded form is random; a fixed seed keeps the demo server deterministic.
    const seed = v.length > 1 ? seedOf(v[1]) : 0x9e3779b97f4a7c15n
    return obfuscateQueryText(query, { seed, map: new Map(), used: new Set() })
  },
})

export const OBFUSCATE_FUNCTIONS: Record<string, ScalarDef> = {
  obfuscateQuery: obfuscate('obfuscateQuery'),
  obfuscateQueryWithSeed: obfuscate('obfuscateQueryWithSeed'),
}
