import { type Env, handle } from '../../src/index'

export async function query(
  sql: string,
  opts: { env?: Env; search?: Record<string, string>; headers?: Record<string, string>; path?: string; method?: string; body?: string } = {}
) {
  const url = new URL(`http://fakehouse.test${opts.path ?? '/'}`)
  if (sql) url.searchParams.set('query', sql)
  for (const [k, v] of Object.entries(opts.search ?? {})) url.searchParams.set(k, v)
  const res = await handle(new Request(url, { method: opts.method ?? 'GET', headers: opts.headers, body: opts.body }), opts.env ?? {})
  return { status: res.status, headers: res.headers, body: await res.text() }
}

export const json = async (sql: string, opts: Parameters<typeof query>[1] = {}) => {
  const r = await query(`${sql} FORMAT JSON`, opts)
  if (r.status !== 200) throw new Error(r.body)
  return JSON.parse(r.body) as { meta: { name: string; type: string }[]; data: Record<string, unknown>[]; rows: number }
}
