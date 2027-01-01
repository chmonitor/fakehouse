import { exprName } from '../engine/naming'
import { CHError } from '../errors'
import { type ClickHouseVersion, compareVersions, parseVersion } from '../versions'
import type { ArrayJoin, Expr, FrameBound, Join, OrderItem, Query, Select, Statement, TableRef, WindowSpec } from './ast'
import { syntaxError, type Token, tokenize } from './lexer'

const RESERVED = new Set(
  (
    'FROM WHERE GROUP ORDER LIMIT HAVING UNION FORMAT SETTINGS PREWHERE JOIN LEFT RIGHT INNER FULL CROSS ON USING ARRAY AS ' +
    'WINDOW QUALIFY OFFSET BY WITH AND OR NOT IN IS LIKE ILIKE BETWEEN THEN ELSE END WHEN ASC DESC ASCENDING DESCENDING NULLS ' +
    'GLOBAL FINAL SAMPLE INTERSECT EXCEPT OUTER SEMI ANTI ALL ASOF PASTE INTERPOLATE COLLATE FILL TO STEP SELECT DISTINCT CASE ' +
    'ROWS RANGE OVER PARTITION FOR'
  ).split(' ')
)

const INTERVAL_UNITS: Record<string, string> = {
  NANOSECOND: 'Nanosecond',
  MICROSECOND: 'Microsecond',
  MILLISECOND: 'Millisecond',
  SECOND: 'Second',
  MINUTE: 'Minute',
  HOUR: 'Hour',
  DAY: 'Day',
  WEEK: 'Week',
  MONTH: 'Month',
  QUARTER: 'Quarter',
  YEAR: 'Year',
}
for (const [k, v] of Object.entries({ ...INTERVAL_UNITS })) INTERVAL_UNITS[`${k}S`] = v
Object.assign(INTERVAL_UNITS, { SQL_TSI_DAY: 'Day', SS: 'Second', MI: 'Minute', HH: 'Hour', DD: 'Day', MM: 'Month', YYYY: 'Year', H: 'Hour' })

const COMPARISON: Record<string, string> = {
  '=': 'equals',
  '==': 'equals',
  '!=': 'notEquals',
  '<>': 'notEquals',
  '<': 'less',
  '>': 'greater',
  '<=': 'lessOrEquals',
  '>=': 'greaterOrEquals',
  '<=>': 'isNotDistinctFrom',
}

export class Parser {
  private t: Token[]
  private i = 0
  constructor(
    private readonly sql: string,
    private readonly version?: ClickHouseVersion
  ) {
    // Before 25.8 a one-digit \x escape was read as a byte; since then it is a syntax error.
    // Typographic quotes (‘…’, “…”) read as quotes from 24.8.
    this.t = tokenize(
      sql,
      this.version !== undefined && compareVersions(this.version, parseVersion('25.8')) < 0,
      this.version !== undefined && compareVersions(this.version, parseVersion('24.8')) >= 0
    )
    // U+2212 MINUS SIGN reads as a minus from 24.8; before that it stays an unknown token.
    if (this.atLeast(24, 8)) for (const tok of this.t) if (tok.kind === 'op' && tok.value === '−') tok.value = '-'
  }

  private get cur(): Token {
    return this.t[this.i] as Token
  }
  private peek(n = 1): Token {
    return this.t[Math.min(this.i + n, this.t.length - 1)] as Token
  }
  private fail(): never {
    throw syntaxError(this.sql, this.cur.pos)
  }
  private isKw(word: string, tok = this.cur): boolean {
    return tok.kind === 'ident' && tok.value.toUpperCase() === word
  }
  private acceptKw(...words: string[]): boolean {
    for (let n = 0; n < words.length; n++) if (!this.isKw(words[n] as string, this.peek(n))) return false
    this.i += words.length
    return true
  }
  private expectKw(...words: string[]): void {
    if (!this.acceptKw(...words)) this.fail()
  }
  private isOp(op: string, tok = this.cur): boolean {
    return tok.kind === 'op' && tok.value === op
  }
  private acceptOp(op: string): boolean {
    if (!this.isOp(op)) return false
    this.i++
    return true
  }
  private expectOp(op: string): void {
    if (!this.acceptOp(op)) this.fail()
  }
  private ident(): string {
    const tok = this.cur
    if (tok.kind === 'ident' || tok.kind === 'qident') {
      this.i++
      return tok.value
    }
    return this.fail()
  }
  private isAliasToken(): boolean {
    const tok = this.cur
    return tok.kind === 'qident' || (tok.kind === 'ident' && !RESERVED.has(tok.value.toUpperCase()))
  }
  /** Whether the server version is older than `ver`; no version means the newest. */
  private before(ver: string): boolean {
    return this.version !== undefined && compareVersions(this.version, parseVersion(ver)) < 0
  }
  /** The string value of a literal or a concat() of literals, when it is constant. */
  private constString(e: Expr): string | undefined {
    if (e.k === 'lit' && typeof e.v === 'string') return e.v
    if (e.k === 'fn' && e.name.toLowerCase() === 'concat') {
      const parts = e.args.map((a) => this.constString(a))
      if (parts.every((p) => p !== undefined)) return parts.join('')
    }
    return undefined
  }
  /** Plural interval units (INTERVAL '2 days') came in 24.1. */
  private supportsPluralUnit(unit: string): boolean {
    const singular = unit.slice(0, -1)
    const plural = unit.endsWith('S') && INTERVAL_UNITS[singular] !== undefined && INTERVAL_UNITS[singular] === INTERVAL_UNITS[unit]
    return !plural || !this.version || compareVersions(this.version, parseVersion('24')) >= 0
  }

  statement(): Statement {
    const query = this.union()
    let format: string | undefined
    let settings: Record<string, unknown> = {}
    for (;;) {
      if (this.acceptKw('FORMAT')) format = this.ident()
      else if (this.acceptKw('SETTINGS')) settings = { ...settings, ...this.settingsList() }
      else break
    }
    this.acceptOp(';')
    if (this.cur.kind !== 'eof') this.fail()
    return { query, format, settings }
  }

  private settingsList(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    do {
      const name = this.ident()
      this.expectOp('=')
      const v = this.expr()
      out[name] = v.k === 'lit' ? v.v : v.k === 'id' ? v.parts.join('.') : null
    } while (this.acceptOp(','))
    return out
  }

