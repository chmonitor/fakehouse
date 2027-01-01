export type Expr =
  | { k: 'lit'; v: unknown; raw?: string; alias?: string; bin?: 'b' | 'x' }
  | { k: 'id'; parts: string[]; alias?: string }
  | { k: 'star'; qual?: string[]; except?: string[]; apply?: Expr[]; alias?: string }
  | { k: 'columns'; re: string; except?: string[]; apply?: Expr[]; alias?: string }
  | {
      k: 'fn'
      name: string
      args: Expr[]
      params?: Expr[]
      distinct?: boolean
      over?: WindowSpec
      /** RESPECT NULLS after the call. */
      respectNulls?: boolean
      /** Written as an operator (`a + b`), for naming. */
      op?: boolean
      alias?: string
    }
  | { k: 'lambda'; params: string[]; body: Expr; alias?: string }
  | { k: 'array'; items: Expr[]; alias?: string }
  | { k: 'tuple'; items: Expr[]; alias?: string }
  | { k: 'subq'; q: Query; alias?: string; n?: number }
  | { k: 'param'; name: string; type: string; alias?: string }
  | { k: 'cast'; e: Expr; type: string; op?: boolean; alias?: string; typeExpr?: Expr; raw?: string }
  | { k: 'case'; base?: Expr; whens: [Expr, Expr][]; else?: Expr; alias?: string }

export interface WindowSpec {
  ref?: string
  partitionBy: Expr[]
  orderBy: OrderItem[]
  frame?: { unit: 'ROWS' | 'RANGE'; start: FrameBound; end: FrameBound }
}

export type FrameBound = { kind: 'unbounded' | 'current' } | { kind: 'preceding' | 'following'; n: number; raw?: string }

export interface OrderItem {
  e: Expr
  desc: boolean
  nullsFirst?: boolean
  /** COLLATE 'locale': compare strings with that locale's collation. */
  collate?: string
  fill?: { from?: Expr; to?: Expr; step?: Expr }
}

export type TableRef =
  | { k: 'table'; db?: string; name: string; alias?: string; final?: boolean }
  | { k: 'subq'; q: Query; alias?: string }
  | { k: 'func'; name: string; args: Expr[]; alias?: string }

export interface Join {
  kind: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS' | 'COMMA'
  strictness?: 'ANY' | 'ALL' | 'SEMI' | 'ANTI' | 'ASOF'
  table: TableRef
  on?: Expr
  using?: string[]
}

export interface ArrayJoin {
  left: boolean
  items: Expr[]
}

export interface Select {
  k: 'select'
  with: Expr[]
  ctes: { name: string; q: Query }[]
  distinct: boolean
  columns: Expr[]
  from?: TableRef
  joins: (Join | { arrayJoin: ArrayJoin })[]
  prewhere?: Expr
  where?: Expr
  groupBy?: Expr[] | 'ALL'
  /** GROUP BY GROUPING SETS: one grouping list per set; groupBy holds their union. */
  groupSets?: Expr[][]
  totals?: boolean
  /** GROUP BY ... WITH ROLLUP / WITH CUBE: extra rows for subtotals. */
  groupMod?: 'ROLLUP' | 'CUBE'
  having?: Expr
  windows: Record<string, WindowSpec>
  qualify?: Expr
  orderBy?: OrderItem[]
  limitBy?: { n: Expr; offset: Expr; by: Expr[] }
  limit?: Expr
  offset?: Expr
  /** LIMIT ... WITH TIES: keep rows tied with the last one on ORDER BY. */
  withTies?: boolean
  settings: Record<string, unknown>
}

export interface Query {
  k: 'union'
  selects: Select[]
  /** Between consecutive selects: the UNION flavour, or INTERSECT / EXCEPT with an optional ' ALL'. */
  modes: ('ALL' | 'DISTINCT' | 'INTERSECT' | 'EXCEPT' | 'INTERSECT ALL' | 'EXCEPT ALL')[]
  orderBy?: OrderItem[]
  limit?: Expr
  offset?: Expr
}

export interface Statement {
  query: Query
  format?: string
  settings: Record<string, unknown>
}
