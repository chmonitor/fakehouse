/**
 * fakehouse: a fake ClickHouse HTTP server for demos, as a Cloudflare Worker.
 *
 * Demo only. It makes no outbound calls, stores nothing and must never stand
 * in for a real server that holds data.
 */

import { addressedInstance, type ClusterConfig, instanceInfo, parseClusterConfig } from './cluster'
import { clickhouseBlocks } from './compress'
import { profileFor, type SchemaProfile, SUPPORTED_VERSIONS } from './data/schema'
import { unknownSetting } from './engine/messages'
import { isWrite, runSql } from './engine/run'
import { CHError, httpStatusFor } from './errors'
import { render, resolveFormat } from './formats/index'
import { formatProfile } from './formats/profile'
import { parseVersion } from './versions'

export interface Env {
  /** Default ClickHouse version, or one per instance: `25.8` or `25.8,25.8,24.8`. */
  MOCK_CLICKHOUSE_VERSION?: string
  /** Number of simulated instances (default 3). */
  INSTANCES?: string
  /** Comma-separated instance indexes that refuse connections. */
  DOWN_INSTANCES?: string
  /** Optional shared password; when set, requests must present it. */
  MOCK_CH_KEY?: string
}

const DEFAULT_VERSION = '25.8'

/** URL parameters that are HTTP-interface options, not settings. */
const HTTP_PARAMS = new Set([
  'query',
  'database',
  'default_format',
  'user',
  'password',
  'quota_key',
  'query_id',
  'session_id',
  'session_timeout',
  'session_check',
  'compress',
  'decompress',
  'buffer_size',
  'wait_end_of_query',
  'stacktrace',
  'role',
  'client_protocol_version',
  'version',
])

const EXPOSE = [
  'X-ClickHouse-Query-Id',
  'X-ClickHouse-Summary',
  'X-ClickHouse-Server-Display-Name',
  'X-ClickHouse-Format',
  'X-ClickHouse-Timezone',
  'X-ClickHouse-Exception-Code',
]

function credentials(req: Request, url: URL): { user: string; password: string } {
  const basic = req.headers.get('authorization')
  if (basic?.toLowerCase().startsWith('basic ')) {
    try {
      const [user = 'default', ...rest] = atob(basic.slice(6).trim()).split(':')
      return { user: user || 'default', password: rest.join(':') }
    } catch {}
  }
  return {
    user: req.headers.get('x-clickhouse-user') ?? url.searchParams.get('user') ?? 'default',
    password: req.headers.get('x-clickhouse-key') ?? url.searchParams.get('password') ?? '',
  }
}

function randomTag(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((b) => String.fromCharCode(97 + (b % 26))).join('')
}

function baseHeaders(version: string, displayName: string, tz: string, queryId: string): Headers {
  const v = parseVersion(version)
  const h = new Headers({
    'X-ClickHouse-Server-Display-Name': displayName,
    'X-ClickHouse-Timezone': tz,
    'X-ClickHouse-Query-Id': queryId,
  })
  const at = (major: number, minor: number) => v.major > major || (v.major === major && v.minor >= minor)
  if (at(26, 1)) {
    h.set('X-ClickHouse-Exception-Tag', randomTag())
    h.set('Access-Control-Expose-Headers', [...EXPOSE, 'X-ClickHouse-Exception-Tag'].join(','))
  } else if (at(25, 8)) h.set('Access-Control-Expose-Headers', EXPOSE.join(','))
  return h
}

function cors(h: Headers, settings: Record<string, string>): void {
  if (settings.add_http_cors_header === '1') h.set('Access-Control-Allow-Origin', '*')
}