  union(): Query {
    const selects: Select[] = []
    const modes: Query['modes'] = []
    const one = (): Select[] => {
      if (this.isOp('(') && this.startsQuery(1)) {
        this.i++
        const q = this.union()
        this.expectOp(')')
        if (q.selects.length === 1 && !q.orderBy && !q.limit) return q.selects
        return [this.wrap(q)]
      }
      return [this.select()]
    }
    selects.push(...one())
    while (this.isKw('UNION') || this.isKw('INTERSECT') || this.isKw('EXCEPT')) {
      const op = this.ident().toUpperCase()
      if (op === 'UNION') {
        // A bare UNION is UNION DISTINCT.
        if (this.acceptKw('DISTINCT')) modes.push('DISTINCT')
        else modes.push(this.acceptKw('ALL') ? 'ALL' : 'DISTINCT')
      } else {
        // intersect_default_mode is ALL
        const distinct = this.acceptKw('DISTINCT')
        if (!distinct) this.acceptKw('ALL')
        modes.push(distinct ? (op as 'EXCEPT') : (`${op} ALL` as 'EXCEPT ALL'))
      }
      selects.push(...one())
    }
    // UNION and UNION ALL cannot be mixed at one level; parentheses make the grouping explicit.
    if (modes.includes('ALL') && modes.includes('DISTINCT'))
      throw new CHError(558, 'UNION ALL and UNION DISTINCT cannot be mixed. Use subqueries or parentheses to specify the order of execution')
    return { k: 'union', selects, modes }
  }

  /** A parenthesized union used as one union member: SELECT * FROM (q). */
  private wrap(q: Query): Select {
    return {
      k: 'select',
      with: [],
      ctes: [],
      distinct: false,
      columns: [{ k: 'star' }],
      from: { k: 'subq', q },
      joins: [],
      windows: {},
      settings: {},
    }
  }

  private startsQuery(offset = 0): boolean {
    const tok = this.peek(offset)
    if (this.isKw('SELECT', tok) || this.isKw('WITH', tok)) return true
    if (this.isOp('(', tok)) return this.startsQuery(offset + 1)
    return false
  }

  select(): Select {
    const s: Select = { k: 'select', with: [], ctes: [], distinct: false, columns: [], joins: [], windows: {}, settings: {} }
    if (this.acceptKw('WITH')) {
      do {
        if ((this.cur.kind === 'ident' || this.cur.kind === 'qident') && this.isKw('AS', this.peek()) && this.isOp('(', this.peek(2)) && this.startsQuery(3)) {
          const name = this.ident()
          this.i++
          this.expectOp('(')
          s.ctes.push({ name, q: this.union() })
          this.expectOp(')')
        } else {
          const e = this.aliased(this.expr())
          s.with.push(e)
        }
      } while (this.acceptOp(','))
    }
    this.expectKw('SELECT')
    // TOP n is an old spelling of LIMIT n, before the column list.
    if (this.acceptKw('TOP')) s.limit = this.unary()
    if (this.acceptKw('DISTINCT')) s.distinct = true
    else this.acceptKw('ALL')
    s.columns = this.selectList()
    if (this.acceptKw('FROM')) {
      s.from = this.tableRef()
      this.joins(s)
    }
    if (this.acceptKw('PREWHERE')) s.prewhere = this.aliased(this.expr())
    if (this.acceptKw('WHERE')) s.where = this.aliased(this.expr())
    if (this.acceptKw('GROUP', 'BY')) {
      if (this.acceptKw('ALL')) s.groupBy = 'ALL'
      else if (this.acceptKw('GROUPING', 'SETS')) {
        this.expectOp('(')
        const sets: Expr[][] = []
        do {
          if (this.acceptOp('(')) {
            sets.push(this.exprList())
            this.expectOp(')')
          } else sets.push([this.expr()])
        } while (this.acceptOp(','))
        this.expectOp(')')
        // 23.3 reported an equal key twice in one set as a logical error.
        if (this.before('24') && sets.some((set) => new Set(set.map((e) => exprName(e))).size !== set.length))
          throw new CHError(49, 'Aggregate function grouping sets contain duplicate keys')
        s.groupSets = sets
        // The union keeps the first occurrence order, so a mask says which keys a set groups by.
        const union: Expr[] = []
        const seen = new Set<string>()
        for (const set of sets)
          for (const x of set) {
            const n = exprName(x)
            if (!seen.has(n)) {
              seen.add(n)
              union.push(x)
            }
          }
        s.groupBy = union
      } else s.groupBy = this.exprList()
      const only = s.groupBy[0] as Expr | undefined
      if (s.groupBy.length === 1 && only?.k === 'fn' && /^(rollup|cube)$/i.test(only.name)) {
        s.groupMod = only.name.toUpperCase() as 'ROLLUP'
        s.groupBy = only.args
      }
      if (this.acceptKw('WITH', 'ROLLUP')) {
        if (s.groupSets) throw new CHError(48, 'GROUPING SETS with ROLLUP is not implemented')
        s.groupMod = 'ROLLUP'
      } else if (this.acceptKw('WITH', 'CUBE')) {
        if (s.groupSets) throw new CHError(48, 'GROUPING SETS with CUBE is not implemented')
        s.groupMod = 'CUBE'
      }
      if (this.acceptKw('WITH', 'TOTALS')) s.totals = true
    }
    // WITH TOTALS also follows a query without GROUP BY (one implicit group).
    if (this.acceptKw('WITH', 'TOTALS')) s.totals = true
    if (this.acceptKw('HAVING')) s.having = this.aliased(this.expr())
    if (this.acceptKw('WINDOW')) {
      do {
        const name = this.ident()
        this.expectKw('AS')
        s.windows[name] = this.windowSpec()
      } while (this.acceptOp(','))
    }
    if (this.acceptKw('QUALIFY')) s.qualify = this.expr()
    if (this.acceptKw('ORDER', 'BY')) s.orderBy = this.orderList()
    if (this.isKw('LIMIT')) {
      this.i++
      let a = this.expr()
      let off: Expr | undefined
      if (this.acceptOp(',')) {
        off = a
        a = this.expr()
      } else if (this.acceptKw('OFFSET')) off = this.expr()
      if (this.acceptKw('BY')) {
        s.limitBy = { n: a, offset: off ?? { k: 'lit', v: 0 }, by: this.exprList() }
        if (this.acceptKw('LIMIT')) {
          a = this.expr()
          if (this.acceptOp(',')) {
            s.offset = a
            s.limit = this.expr()
          } else {
            s.limit = a
            if (this.acceptKw('OFFSET')) s.offset = this.expr()
          }
        }
      } else {
        s.limit = a
        s.offset = off
      }
      s.withTies = this.acceptKw('WITH', 'TIES') || s.withTies
    }
    if (this.acceptKw('OFFSET')) {
      s.offset = this.expr()
      this.acceptKw('ROWS') || this.acceptKw('ROW')
    }
    if (this.isKw('SETTINGS') && !this.isTopLevelEnd()) {
      this.i++
      s.settings = this.settingsList()
    }
    return s
  }

