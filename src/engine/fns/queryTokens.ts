/**
 * tokenizeQuery and highlightQuery: ClickHouse's SQL lexer as data.
 *
 * Positions are UTF-8 byte offsets, like the server's. The tokenizer follows
 * src/Parsers/Lexer.cpp closely: whitespace and comments are tokens too, and
 * malformed input becomes Error* tokens instead of throwing.
 */

/** TokenType enum members, in the server's order (the Enum8 values). */
export const TOKEN_TYPES = [
  'Whitespace',
  'Comment',
  'BareWord',
  'Number',
  'StringLiteral',
  'QuotedIdentifier',
  'OpeningRoundBracket',
  'ClosingRoundBracket',
  'OpeningSquareBracket',
  'ClosingSquareBracket',
  'OpeningCurlyBrace',
  'ClosingCurlyBrace',
  'Comma',
  'Semicolon',
  'VerticalDelimiter',
  'Dot',
  'Asterisk',
  'HereDoc',
  'DollarSign',
  'Plus',
  'Minus',
  'Slash',
  'Percent',
  'Arrow',
  'QuestionMark',
  'Colon',
  'Caret',
  'DoubleColon',
  'Equals',
  'NotEquals',
  'Less',
  'Greater',
  'LessOrEquals',
  'GreaterOrEquals',
  'Spaceship',
  'PipeMark',
  'PipeOperator',
  'Concatenation',
  'Tilde',
  'TildeAsterisk',
  'NotTilde',
  'NotTildeAsterisk',
  'At',
  'DoubleAt',
  'EndOfStream',
  'Error',
  'ErrorMultilineCommentIsNotClosed',
  'ErrorSingleQuoteIsNotClosed',
  'ErrorDoubleQuoteIsNotClosed',
  'ErrorBackQuoteIsNotClosed',
  'ErrorSingleExclamationMark',
  'ErrorSinglePipeMark',
  'ErrorWrongNumber',
  'ErrorMaxQuerySizeExceeded',
] as const

export type TokenTypeName = (typeof TOKEN_TYPES)[number]
export interface QueryToken {
  begin: number
  end: number
  type: TokenTypeName
}

/** highlightQuery's own enum: the token classes it marks. */
export type HighlightTypeName =
  | 'none'
  | 'keyword'
  | 'identifier'
  | 'function'
  | 'alias'
  | 'substitution'
  | 'number'
  | 'string'
  | 'string_escape'
  | 'string_metacharacter'
export interface HighlightToken {
  begin: number
  end: number
  type: HighlightTypeName
}

const MAX_QUERY_SIZE = 262144

const CC = {
  lparen: 0x28,
  rparen: 0x29,
  lbracket: 0x5b,
  rbracket: 0x5d,
  lbrace: 0x7b,
  rbrace: 0x7d,
  comma: 0x2c,
  semicolon: 0x3b,
  dot: 0x2e,
  star: 0x2a,
  plus: 0x2b,
  minus: 0x2d,
  slash: 0x2f,
  percent: 0x25,
  question: 0x3f,
  colon: 0x3a,
  caret: 0x5e,
  equals: 0x3d,
  less: 0x3c,
  greater: 0x3e,
  pipe: 0x7c,
  tilde: 0x7e,
  at: 0x40,
  bang: 0x21,
  quote: 0x27,
  dquote: 0x22,
  bquote: 0x60,
  dollar: 0x24,
  hash: 0x23,
  backslash: 0x5c,
  underscore: 0x5f,
} as const

const isDigit = (b: number) => b >= 0x30 && b <= 0x39
const isLetter = (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)
const isWord = (b: number) => isDigit(b) || isLetter(b) || b === CC.underscore || b === CC.dollar
const isAsciiSpace = (b: number) => b === 0x20 || (b >= 0x09 && b <= 0x0d)
const isExpMarker = (b: number) => b === 0x65 || b === 0x45 || b === 0x70 || b === 0x50 // e E p P

/** Decode one UTF-8 sequence at `i`: [codepoint, length], or null when it is not valid. */
function utf8At(b: Uint8Array, i: number): [number, number] | null {
  const x = b[i] as number
  if (x < 0x80) return [x, 1]
  const extra = x >= 0xc2 && x <= 0xdf ? 1 : x >= 0xe0 && x <= 0xef ? 2 : x >= 0xf0 && x <= 0xf4 ? 3 : -1
  if (extra < 0 || i + extra >= b.length) return null
  let cp = x & (0xff >> (extra + 2))
  for (let j = 1; j <= extra; j++) {
    const c = b[i + j] as number
    if (c < 0x80 || c > 0xbf) return null
    cp = (cp << 6) | (c & 0x3f)
  }
  const min = extra === 1 ? 0x80 : extra === 2 ? 0x800 : 0x10000
  if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null
  return [cp, extra + 1]
}