async function readQuery(req: Request, url: URL): Promise<string> {
  const fromUrl = url.searchParams.get('query') ?? ''
  const body = req.method === 'POST' ? await req.text() : ''
  return fromUrl && body ? `${fromUrl}\n${body}` : fromUrl || body
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  const started = Date.now()
  const cfg: ClusterConfig = parseClusterConfig(env, DEFAULT_VERSION)

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, X-ClickHouse-User, X-ClickHouse-Key, X-ClickHouse-Format, X-ClickHouse-Version, X-Fakehouse-Instance',
        'Access-Control-Max-Age': '86400',
      },
    })
  }
  if (url.pathname === '/ping' || url.pathname === '/replicas_status') return new Response('Ok.\n', { headers: { 'Content-Type': 'text/html; charset=UTF-8' } })
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') return new Response('Method not allowed\n', { status: 405 })

  const instance = addressedInstance(url, req.headers, cfg)
  const versionOverride = req.headers.get('x-clickhouse-version') ?? undefined
  const now = started / 1000
  const inst = instanceInfo(cfg, instance ?? 0, now, versionOverride)
  const profile = profileFor(inst.version)
  const queryId = url.searchParams.get('query_id') ?? crypto.randomUUID()
  const settings: Record<string, string> = {}
  const params: Record<string, string> = {}
  for (const [k, v] of url.searchParams) {
    if (k.startsWith('param_')) params[k.slice(6)] = v
    else if (!HTTP_PARAMS.has(k) && !k.startsWith('http_header_')) settings[k] = v
  }
  const tz = settings.session_timezone || 'UTC'
  const headers = baseHeaders(inst.version, inst.hostName, tz, queryId)
  cors(headers, settings)
  // clickhouse-go sets compress=1 for LZ4 and ZSTD. The block method may be NONE; the client reads it.
  const blockCompress = ['1', 'true', 'yes'].includes(url.searchParams.get('compress') ?? '')

  const finish = (status: number, body: string | Uint8Array | null): Response => {
    if (blockCompress && body !== null && body.length > 0) {
      const raw = typeof body === 'string' ? new TextEncoder().encode(body) : body
      return new Response(clickhouseBlocks(raw), { status, headers })
    }
    if (status === 200) return encoded(body, compression(settings, req.headers), headers)
    return new Response(body, { status, headers })
  }

  const fail = (e: CHError) => {
    headers.set('X-ClickHouse-Exception-Code', String(e.code))
    headers.set('Content-Type', 'text/plain; charset=UTF-8')
    return finish(httpStatusFor(e.code), e.body(inst.version, profile.errorNames))
  }

  if (instance === null) return fail(new CHError(36, `fakehouse has ${cfg.instances} instances; address them as /i/0 .. /i/${cfg.instances - 1}`))
  if (cfg.down.has(instance)) {
    // A stopped server does not answer at all; this is the closest a Worker can get.
    return new Response(`fakehouse: instance ${instance} (${inst.hostName}) is down: connection refused\n`, {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
    })
  }

  const { user, password } = credentials(req, url)
  if (env.MOCK_CH_KEY && password !== env.MOCK_CH_KEY) {
    return fail(new CHError(516, `${user}: Authentication failed: password is incorrect, or there is no user with such name`))
  }

  try {
    const msgCtx = { version: parseVersion(inst.version), analyzer: true, sql: '' }
    const known = settingNames(profile)
    for (const name of Object.keys(settings)) if (!known.has(name)) throw unknownSetting(msgCtx, name)

    const sql = await readQuery(req, url)
    if (!sql.trim()) throw new CHError(62, 'Empty query')
    const write = isWrite(sql)
    if (write === 'insert' && req.method === 'POST') {
      headers.set('X-ClickHouse-Summary', summary(0, 0, 0, Date.now() - started))
      return finish(200, '')
    }
    if (write) {
      throw new CHError(164, `${user}: Cannot execute query in readonly mode. fakehouse is a read-only demo server`)
    }

    const database = url.searchParams.get('database')
    const result = runSql(sql, {
      cluster: cfg,
      instance,
      version: versionOverride,
      params,
      settings,
      now,
      database: database && !/^i\/\d+$/.test(database) ? database : undefined,
      queryId,
    })
    const formatName = result.statement.format ?? url.searchParams.get('default_format') ?? req.headers.get('x-clickhouse-format') ?? 'TabSeparated'
    const resolved = resolveFormat(formatName)
    const fp = formatProfile(
      parseVersion(inst.version),
      { ...settings, ...stringSettings(result.statement.settings) },
      url.searchParams.get('client_protocol_version')
    )
    const bytesRead = result.rows.length * Math.max(1, result.cols.length) * 8
    const elapsed = (Date.now() - started) / 1000
    const out = render(
      formatName,
      {
        cols: result.cols,
        rows: result.rows,
        stats: { elapsed, rowsRead: result.rows.length, bytesRead },
        limited: result.limited,
        rowsBeforeLimit: result.rowsBeforeLimit,
        tz,
      },
      fp
    )
    headers.set('Content-Type', out.contentType)
    if (out.filename) headers.set('Content-Disposition', `attachment; filename="${out.filename}"`)
    // ClickHouse echoes the format name as written (TSV stays TSV), with its canonical case.
    headers.set('X-ClickHouse-Format', canonicalCase(formatName, resolved))
    headers.set('X-ClickHouse-Summary', summary(result.rows.length, bytesRead, result.rows.length, Date.now() - started))
    return finish(200, req.method === 'HEAD' ? null : out.body)
  } catch (e) {
    if (e instanceof CHError) return fail(e)
    console.error(e)
    return fail(new CHError(1001, `fakehouse internal error: ${(e as Error).message}`))
  }
}

/** Encoding for the response: only when the client enabled it and offers one the Worker can produce (gzip, deflate). */
function compression(settings: Record<string, string>, req: Headers): 'gzip' | 'deflate' | null {
  if (settings.enable_http_compression !== '1' && settings.enable_http_compression !== 'true') return null
  const offered = new Set((req.get('accept-encoding') ?? '').split(',').map((e) => e.split(';')[0]?.trim().toLowerCase()))
  return offered.has('gzip') ? 'gzip' : offered.has('deflate') ? 'deflate' : null
}

function encoded(body: string | Uint8Array | null, encoding: 'gzip' | 'deflate' | null, headers: Headers): Response {
  if (!encoding || body === null) return new Response(body, { status: 200, headers })
  headers.set('Content-Encoding', encoding)
  const stream = new Response(body).body?.pipeThrough(new CompressionStream(encoding))
  return new Response(stream, { status: 200, headers, encodeBody: 'manual' })
}

const canonicalCase = (written: string, resolved: string | null) => (resolved && resolved.toLowerCase() === written.toLowerCase() ? resolved : written)

const knownSettings = new WeakMap<SchemaProfile, Set<string>>()

/** Setting names of a version, built once per isolate instead of per request. */
function settingNames(profile: SchemaProfile): Set<string> {
  let names = knownSettings.get(profile)
  if (!names) {
    names = new Set(profile.settings.map(([n]) => n))
    knownSettings.set(profile, names)
  }
  return names
}

const stringSettings = (s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)]))

function summary(rows: number, bytes: number, resultRows: number, ms: number): string {
  return JSON.stringify({
    read_rows: String(rows),
    read_bytes: String(bytes),
    written_rows: '0',
    written_bytes: '0',
    total_rows_to_read: String(rows),
    result_rows: String(resultRows),
    result_bytes: String(bytes),
    elapsed_ns: String(Math.round(ms * 1e6)),
  })
}

export default {
  fetch: (req: Request, env: Env) => handle(req, env),
} satisfies ExportedHandler<Env>

export { SUPPORTED_VERSIONS }