  private isTopLevelEnd(): boolean {
    return false
  }

  private selectList(): Expr[] {
    const out: Expr[] = []
    for (;;) {
      out.push(this.aliased(this.expr()))
      if (!this.acceptOp(',')) break
      if (!this.atListEnd()) continue
      // A trailing comma is accepted from 24.8; before it the parser wants another expression.
      if (!this.atLeast(24, 8)) throw new CHError(62, 'Syntax error: expected expression after comma')
      break
    }
    return out
  }

  private atLeast(major: number, minor = 0): boolean {
    return !this.version || compareVersions(this.version, parseVersion(`${major}.${minor}`)) >= 0
  }

  /** A trailing comma is allowed: the list may end at a clause keyword, a closer or the end of input. */
  private atListEnd(): boolean {
    const tok = this.cur
    if (tok.kind === 'eof' || this.isOp(')') || this.isOp(']')) return true
    // Only words that cannot start an expression: many clause keywords are also column names.
    return tok.kind === 'ident' && /^(FROM|WHERE|PREWHERE)$/i.test(String(tok.value))
  }

  private exprList(): Expr[] {
    const out: Expr[] = []
    do out.push(this.aliased(this.expr()))
    while (this.acceptOp(','))
    return out
  }

  private aliased(e: Expr): Expr {
    if (this.acceptKw('AS')) {
      e.alias = this.ident()
    } else if (this.isAliasToken() && !this.isKw('FILL')) {
      e.alias = this.ident()
    }
    return e
  }

  private orderList(): OrderItem[] {
    const out: OrderItem[] = []
    do {
      const e = this.expr()
      const item: OrderItem = { e, desc: false }
      if (this.acceptKw('DESC') || this.acceptKw('DESCENDING')) item.desc = true
      else this.acceptKw('ASC') || this.acceptKw('ASCENDING')
      if (this.acceptKw('NULLS', 'FIRST')) item.nullsFirst = true
      else if (this.acceptKw('NULLS', 'LAST')) item.nullsFirst = false
      if (this.acceptKw('COLLATE')) {
        item.collate = String(this.cur.value)
        this.i++
      }
      if (this.acceptKw('WITH', 'FILL')) {
        item.fill = {}
        for (;;) {
          if (this.acceptKw('FROM')) item.fill.from = this.expr()
          else if (this.acceptKw('TO')) item.fill.to = this.expr()
          else if (this.acceptKw('STEP')) item.fill.step = this.expr()
          else if (this.acceptKw('STALENESS')) this.expr()
          else break
        }
      }
      out.push(item)
    } while (this.acceptOp(','))
    if (this.acceptKw('INTERPOLATE')) {
      if (this.acceptOp('(')) {
        let depth = 1
        while (depth > 0 && this.cur.kind !== 'eof') {
          if (this.isOp('(')) depth++
          if (this.isOp(')')) depth--
          this.i++
        }
      }
    }
    return out
  }

  private tableRef(): TableRef {
    let ref: TableRef
    if (this.isOp('(')) {
      this.i++
      if (this.startsQuery()) {
        ref = { k: 'subq', q: this.union() }
        this.expectOp(')')
      } else {
        ref = this.tableRef()
        this.expectOp(')')
      }
    } else {
      const first = this.ident()
      if (this.isOp('(')) {
        this.i++
        const args: Expr[] = []
        if (!this.isOp(')')) {
          do args.push(this.startsQuery() ? { k: 'subq', q: this.union() } : this.expr())
          while (this.acceptOp(','))
        }
        this.expectOp(')')
        ref = { k: 'func', name: first, args }
      } else if (this.acceptOp('.')) {
        ref = { k: 'table', db: first, name: this.ident() }
      } else ref = { k: 'table', name: first }
    }
    if (this.acceptKw('FINAL') && ref.k === 'table') ref.final = true
    if (this.acceptKw('SAMPLE')) {
      this.expr()
      if (this.acceptKw('OFFSET')) this.expr()
    }
    if (this.acceptKw('AS')) ref.alias = this.ident()
    else if (this.isAliasToken()) ref.alias = this.ident()
    return ref
  }

  private joins(s: Select): void {
    for (;;) {
      if (this.acceptOp(',')) {
        s.joins.push({ kind: 'COMMA', table: this.tableRef() })
        continue
      }
      const start = this.i
      if (this.acceptKw('LEFT', 'ARRAY', 'JOIN') || this.acceptKw('ARRAY', 'JOIN')) {
        const left = this.isKw('LEFT', this.t[start])
        if (this.cur.kind === 'eof' && !(this.version && compareVersions(this.version, parseVersion('26')) >= 0))
          throw new CHError(42, "Number of arguments for function arrayJoin doesn't match: passed 0")
        const items = this.exprList()
        if (!items.length) throw new CHError(42, "Number of arguments for function arrayJoin doesn't match: passed 0")
        const aj: ArrayJoin = { left, items }
        s.joins.push({ arrayJoin: aj })
        continue
      }
      this.acceptKw('GLOBAL')
      let strictness: Join['strictness']
      let kind: Join['kind'] = 'INNER'
      const strict = () => {
        for (const w of ['ANY', 'ALL', 'SEMI', 'ANTI', 'ASOF'] as const) if (this.acceptKw(w)) strictness = w
      }
      strict()
      for (const w of ['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'] as const) if (this.acceptKw(w)) kind = w
      this.acceptKw('OUTER')
      strict()
      if (!this.acceptKw('JOIN')) {
        this.i = start
        return
      }
      const j: Join = { kind, strictness, table: this.tableRef() }
      if (this.acceptKw('ON')) j.on = this.expr()
      else if (this.acceptKw('USING')) {
        const paren = this.acceptOp('(')
        j.using = []
        do j.using.push(this.ident())
        while (this.acceptOp(','))
        if (paren) this.expectOp(')')
        // ASOF join needs at least the equality key and the asof column: USING with one name is
        // refused (NOT_IMPLEMENTED in 26.x, a syntax error before).
        if (j.using && strictness === 'ASOF' && j.using.length < 2)
          throw new CHError(this.version && compareVersions(this.version, parseVersion('26')) >= 0 ? 48 : 62, 'ASOF JOIN with USING needs two columns')
      }
      s.joins.push(j)
    }
  }