const unicodeSpace = (cp: number) => /\s/u.test(String.fromCodePoint(cp))

/** Length of the whitespace run at `i`. */
function whitespaceRun(b: Uint8Array, i: number): number {
  let n = 0
  while (i + n < b.length) {
    const x = b[i + n] as number
    if (isAsciiSpace(x)) {
      n++
      continue
    }
    const u = utf8At(b, i + n)
    if (u && unicodeSpace(u[0])) {
      n += u[1]
      continue
    }
    break
  }
  return n
}

const NUMBER =
  /^(?:0[xX][0-9a-fA-F]+(?:_[0-9a-fA-F]+)*(?:\.[0-9a-fA-F]*)?(?:[pP][+-]?\d+)?|0[bB][01]+(?:_[01]+)*|(?:\d+(?:_\d+)*)(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)$/

/** End of the number-ish run starting at `i` (word characters, one dot, exponent signs). */
function scanNumberish(b: Uint8Array, i: number): number {
  let j = i
  let dot = false
  let marker = false
  while (j < b.length) {
    const x = b[j] as number
    if (isDigit(x) || isLetter(x) || x === CC.underscore) {
      if (isExpMarker(x)) marker = true
      j++
      continue
    }
    if (x === CC.dot && !dot && !marker) {
      dot = true
      j++
      continue
    }
    if ((x === CC.plus || x === CC.minus) && j > i && isExpMarker(b[j - 1] as number) && j + 1 < b.length && isWord(b[j + 1] as number)) {
      j++
      continue
    }
    break
  }
  return j
}

export function tokenizeQueryString(input: string): QueryToken[] {
  const b = new TextEncoder().encode(input)
  if (b.length > MAX_QUERY_SIZE) return [{ begin: 0, end: b.length, type: 'ErrorMaxQuerySizeExceeded' }]
  const out: QueryToken[] = []
  const push = (begin: number, end: number, type: TokenTypeName) => out.push({ begin, end, type })
  const lastSig = (): QueryToken | null => {
    let k = out.length - 1
    while (k >= 0 && (out[k] as QueryToken).type === 'Whitespace') k--
    return k >= 0 ? (out[k] as QueryToken) : null
  }
  let i = 0
  while (i < b.length) {
    const c = b[i] as number
    // Whitespace
    const ws = whitespaceRun(b, i)
    if (ws) {
      push(i, i + ws, 'Whitespace')
      i += ws
      continue
    }
    // Comments
    if (c === CC.minus && b[i + 1] === CC.minus) {
      let j = i + 2
      while (j < b.length && b[j] !== 0x0a) j++
      push(i, j, 'Comment')
      i = j
      continue
    }
    if (c === CC.hash && (b[i + 1] === 0x20 || b[i + 1] === CC.bang)) {
      let j = i + 2
      while (j < b.length && b[j] !== 0x0a) j++
      push(i, j, 'Comment')
      i = j
      continue
    }
    if (c === CC.slash && b[i + 1] === CC.star) {
      let j = i + 2
      while (j + 1 < b.length && !(b[j] === CC.star && b[j + 1] === CC.slash)) j++
      if (j + 1 < b.length) {
        push(i, j + 2, 'Comment')
        i = j + 2
      } else {
        push(i, b.length, 'ErrorMultilineCommentIsNotClosed')
        i = b.length
      }
      continue
    }
    // Quoted text
    if (c === CC.quote || c === CC.bquote || c === CC.dquote) {
      const kind: TokenTypeName = c === CC.quote ? 'StringLiteral' : 'QuotedIdentifier'
      const err: TokenTypeName = c === CC.quote ? 'ErrorSingleQuoteIsNotClosed' : c === CC.bquote ? 'ErrorBackQuoteIsNotClosed' : 'ErrorDoubleQuoteIsNotClosed'
      let j = i + 1
      let closed = false
      while (j < b.length) {
        if (b[j] === CC.backslash) {
          j += 2
          continue
        }
        if (b[j] === c) {
          if (b[j + 1] === c) {
            j += 2
            continue
          }
          j++
          closed = true
          break
        }
        j++
      }
      push(i, closed ? j : b.length, closed ? kind : err)
      i = closed ? j : b.length
      continue
    }
    // Heredoc $tag$ ... $tag$
    if (c === CC.dollar) {
      let j = i + 1
      while (j < b.length && isWord(b[j] as number) && b[j] !== CC.dollar) j++
      if (b[j] === CC.dollar) {
        const tag = b.subarray(i, j + 1)
        let k = j + 1
        let found = -1
        while (k < b.length) {
          if (b[k] === CC.dollar) {
            let m = 0
            while (m < tag.length && b[k + m] === tag[m]) m++
            if (m === tag.length) {
              found = k + tag.length
              break
            }
          }
          k++
        }
        if (found >= 0) {
          push(i, found, 'HereDoc')
          i = found
          continue
        }
      }
      // Not a heredoc: a bare word ($1, $tag$abc) or a lone dollar sign.
      if (i + 1 < b.length && isWord(b[i + 1] as number)) {
        let k = i + 1
        while (k < b.length && isWord(b[k] as number)) k++
        push(i, k, 'BareWord')
        i = k
      } else {
        push(i, i + 1, 'DollarSign')
        i++
      }
      continue
    }
    // A dot after a token is member access; only at the start (or after another
    // dot with digits) does it begin a number.
    if (c === CC.dot) {
      const prev = lastSig()
      if (prev && !(prev.type === 'Dot' && isDigit(b[i + 1] ?? -1))) {
        push(i, i + 1, 'Dot')
        i++
        continue
      }
    }
    // Numbers (and numeric-looking bare words)
    if (isDigit(c) || c === CC.dot) {
      // `t.1` is tuple element access: after a dot only the digits are a number.
      const afterDot = c !== CC.dot && lastSig()?.type === 'Dot'
      let j: number
      if (afterDot) {
        j = i
        while (j < b.length && isDigit(b[j] as number)) j++
      } else j = scanNumberish(b, i)
      const text = new TextDecoder().decode(b.subarray(i, j))
      const next = b[j] as number | undefined
      const markers = (text.match(/[eEpP]/g) ?? []).length
      const last = text[text.length - 1] ?? ''
      const trailingSign =
        markers === 1 && (next === CC.plus || next === CC.minus) && (last === 'e' || last === 'E' || ((last === 'p' || last === 'P') && /^0[xX]/.test(text)))
      if (text === '.' || NUMBER.test(text) || trailingSign) push(i, j, 'Number')
      else if (/\d/.test(text) && (/[.]/.test(text) || /[eEpP][+-]/.test(text))) push(i, j, 'ErrorWrongNumber')
      else push(i, j, 'BareWord')
      i = j
      continue
    }
    // Bare words
    if (isLetter(c) || c === CC.underscore) {
      let j = i + 1
      while (j < b.length && isWord(b[j] as number)) j++
      push(i, j, 'BareWord')
      i = j
      continue
    }
    // Operators and punctuation, longest first
    const two = b[i + 1] as number | undefined
    const three = b[i + 2] as number | undefined
    if (c === CC.bang && two === CC.tilde && three === CC.star) {
      push(i, i + 3, 'NotTildeAsterisk')
      i += 3
    } else if (c === CC.less && two === CC.equals && three === CC.greater) {
      push(i, i + 3, 'Spaceship')
      i += 3
    } else if (c === CC.minus && two === CC.greater) {
      push(i, i + 2, 'Arrow')
      i += 2
    } else if (c === CC.pipe && two === CC.greater) {
      push(i, i + 2, 'PipeOperator')
      i += 2
    } else if (c === CC.pipe && two === CC.pipe) {
      push(i, i + 2, 'Concatenation')
      i += 2
    } else if (c === CC.colon && two === CC.colon) {
      push(i, i + 2, 'DoubleColon')
      i += 2
    } else if (c === CC.at && two === CC.at) {
      push(i, i + 2, 'DoubleAt')
      i += 2
    } else if (c === CC.tilde && two === CC.star) {
      push(i, i + 2, 'TildeAsterisk')
      i += 2
    } else if (c === CC.bang && two === CC.tilde) {
      push(i, i + 2, 'NotTilde')
      i += 2
    } else if ((c === CC.bang && two === CC.equals) || (c === CC.less && two === CC.greater)) {
      push(i, i + 2, 'NotEquals')
      i += 2
    } else if (c === CC.less && two === CC.equals) {
      push(i, i + 2, 'LessOrEquals')
      i += 2
    } else if (c === CC.greater && two === CC.equals) {
      push(i, i + 2, 'GreaterOrEquals')
      i += 2
    } else if (c === CC.equals && two === CC.equals) {
      push(i, i + 2, 'Equals')
      i += 2
    } else {
      const single: Record<number, TokenTypeName> = {
        [CC.lparen]: 'OpeningRoundBracket',
        [CC.rparen]: 'ClosingRoundBracket',
        [CC.lbracket]: 'OpeningSquareBracket',
        [CC.rbracket]: 'ClosingSquareBracket',
        [CC.lbrace]: 'OpeningCurlyBrace',
        [CC.rbrace]: 'ClosingCurlyBrace',
        [CC.comma]: 'Comma',
        [CC.semicolon]: 'Semicolon',
        [CC.dot]: 'Dot',
        [CC.star]: 'Asterisk',
        [CC.plus]: 'Plus',
        [CC.minus]: 'Minus',
        [CC.slash]: 'Slash',
        [CC.percent]: 'Percent',
        [CC.question]: 'QuestionMark',
        [CC.colon]: 'Colon',
        [CC.caret]: 'Caret',
        [CC.equals]: 'Equals',
        [CC.less]: 'Less',
        [CC.greater]: 'Greater',
        [CC.pipe]: 'PipeMark',
        [CC.tilde]: 'Tilde',
        [CC.at]: 'At',
        [CC.bang]: 'ErrorSingleExclamationMark',
      }
      const t = single[c]
      if (t) {
        push(i, i + 1, t)
        i++
      } else {
        // An unknown byte: one whole UTF-8 sequence, or a single byte when invalid.
        const u = utf8At(b, i)
        const n = u ? u[1] : 1
        push(i, i + n, 'Error')
        i += n
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// highlightQuery

/** Functions whose second argument is a regex or LIKE pattern. */
const STRING_PATTERN_FUNCS = new Set([
  'match',
  'extract',
  'extractall',
  'replaceregexpone',
  'replaceregexpall',
  'countmatches',
  'countmatchescaseinsensitive',
  'regexpextract',
])

/** Keywords the highlighter marks: statement and clause words, not type or identifier names. */
export const KEYWORDS = new Set(
  (
    'SELECT FROM WHERE PREWHERE GROUP ORDER BY LIMIT OFFSET HAVING UNION ALL DISTINCT AS WITH INSERT INTO VALUES CREATE TABLE DROP ALTER ' +
    'JOIN LEFT RIGHT INNER FULL CROSS ON USING AND OR NOT IN IS LIKE ILIKE BETWEEN CASE WHEN THEN ELSE END NULL ASC DESC ASCENDING DESCENDING ' +
    'SETTINGS FORMAT ENGINE PRIMARY KEY PARTITION SAMPLE FINAL INTERSECT EXCEPT ARRAY GLOBAL EXISTS INTERVAL AT TIME ZONE OVER WINDOW ' +
    'QUALIFY TOP ASOF SEMI ANTI OUTER PASTE COLLATE APPLY REPLACE EXCHANGE DELETE UPDATE RENAME ADD COLUMN MODIFY TRUNCATE OPTIMIZE ' +
    'ATTACH DETACH SHOW DESCRIBE EXPLAIN USE SET SYSTEM KILL GRANT REVOKE OPTIMIZE'
  ).split(/\s+/)
)

const VALUE_ENDING = new Set([
  'BareWord',
  'Number',
  'StringLiteral',
  'QuotedIdentifier',
  'ClosingRoundBracket',
  'ClosingSquareBracket',
  'ClosingCurlyBrace',
  'EndOfStream',
])

const isMeta = (b: number) => '.^$*+?()[]{}|'.includes(String.fromCharCode(b))

/** Split a string literal into string / string_escape / string_metacharacter runs (byte offsets). */
function stringRuns(begin: number, raw: Uint8Array, pattern: boolean): HighlightToken[] {
  const out: HighlightToken[] = []
  const push = (a: number, z: number, type: HighlightTypeName) => {
    const last = out[out.length - 1]
    if (last && last.type === type && last.end === a) last.end = z
    else out.push({ begin: a, end: z, type })
  }
  let i = 0
  while (i < raw.length) {
    const ch = raw[i] as number
    if (ch === CC.backslash) {
      let j = i
      while (raw[j] === CC.backslash) j++
      push(begin + i, begin + j, 'string_escape')
      // The escaped character itself is plain string text.
      if (j < raw.length) push(begin + j, begin + j + 1, 'string')
      i = j + 1
      continue
    }
    if (ch === CC.quote && raw[i + 1] === CC.quote) {
      push(begin + i, begin + i + 2, 'string')
      i += 2
      continue
    }
    push(begin + i, begin + i + 1, pattern && isMeta(ch) ? 'string_metacharacter' : 'string')
    i++
  }
  return out
}

/** Statement-leading keywords; highlightQuery highlights nothing for anything else. */
const STATEMENT_START = new Set(
  'SELECT WITH CREATE INSERT ALTER DROP SHOW DESCRIBE DESC EXPLAIN USE SET OPTIMIZE TRUNCATE ATTACH DETACH RENAME SYSTEM KILL GRANT REVOKE CHECK EXISTS DELETE UPDATE'.split(
    ' '
  )
)

/** Is the string at significant index k the regex pattern argument of a call? */
function isPatternArg(sig: QueryToken[], k: number, text: (t: QueryToken) => string): boolean {
  let depth = 0
  for (let j = k - 1; j >= 0; j--) {
    const ty = (sig[j] as QueryToken).type
    if (ty === 'ClosingRoundBracket' || ty === 'ClosingSquareBracket') depth++
    else if (ty === 'OpeningSquareBracket') depth--
    else if (ty === 'OpeningRoundBracket') {
      if (depth === 0) {
        const callee = sig[j - 1] as QueryToken | undefined
        return Boolean(callee && callee.type === 'BareWord' && STRING_PATTERN_FUNCS.has(text(callee).toLowerCase()))
      }
      depth--
    }
  }
  return false
}

export function highlightQueryString(input: string): HighlightToken[] {
  const toks = tokenizeQueryString(input)
  const raw = new TextEncoder().encode(input)
  const text = (t: QueryToken) => new TextDecoder().decode(raw.subarray(t.begin, t.end))
  const sig = toks.filter((t) => t.type !== 'Whitespace' && t.type !== 'Comment')
  // The server highlights while parsing: a query that does not start a statement highlights nothing.
  const first = sig[0]
  if (!first || first.type !== 'BareWord' || !STATEMENT_START.has(text(first).toUpperCase())) return []
  const out: HighlightToken[] = []
  let inSelect = false
  for (let k = 0; k < sig.length; k++) {
    const t = sig[k] as QueryToken
    const prev = (sig[k - 1] ?? null) as QueryToken | null
    const next = (sig[k + 1] ?? null) as QueryToken | null
    const prevKeyword = prev?.type === 'BareWord' && KEYWORDS.has(text(prev).toUpperCase())
    switch (t.type) {
      case 'Minus': {
        // A unary minus belongs to the number it signs.
        const unary = !prev || !VALUE_ENDING.has(prev.type) || prev.type === 'Minus' || prev.type === 'Plus' || prevKeyword
        if (unary && next?.type === 'Number') {
          out.push({ begin: t.begin, end: next.end, type: 'number' })
          k++
        }
        break
      }
      case 'Number':
        out.push({ begin: t.begin, end: t.end, type: 'number' })
        break
      case 'QuotedIdentifier':
        out.push({ begin: t.begin, end: t.end, type: 'identifier' })
        break
      case 'StringLiteral':
        out.push(...stringRuns(t.begin, raw.subarray(t.begin, t.end), isPatternArg(sig, k, text)))
        break
      case 'OpeningCurlyBrace': {
        // {name:Type} is a query parameter substitution.
        const close = sig.slice(k).findIndex((x) => x.type === 'ClosingCurlyBrace')
        const inside = close > 0 ? sig.slice(k + 1, k + close) : []
        if (close > 0 && inside.some((x) => x.type === 'Colon')) {
          out.push({ begin: t.begin, end: (sig[k + close] as QueryToken).end, type: 'substitution' })
          k += close
        }
        break
      }
      case 'BareWord': {
        const word = text(t)
        const upper = word.toUpperCase()
        if (KEYWORDS.has(upper)) {
          out.push({ begin: t.begin, end: t.end, type: 'keyword' })
          if (upper === 'SELECT') inSelect = true
          else if (
            upper === 'CREATE' ||
            upper === 'INSERT' ||
            upper === 'ALTER' ||
            upper === 'DROP' ||
            upper === 'SHOW' ||
            upper === 'DESCRIBE' ||
            upper === 'EXPLAIN'
          )
            inSelect = false
        } else if (next?.type === 'OpeningRoundBracket') {
          out.push({ begin: t.begin, end: t.end, type: 'function' })
        } else if (prevKeyword && text(prev as QueryToken).toUpperCase() === 'AS') {
          out.push({ begin: t.begin, end: t.end, type: 'alias' })
        } else if (inSelect && prev && VALUE_ENDING.has(prev.type) && prev.type !== 'Dot' && !prevKeyword) {
          out.push({ begin: t.begin, end: t.end, type: 'alias' })
        } else {
          out.push({ begin: t.begin, end: t.end, type: 'identifier' })
        }
        break
      }
    }
  }
  return out
}