  private windowSpec(): WindowSpec {
    if (!this.isOp('(')) return { ref: this.ident(), partitionBy: [], orderBy: [] }
    this.expectOp('(')
    const w: WindowSpec = { partitionBy: [], orderBy: [] }
    if ((this.cur.kind === 'ident' || this.cur.kind === 'qident') && !RESERVED.has(this.cur.value.toUpperCase())) w.ref = this.ident()
    if (this.acceptKw('PARTITION', 'BY')) w.partitionBy = this.exprList()
    if (this.acceptKw('ORDER', 'BY')) w.orderBy = this.orderList()
    const unit = this.acceptKw('ROWS') ? 'ROWS' : this.acceptKw('RANGE') ? 'RANGE' : null
    if (unit) {
      const bound = (): FrameBound => {
        if (this.acceptKw('UNBOUNDED')) {
          this.acceptKw('PRECEDING') || this.acceptKw('FOLLOWING')
          return { kind: 'unbounded' }
        }
        if (this.acceptKw('CURRENT', 'ROW')) return { kind: 'current' }
        const x = this.expr() as { v?: number; raw?: string }
        const n = Number(x.v)
        if (this.acceptKw('PRECEDING')) return { kind: 'preceding', n, raw: x.raw }
        this.expectKw('FOLLOWING')
        return { kind: 'following', n, raw: x.raw }
      }
      if (this.acceptKw('BETWEEN')) {
        const startB = bound()
        this.expectKw('AND')
        w.frame = { unit, start: startB, end: bound() }
      } else w.frame = { unit, start: bound(), end: { kind: 'current' } }
    }
    this.expectOp(')')
    return w
  }

  expr(): Expr {
    return this.lambda()
  }

  private lambda(): Expr {
    if ((this.cur.kind === 'ident' || this.cur.kind === 'qident') && this.isOp('->', this.peek())) {
      const p = this.ident()
      this.i++
      return { k: 'lambda', params: [p], body: this.lambda() }
    }
    if (this.isOp('(')) {
      let j = this.i + 1
      const params: string[] = []
      while ((this.t[j]?.kind === 'ident' || this.t[j]?.kind === 'qident') && (this.isOp(',', this.t[j + 1]) || this.isOp(')', this.t[j + 1]))) {
        params.push((this.t[j] as Token).value)
        if (this.isOp(')', this.t[j + 1])) {
          j += 2
          break
        }
        j += 2
      }
      if (params.length && this.isOp('->', this.t[j])) {
        this.i = j + 1
        return { k: 'lambda', params, body: this.lambda() }
      }
    }
    return this.ternary()
  }

  private ternary(): Expr {
    const cond = this.or()
    if (this.acceptOp('?')) {
      const a = this.lambda()
      this.expectOp(':')
      const b = this.lambda()
      return { k: 'fn', name: 'if', args: [cond, a, b], op: true }
    }
    return cond
  }

  private or(): Expr {
    let e = this.and()
    while (this.acceptKw('OR')) {
      const r = this.and()
      e = e.k === 'fn' && e.name === 'or' && e.op && !e.alias ? { ...e, args: [...e.args, r] } : { k: 'fn', name: 'or', args: [e, r], op: true }
    }
    return e
  }

  private and(): Expr {
    let e = this.not()
    while (this.isKw('AND')) {
      this.i++
      const r = this.not()
      e = e.k === 'fn' && e.name === 'and' && e.op && !e.alias ? { ...e, args: [...e.args, r] } : { k: 'fn', name: 'and', args: [e, r], op: true }
    }
    return e
  }

  private not(): Expr {
    // 24.8 and 25.8 read a parenthesized operand as the function call instead of the operator.
    const parenCall = this.version !== undefined && this.atLeast(24) && !this.atLeast(26) && this.isOp('(', this.peek())
    if (this.isKw('NOT') && !parenCall) {
      this.i++
      // `not()` is the function with no arguments, not the operator over an empty tuple.
      if (this.isOp('(') && this.isOp(')', this.peek()))
        throw new CHError(this.atLeast(26) ? 43 : 42, "Number of arguments for function not doesn't match: passed 0")
      // NOT binds looser than comparisons: NOT 0 + NOT 0 is NOT (0 + NOT 0).
      return { k: 'fn', name: 'not', args: [this.isNull()], op: true }
    }
    return this.isNull()
  }

  private isNull(): Expr {
    let e = this.between()
    while (this.isKw('IS')) {
      this.i++
      const neg = this.acceptKw('NOT')
      this.expectKw('NULL')
      e = { k: 'fn', name: neg ? 'isNotNull' : 'isNull', args: [e], op: true }
    }
    return e
  }

  private between(): Expr {
    const e = this.comparison()
    const neg = this.isKw('NOT') && this.isKw('BETWEEN', this.peek())
    if (neg || this.isKw('BETWEEN')) {
      this.i += neg ? 2 : 1
      const lo = this.comparison()
      this.expectKw('AND')
      const hi = this.comparison()
      return neg
        ? {
            k: 'fn',
            name: 'or',
            args: [
              { k: 'fn', name: 'less', args: [e, lo], op: true },
              { k: 'fn', name: 'greater', args: [e, hi], op: true },
            ],
            op: true,
          }
        : {
            k: 'fn',
            name: 'and',
            args: [
              { k: 'fn', name: 'greaterOrEquals', args: [e, lo], op: true },
              { k: 'fn', name: 'lessOrEquals', args: [e, hi], op: true },
            ],
            op: true,
          }
    }
    return e
  }

  private comparison(): Expr {
    let e = this.concat()
    for (;;) {
      const tok = this.cur
      if (tok.kind === 'op' && COMPARISON[tok.value]) {
        this.i++
        const op = COMPARISON[tok.value] as string
        // x op ANY/SOME/ALL (subquery): equality becomes IN, the others compare with the extreme element.
        const quant = this.isKw('ANY') || this.isKw('SOME') ? 'any' : this.isKw('ALL') ? 'all' : null
        if (quant && this.isOp('(', this.peek(1)) && this.startsQuery(2)) {
          this.i++
          const subq = this.inRhs()
          if (subq.k === 'subq') {
            e = this.quantified(op, quant, e, subq)
            continue
          }
        }
        // `1 != NOT 1` parses as notEquals(1, not(1)).
        let rhs: Expr
        if (this.isKw('NOT') && !this.isOp('(', this.peek())) {
          this.i++
          rhs = { k: 'fn', name: 'not', args: [this.not()], op: true }
        } else rhs = this.concat()
        e = { k: 'fn', name: op, args: [e, rhs], op: true }
        continue
      }
      let neg = false
      const save = this.i
      this.acceptKw('GLOBAL')
      if (this.acceptKw('NOT')) neg = true
      if (this.acceptKw('LIKE')) e = { k: 'fn', name: neg ? 'notLike' : 'like', args: [e, this.concat()], op: true }
      else if (this.acceptKw('ILIKE')) e = { k: 'fn', name: neg ? 'notILike' : 'ilike', args: [e, this.concat()], op: true }
      else if (this.acceptKw('REGEXP')) e = { k: 'fn', name: neg ? 'notMatch' : 'match', args: [e, this.concat()], op: true }
      else if (this.acceptKw('IN')) e = { k: 'fn', name: neg ? 'notIn' : 'in', args: [e, this.inRhs()], op: true }
      else {
        this.i = save
        return e
      }
    }
  }

  private inRhs(): Expr {
    if (this.isOp('(') && this.startsQuery(1)) {
      this.i++
      const q = this.union()
      this.expectOp(')')
      return { k: 'subq', q }
    }
    return this.concat()
  }

  /** The rewrite ClickHouse gives `x op ANY|ALL (subquery)`. */
  private quantified(op: string, quant: 'any' | 'all', x: Expr, subq: Expr & { k: 'subq' }): Expr {
    if (op === 'equals' && quant === 'any') return { k: 'fn', name: 'in', args: [x, subq], op: true }
    if (op === 'notEquals' && quant === 'all') return { k: 'fn', name: 'notIn', args: [x, subq], op: true }
    // = ALL and != ANY only hold when the subquery has one distinct value, so they compare with the full groups.
    if (op === 'equals' || op === 'notEquals') return { k: 'fn', name: op === 'equals' ? 'in' : 'notIn', args: [x, this.fullGroups(subq)], op: true }
    const agg = op === 'less' || op === 'lessOrEquals' ? (quant === 'any' ? 'max' : 'min') : quant === 'any' ? 'min' : 'max'
    return {
      k: 'fn',
      name: op,
      args: [
        x,
        {
          k: 'subq',
          q: { ...subq.q, selects: subq.q.selects.map((s) => ({ ...s, columns: s.columns.map((c) => ({ k: 'fn', name: agg, args: [c] }) as Expr) })) },
        },
      ],
      op: true,
    }
  }

  /** `(SELECT ... GROUP BY col HAVING count() = (SELECT count() ...))`: the values that fill the whole subquery. */
  private fullGroups(subq: Expr & { k: 'subq' }): Expr {
    const sel = subq.q.selects[0] as Select
    const total: Expr = { k: 'subq', q: { ...subq.q, selects: [{ ...sel, columns: [{ k: 'fn', name: 'count', args: [] }] }] } }
    const grouped: Select = {
      ...sel,
      // materialize() keeps an integer literal from reading as a SELECT-list position.
      groupBy: sel.columns.map((c): Expr => ({ k: 'fn', name: 'materialize', args: [c] })),
      having: { k: 'fn', name: 'equals', args: [{ k: 'fn', name: 'count', args: [] }, total] },
    }
    return { k: 'subq', q: { ...subq.q, selects: [grouped] } }
  }

  private concat(): Expr {
    let e = this.additive()
    // a || b || c is one variadic concat call, not nested pairs.
    while (this.acceptOp('||')) {
      const r = this.additive()
      e = e.k === 'fn' && e.name === 'concat' && e.op ? { ...e, args: [...e.args, r] } : { k: 'fn', name: 'concat', args: [e, r], op: true }
    }
    return e
  }

  private additive(): Expr {
    let e = this.multiplicative()
    for (;;) {
      if (this.acceptOp('+')) e = { k: 'fn', name: 'plus', args: [e, this.multiplicative()], op: true }
      else if (this.acceptOp('-')) e = { k: 'fn', name: 'minus', args: [e, this.multiplicative()], op: true }
      else return e
    }
  }

  private multiplicative(): Expr {
    let e = this.unary()
    for (;;) {
      if (this.acceptOp('*')) e = { k: 'fn', name: 'multiply', args: [e, this.unary()], op: true }
      else if (this.acceptOp('/')) e = { k: 'fn', name: 'divide', args: [e, this.unary()], op: true }
      else if (this.acceptOp('%') || this.acceptKw('MOD')) e = { k: 'fn', name: 'modulo', args: [e, this.unary()], op: true }
      else if (this.acceptKw('DIV')) e = { k: 'fn', name: 'intDiv', args: [e, this.unary()], op: true }
      else return e
    }
  }

  private unary(): Expr {
    if (this.acceptOp('-')) {
      const e = this.unary()
      // Only a minus directly before a number folds into the literal: - -1 stays negate(-1).
      const plain = e.k === 'lit' && !e.alias && !(e.raw ?? '').startsWith('-')
      if (plain && typeof e.v === 'number') return { ...e, v: -e.v, raw: `-${e.raw}` }
      if (plain && typeof e.v === 'bigint') return { k: 'lit', v: -e.v, raw: `-${e.raw}` }
      return { k: 'fn', name: 'negate', args: [e], op: true }
    }
    if (this.acceptOp('+')) return this.unary()
    // NOT may appear as an operand of a tighter operator (0 + NOT 0): it then takes the rest at
    // its own, looser precedence.
    if (this.isKw('NOT') && !this.isOp('(', this.peek())) {
      this.i++
      return { k: 'fn', name: 'not', args: [this.isNull()], op: true }
    }
    return this.postfix()
  }

  private postfix(): Expr {
    // Where the operand started, for the raw text a `::` cast of a literal keeps in its name.
    const start = this.cur.pos
    let e = this.primary()
    for (;;) {
      if (this.isOp('[')) {
        this.i++
        const idx = this.expr()
        this.expectOp(']')
        e = { k: 'fn', name: 'arrayElement', args: [e, idx], op: true }
      } else if (this.isOp('::')) {
        // Before 25.8 the cast operator read a literal token's raw text as a quoted string, so a
        // binary/hex literal prefix made it fail to parse the quote.
        if (e.k === 'lit' && e.bin && this.version && compareVersions(this.version, parseVersion('25.8')) < 0)
          throw new CHError(26, 'Cannot parse quoted string: expected opening quote')
        // The same raw-text cast keeps a literal wider than 64 bits exact: CAST('314...872', 'UInt128').
        if (e.k === 'lit' && typeof e.v === 'bigint' && (e.v > 18446744073709551615n || e.v < -9223372036854775808n))
          e = { k: 'lit', v: e.raw ?? String(e.v), raw: e.raw }
        const opPos = this.cur.pos
        this.i++
        e = { k: 'cast', e, type: this.typeText(), op: true, raw: this.sql.slice(start, opPos).trim() }
      } else if (this.isOp('.') && this.peek().kind === 'number') {
        this.i++
        const n = Number(this.cur.value)
        this.i++
        e = { k: 'fn', name: 'tupleElement', args: [e, { k: 'lit', v: n, raw: String(n) }], op: true }
      } else if (this.cur.kind === 'number' && /^\.\d+$/.test(String(this.cur.value))) {
        // `t.1` lexes the `.1` as a number.
        const n = Number(String(this.cur.value).slice(1))
        this.i++
        e = { k: 'fn', name: 'tupleElement', args: [e, { k: 'lit', v: n, raw: String(n) }], op: true }
      } else return e
    }
  }

  /** A type name with its argument list, as raw text. */
  private typeText(): string {
    const start = this.cur.pos
    this.ident()
    if (this.isOp('(')) {
      let depth = 0
      do {
        if (this.isOp('(')) depth++
        else if (this.isOp(')')) depth--
        this.i++
      } while (depth > 0 && this.cur.kind !== 'eof')
    }
    const end = this.cur.pos
    // A trailing comma inside the argument list is accepted, and printed without it.
    const raw = this.sql.slice(start, end).trim()
    if (!this.atLeast(24, 8)) return raw
    let out = ''
    let q: string | null = null
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i] as string
      if (q) {
        out += c
        if (c === '\\') out += raw[++i] ?? ''
        else if (c === q) q = null
        continue
      }
      if (c === "'" || c === '"' || c === '`') q = c
      if (c === ',') {
        let j = i + 1
        while (j < raw.length && /\s/.test(raw[j] as string)) j++
        let k = i - 1
        while (k >= 0 && /\s/.test(raw[k] as string)) k--
        // Drop one trailing comma; a second one stays and is a syntax error.
        if (raw[j] === ')' && raw[k] !== ',') continue
      }
      out += c
    }
    return out
  }

  private number(src: string): Expr {
    const text = src.replace(/_/g, '')
    const hex = /^0x([\da-f]*)\.?([\da-f]*)(?:p([+-]?\d+))?$/i.exec(text)
    if (hex && (hex[3] !== undefined || text.includes('.'))) {
      // hex float: the exponent is a power of two
      const v = Number.parseInt((hex[1] as string) + (hex[2] as string) || '0', 16) * 2 ** (Number(hex[3] ?? 0) - 4 * (hex[2] as string).length)
      return { k: 'lit', v, raw: text, float: true } as Expr
    }
    // Leading zeros are plain decimal digits; 0x and 0b go through BigInt, which parses the prefix itself.
    const int = /^0[xb][\da-f]+$/i.test(text) || /^\d+$/.test(text) ? text : ''
    if (int) {
      const big = BigInt(int)
      return { k: 'lit', v: big > BigInt(Number.MAX_SAFE_INTEGER) ? big : Number(big), raw: String(big) }
    }
    return { k: 'lit', v: Number(text), raw: text, float: true } as Expr
  }

  private primary(): Expr {
    const tok = this.cur
    if (tok.kind === 'number') {
      this.i++
      return this.number(tok.value)
    }
    if (tok.kind === 'string') {
      this.i++
      return { k: 'lit', v: tok.value, bin: tok.binary }
    }
    if (tok.kind === 'param') {
      this.i++
      return { k: 'param', name: tok.param?.name as string, type: tok.param?.type as string }
    }
    if (this.isOp('*')) {
      this.i++
      return this.starModifiers({ k: 'star' })
    }
    if (this.isOp('[')) {
      this.i++
      const items: Expr[] = []
      if (!this.isOp(']')) {
        do {
          const item = this.expr()
          if (this.acceptKw('AS')) item.alias = this.ident()
          items.push(item)
        } while (this.acceptOp(','))
      }
      this.expectOp(']')
      return { k: 'array', items }
    }
    if (this.isOp('(')) {
      this.i++
      if (this.startsQuery()) {
        // `((SELECT a) - (SELECT b))` starts like a subquery but is an expression.
        const save = this.i
        try {
          const q = this.union()
          this.expectOp(')')
          return { k: 'subq', q }
        } catch (err) {
          if (!(err instanceof CHError) || err.code !== 62) throw err
          this.i = save
        }
      }
      if (this.acceptOp(')')) return { k: 'tuple', items: [] }
      const first = this.aliased(this.expr())
      // Before 26 a tuple keeps one level of parens: ((1, 2)) is a one-element tuple of a tuple.
      if (this.acceptOp(')'))
        return first.k === 'tuple' && this.version && compareVersions(this.version, parseVersion('26')) < 0 ? { k: 'tuple', items: [first] } : first
      const items = [first]
      while (this.acceptOp(',')) {
        if (this.isOp(')')) break
        items.push(this.aliased(this.expr()))
      }
      this.expectOp(')')
      return { k: 'tuple', items }
    }
    if (tok.kind === 'qident') return this.identifierChain()
    if (tok.kind !== 'ident') return this.fail()
    const upper = tok.value.toUpperCase()
    const next = this.peek()
    if (upper === 'NULL' && !this.isOp('(', next)) {
      this.i++
      return { k: 'lit', v: null, raw: 'NULL' }
    }
    if ((upper === 'TRUE' || upper === 'FALSE') && !this.isOp('(', next)) {
      this.i++
      return { k: 'lit', v: upper === 'TRUE', raw: upper.toLowerCase() }
    }
    if ((upper === 'INF' || upper === 'NAN' || upper === 'INFINITY') && !this.isOp('(', next) && !this.isOp('.', next)) {
      this.i++
      return { k: 'lit', v: upper === 'NAN' ? Number.NaN : Number.POSITIVE_INFINITY, raw: tok.value.toLowerCase(), float: true } as Expr
    }
    if (upper === 'CASE') return this.caseExpr()
    if (
      upper === 'INTERVAL' &&
      (next.kind !== 'op' ? !/^(AS|FROM|WHERE|GROUP|ORDER|LIMIT|HAVING|AND|OR|IS|IN)$/i.test(next.value) || next.kind !== 'ident' : next.value === '-')
    ) {
      this.i++
      let v = this.additive()
      // INTERVAL '2' AS n minute: the alias belongs to the value, the unit follows it.
      // Only take the AS when a unit comes after the name; otherwise it aliases the whole expression.
      if (this.isKw('AS') && this.peek(2).kind === 'ident' && INTERVAL_UNITS[this.peek(2).value.toUpperCase()] !== undefined) {
        this.i++
        v = { ...v, alias: this.ident() }
      }
      if (v.k === 'lit' && typeof v.v === 'string') {
        // A string interval may hold several signed value/unit pairs.
        const matches = [...v.v.matchAll(/(-?\d+)\s+([A-Za-z]+)/g)]
        // Plural units (INTERVAL '2 days') came in 24.1.
        if (matches.some((m) => !this.supportsPluralUnit((m[2] as string).toUpperCase()))) this.fail()
        const parts = matches.map(
          (m) =>
            ({
              k: 'fn',
              name: `toInterval${INTERVAL_UNITS[(m[2] as string).toUpperCase()] ?? 'Second'}`,
              args: [{ k: 'lit', v: Number(m[1]), raw: m[1] }],
            }) as Expr
        )
        if (parts.length === 1) return { ...(parts[0] as Expr), alias: v.alias } as Expr
        if (parts.length > 1) return { k: 'tuple', items: parts }
      }
      const unitTok = this.ident().toUpperCase()
      const unit = INTERVAL_UNITS[unitTok]
      if (!unit) this.fail()
      if (!this.supportsPluralUnit(unitTok)) this.fail()
      return { k: 'fn', name: `toInterval${unit}`, args: [v] }
    }
    if ((upper === 'DATE' || upper === 'TIMESTAMP') && next.kind === 'string') {
      this.i += 2
      return { k: 'fn', name: upper === 'DATE' ? 'toDate' : 'toDateTime', args: [{ k: 'lit', v: next.value }] }
    }
    if (this.isOp('(', next)) return this.functionCall()
    return this.identifierChain()
  }

  private starModifiers(e: Expr & { k: 'star' | 'columns' }): Expr {
    if (this.acceptKw('EXCEPT')) {
      const paren = this.acceptOp('(')
      const names: string[] = []
      do {
        if (this.cur.kind === 'string') {
          names.push(this.cur.value)
          this.i++
        } else names.push(this.ident())
      } while (this.acceptOp(','))
      if (paren) this.expectOp(')')
      e.except = names
    }
    while (this.acceptKw('APPLY')) {
      const f = this.expr()
      // APPLY lambda takes exactly one parenthesized identifier and a body.
      if (f.k === 'fn' && f.name.toLowerCase() === 'lambda') {
        const params = f.args[0]
        const one =
          params?.k === 'tuple'
            ? params.items.length === 1 && params.items[0]?.k === 'id' && params.items[0].parts.length === 1
            : params?.k === 'fn' && params.name.toLowerCase() === 'tuple'
              ? params.args.length === 1 && params.args[0]?.k === 'id' && params.args[0].parts.length === 1
              : false
        if (f.args.length !== 2 || !one) this.fail()
      }
      if (!e.apply) e.apply = []
      e.apply.push(f)
    }
    return e
  }

  private identifierChain(): Expr {
    const parts = [this.ident()]
    while (this.isOp('.') && (this.peek().kind === 'ident' || this.peek().kind === 'qident' || this.isOp('*', this.peek()))) {
      this.i++
      if (this.acceptOp('*')) return this.starModifiers({ k: 'star', qual: parts })
      parts.push(this.ident())
    }
    return { k: 'id', parts }
  }

  private caseExpr(): Expr {
    this.i++
    let base: Expr | undefined
    if (!this.isKw('WHEN')) base = this.expr()
    const whens: [Expr, Expr][] = []
    while (this.acceptKw('WHEN')) {
      const w = this.expr()
      this.expectKw('THEN')
      whens.push([w, this.expr()])
    }
    let els: Expr | undefined
    if (this.acceptKw('ELSE')) els = this.expr()
    this.expectKw('END')
    return { k: 'case', base, whens, else: els }
  }

  /**
   * dateAdd/dateSub(unit, n, date) or (date, interval), and dateDiff(unit, a, b).
   * The unit is a bare word, not an expression, so these have their own grammar.
   */
  private dateCall(upper: string): Expr {
    const unitTok = this.cur.kind === 'ident' ? this.cur.value.toUpperCase() : ''
    const unitForm = INTERVAL_UNITS[unitTok] !== undefined && this.isOp(',', this.peek())
    if (upper.includes('DIFF')) {
      // dateDiff(): the arity error comes from the function, not the parser.
      if (this.isOp(')')) {
        this.i++
        return { k: 'fn', name: 'dateDiff', args: [] }
      }
      const args: Expr[] = []
      if (this.cur.kind === 'ident' && INTERVAL_UNITS[unitTok] && this.supportsPluralUnit(unitTok)) args.push({ k: 'lit', v: this.ident().toLowerCase() })
      else args.push(this.aliased(this.expr()))
      while (this.acceptOp(',')) args.push(this.aliased(this.expr()))
      this.expectOp(')')
      return { k: 'fn', name: 'dateDiff', args }
    }
    const sub = upper.includes('SUB')
    const op = sub ? 'minus' : 'plus'
    if (!unitForm) {
      const date = this.aliased(this.expr())
      this.expectOp(',')
      const interval = this.aliased(this.expr())
      this.expectOp(')')
      return { k: 'fn', name: op, args: [date, interval] }
    }
    const unit = this.ident().toUpperCase()
    this.expectOp(',')
    const n = this.aliased(this.expr())
    this.expectOp(',')
    const date = this.aliased(this.expr())
    this.expectOp(')')
    // An unknown plural unit in an old version stays an identifier, as the server saw it.
    const interval: Expr = this.supportsPluralUnit(unit)
      ? { k: 'fn', name: `toInterval${INTERVAL_UNITS[unit]}`, args: [n] }
      : { k: 'id', parts: [unit.toLowerCase()] }
    return { k: 'fn', name: op, args: [date, interval] }
  }

  /** 26.x prints a wide signed CAST argument as a quoted literal when it fits the target type. */
  private wideCastQuoted(e: Expr, type: string): boolean {
    if (this.before('26')) return false
    const m = /^Int(128|256)$/.exec(type.trim())
    if (!m || e.k !== 'lit') return false
    const n = typeof e.v === 'bigint' ? e.v : typeof e.v === 'number' && Number.isInteger(e.v) ? BigInt(e.v) : null
    if (n === null) return false
    const bound = 1n << BigInt(Number(m[1]) - 1)
    return n >= -bound && n < bound
  }

  private functionCall(): Expr {
    const name = this.ident()
    const upper = name.toUpperCase()
    this.expectOp('(')
    if (upper === 'CAST') {
      const e = this.expr()
      let alias: string | undefined
      // cast(x lhs AS T): the pre-AS name is an alias of the argument.
      if (this.cur.kind === 'ident' && this.isKw('AS', this.peek())) {
        alias = this.ident()
        this.expectKw('AS')
        const type = this.typeText()
        this.expectOp(')')
        return { k: 'cast', e: { ...e, alias }, type }
      }
      if (this.acceptKw('AS')) {
        const first = this.typeText()
        // cast(x AS lhs, T): the first name was an alias, not the type.
        if (this.isOp(',')) {
          this.expectOp(',')
          const t = this.aliased(this.expr())
          this.expectOp(')')
          return { k: 'cast', e: { ...e, alias: first }, type: String((t as { v: unknown }).v), typeExpr: t }
        }
        let type = first
        // cast(x AS lhs AS T): the first name was an alias.
        if (this.acceptKw('AS')) {
          alias = type
          type = this.typeText()
        }
        this.expectOp(')')
        const target = alias ? { ...e, alias } : e
        return { k: 'cast', e: target, type, op: this.wideCastQuoted(target, type) || undefined }
      }
      this.aliased(e)
      this.expectOp(',')
      const t = this.aliased(this.expr())
      this.expectOp(')')
      const type = String((t as { v: unknown }).v)
      return { k: 'cast', e, type, typeExpr: t, op: this.wideCastQuoted(e, type) || undefined }
    }
    if (upper === 'EXTRACT' && this.cur.kind === 'ident' && INTERVAL_UNITS[this.cur.value.toUpperCase()] && this.isKw('FROM', this.peek())) {
      const unit = INTERVAL_UNITS[this.ident().toUpperCase()] as string
      this.expectKw('FROM')
      const e = this.expr()
      this.expectOp(')')
      const fn: Record<string, string> = {
        Second: 'toSecond',
        Minute: 'toMinute',
        Hour: 'toHour',
        Day: 'toDayOfMonth',
        Month: 'toMonth',
        Year: 'toYear',
        Week: 'toISOWeek',
        Quarter: 'toQuarter',
      }
      return { k: 'fn', name: fn[unit] ?? 'toSecond', args: [e] }
    }
    if (upper === 'COLUMNS') {
      const re = this.cur.value
      this.i++
      this.expectOp(')')
      return this.starModifiers({ k: 'columns', re })
    }
    if (upper === 'TRIM' && (this.isKw('BOTH') || this.isKw('LEADING') || this.isKw('TRAILING'))) {
      const mode = this.ident().toUpperCase()
      const chars = this.aliased(this.expr())
      this.expectKw('FROM')
      const e = this.aliased(this.expr())
      this.expectOp(')')
      // Before 25.8 trim() was rewritten to a regexp; afterwards the trim function itself is kept.
      if (!this.before('25.8')) {
        // 25.8 folds an empty character set to the input string.
        if (this.before('26') && chars.k === 'lit' && chars.v === '') return e
        return { k: 'fn', name: mode === 'BOTH' ? 'trimBoth' : mode === 'LEADING' ? 'trimLeft' : 'trimRight', args: [e, chars] }
      }
      if (this.constString(chars) === '' && mode !== 'BOTH') throw new CHError(chars.k !== 'lit' && this.before('24') ? 42 : 36, 'Empty character set for trim')
      const lit = (s: string): Expr => ({ k: 'lit', v: s })
      const quoted = (): Expr => ({ k: 'fn', name: 'regexpQuoteMeta', args: [chars] })
      const pattern = (...parts: Expr[]): Expr => ({ k: 'fn', name: 'concat', args: parts })
      if (mode === 'BOTH') return { k: 'fn', name: 'replaceRegexpAll', args: [e, pattern(lit('^['), quoted(), lit(']+|['), quoted(), lit(']+$')), lit('')] }
      const lead = mode === 'LEADING'
      return { k: 'fn', name: 'replaceRegexpOne', args: [e, pattern(lit(lead ? '^[' : '['), quoted(), lit(lead ? ']+' : ']+$')), lit('')] }
    }
    // substring(s FROM pos [FOR len]): the FROM form spells the arguments differently.
    if (upper === 'SUBSTRING' || upper === 'SUBSTR' || upper === 'MID') {
      const first = this.aliased(this.expr())
      if (this.acceptKw('FROM')) {
        const args = [first, this.aliased(this.expr())]
        if (this.acceptKw('FOR')) args.push(this.aliased(this.expr()))
        this.expectOp(')')
        return { k: 'fn', name: 'substring', args }
      }
      const fn: Expr & { k: 'fn' } = { k: 'fn', name, args: [first] }
      while (this.acceptOp(',')) fn.args.push(this.aliased(this.expr()))
      this.expectOp(')')
      return fn
    }
    // position(needle IN haystack) is position(haystack, needle).
    if (upper === 'POSITION') {
      const first = this.aliased(this.expr())
      // position(needle IN haystack) parses IN as an operator; the server reads it as position(haystack, needle).
      if (first.k === 'fn' && first.name.toLowerCase() === 'in' && first.args.length === 2) {
        this.expectOp(')')
        return { k: 'fn', name: 'position', args: [first.args[1] as Expr, first.args[0] as Expr] }
      }
      const fn: Expr & { k: 'fn' } = { k: 'fn', name, args: [first] }
      while (this.acceptOp(',')) fn.args.push(this.aliased(this.expr()))
      this.expectOp(')')
      return fn
    }
    if (/^(DATE|TIMESTAMP)_?(ADD|SUB|DIFF)$/.test(upper)) return this.dateCall(upper)
    const fn: Expr & { k: 'fn' } = { k: 'fn', name, args: [] }
    // NOT(...) is the not operator under another spelling, and the server names it lowercase.
    if (upper === 'NOT') fn.name = 'not'
    // f(DISTINCT) alone reads a column named DISTINCT, and so does f(DISTINCT, ...).
    if (this.isKw('DISTINCT') && !this.isOp(')', this.peek()) && !this.isOp(',', this.peek())) {
      this.i++
      fn.distinct = true
    } else if (this.isKw('ALL') && !this.isOp(')', this.peek()) && !this.isOp(',', this.peek())) this.i++
    if (!this.isOp(')')) {
      do {
        if (this.isOp('*') && (this.isOp(')', this.peek()) || this.isOp(',', this.peek()))) {
          this.i++
          // count(*) is count(); in any other function * stands for every column.
          if (name.toLowerCase() !== 'count') fn.args.push({ k: 'star' })
          continue
        }
        const bare = this.isKw('SELECT') || this.isKw('WITH')
        fn.args.push(bare ? { k: 'subq' as const, q: this.union() } : this.aliased(this.expr()))
      } while (this.acceptOp(','))
    }
    this.expectOp(')')
    // Parametric aggregate: quantile(0.9)(x)
    if (this.isOp('(')) {
      this.i++
      fn.params = fn.args
      fn.args = []
      if (this.acceptKw('DISTINCT')) fn.distinct = true
      if (!this.isOp(')')) {
        do fn.args.push(this.expr())
        while (this.acceptOp(','))
      }
      this.expectOp(')')
    }
    if (this.acceptKw('RESPECT', 'NULLS')) fn.respectNulls = true
    else this.acceptKw('IGNORE', 'NULLS')
    if (this.acceptKw('FILTER')) {
      this.expectOp('(')
      this.expectKw('WHERE')
      const cond = this.expr()
      this.expectOp(')')
      fn.name = `${fn.name}If`
      fn.args.push(cond)
    }
    if (this.acceptKw('OVER')) fn.over = this.windowSpec()
    return fn
  }
}

export function parse(sql: string, version?: ClickHouseVersion): Statement {
  return new Parser(sql, version).statement()
}

export type { Query, Select }
