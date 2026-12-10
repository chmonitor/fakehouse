# fakehouse

A fake ClickHouse HTTP server for demos, running as a Cloudflare Worker. It answers the SQL that
[chmonitor](https://github.com/chmonitor/chmonitor) sends with fixture data. Column names and types, output
formats and error responses match real ClickHouse 23.3, 24.8, 25.8 and 26.10, and differential tests check this.

> **Demo only.** fakehouse has no storage. It accepts and discards INSERTs, refuses DDL, makes no outbound
> calls and stores no credentials. Never point a real operator or real data at it.

Live: `https://fakehouse.chmonitor.dev` (also `https://fakehouse.duyet.workers.dev`)

```sh
curl 'https://fakehouse.chmonitor.dev/?query=SELECT%20version()'
curl 'https://fakehouse.chmonitor.dev/i/1?query=SELECT%20hostName(),%20uptime()%20FORMAT%20JSONEachRow'
curl -H 'X-ClickHouse-Version: 23.3' 'https://fakehouse.chmonitor.dev/?query=SELECT%20*%20FROM%20system.clusters%20FORMAT%20PrettyCompact'
```

## What it does

- **HTTP interface.** GET and POST, `?query=` and/or the request body, `/ping`, `default_format`, the
  `FORMAT` clause, the `X-ClickHouse-Format` header, `database`, `param_*` query parameters (a missing one is
  error 456, as on a real server), settings checked against the version's setting list (an unknown one is error
  115), and `X-ClickHouse-*` response headers (format, timezone, display name, query id, summary, exception code).
  Error bodies and HTTP statuses follow each version.
- **SQL engine.** A real parser and executor, not canned answers: joins, subqueries, CTEs, UNION, GROUP BY,
  window functions, ARRAY JOIN, WITH FILL, LIMIT BY, about 400 functions and the analyzer's type rules
  (LowCardinality, Nullable, exact 64-bit integers).
- **System tables.** Every `system.*` table of the emulated version, with that version's columns. Rows are
  generated relative to the current time.
- **Version matrix.** `MOCK_CLICKHOUSE_VERSION` (default `25.8`) or the `X-ClickHouse-Version` request header
  picks 23.3, 24.8, 25.8 or 26.10. Other versions use the nearest recorded one at or below them.
- **Simulated cluster.** `INSTANCES` (default 3) servers in cluster `default`, 2 replicas per shard, addressed
  as `/i/0`, `/i/1` and so on. The chmonitor web client also sends `database=i/N`, which works too. Each
  instance has its own hostname, shard and replica, uptime, version and fixtures. `system.clusters` lists them.
  `clusterAllReplicas`, `cluster` and `remote` fan out, and `hostName()` and `uptime()` answer per replica.
  `DOWN_INSTANCES=2` makes instance 2 refuse requests (502) and makes fan-out fail with error 279 unless
  `skip_unavailable_shards=1`.
- **Formats.** JSON, JSONCompact, JSONEachRow, JSONLines/NDJSON, JSONCompactEachRow(WithNames/AndTypes),
  JSONStrings, JSONCompactStrings, JSONStringsEachRow, JSONCompactStringsEachRow, JSONColumns,
  TabSeparated/TSV (Raw, WithNames, WithNamesAndTypes), CSV (WithNames, WithNamesAndTypes), Values, Vertical,
  Pretty, PrettyCompact, PrettyCompactMonoBlock, PrettySpace, PrettyNoEscapes, PrettyCompactNoEscapes, Markdown,
  XML and Null. Each one matches the real server byte for byte, per version (64-bit quoting, pretty JSON
  layout, Pretty row numbers and so on).

### Configuration (`wrangler.toml` vars)

| Var | Default | Meaning |
|---|---|---|
| `MOCK_CLICKHOUSE_VERSION` | `25.8` | One version, or one per instance: `25.8,25.8,24.8` |
| `INSTANCES` | `3` | Number of simulated servers |
| `DOWN_INSTANCES` | empty | Instance indexes that refuse requests, e.g. `2` |
| `MOCK_CH_KEY` (secret) | unset | When set, every request must send this password |

## Fidelity contract

The corpus (`corpus/queries.json`, from `bun scripts/extract-corpus.ts`) holds every SQL string chmonitor sends:
the query configs, chart SQL, agent tool SQL and client probes, with all of their per-version variants.

Each ClickHouse version has a recorded oracle in `corpus/oracle/<version>.json`, taken from the official
binary by `scripts/record-oracle.ts`. The oracle holds the schema, settings, functions, the result of every
corpus query, a typed sample in every format and 8 error probes. Each corpus query then gets one verdict:

- **equal**: same column names and types, and the same rows (deterministic queries only).
- **shape-only**: same column names and types (`meta`) and the same status. Row values come from fixtures.
- **gated**: the dashboard would not send this query to this version (its table or column does not exist there).
  Real ClickHouse and fakehouse agree on that.
- **known-gap**: a documented difference that cannot be emulated (none at the moment).
- **mismatch**: anything else. CI fails on it.

Current results (`bun scripts/diff-report.ts`):

| Version | equal | shape-only | gated | known-gap | mismatch | text formats | error probes |
|---|---|---|---|---|---|---|---|
| 23.3.22.3 | 2 | 342 | 50 | 0 | 0 | 68/68 | 8/8 |
| 24.8.14.39 | 0 | 365 | 29 | 0 | 0 | 68/68 | 8/8 |
| 25.8.33.6 | 0 | 374 | 20 | 0 | 0 | 68/68 | 8/8 |
| 26.10.2.103 | 0 | 383 | 11 | 0 | 0 | 68/68 | 8/8 |

"Text formats" counts 34 formats, each with a typed row sample and an empty result. "Error probes" are
unknown table, database, identifier, function and setting, a syntax error, an unknown format and a missing
parameter. Each is compared on HTTP status, headers, code and message.

### Known gaps

- **Row values are fixtures.** The contract covers shape, formats and errors, not data. Almost every query is
  shape-only.
- **Binary formats** (RowBinary*, Native, Parquet, Arrow and so on) return error 1 "fakehouse does not implement
  the binary format".
- **Syntax errors** end after the failing token. The "Expected one of: …" list and 26.x's "Maybe you meant" hint
  are not reproduced.
- **A down instance** answers 502 with a text body. A real stopped server would refuse the TCP connection,
  which a Worker cannot do.
- **Union-level ORDER BY and LIMIT** (`(SELECT …) UNION ALL (SELECT …) ORDER BY x`) are not applied. The
  corpus does not use them.
- **Cold start.** The first request for a large system table in a fresh isolate builds its fixtures, which
  takes tens of milliseconds of CPU. Later requests hit a per-minute cache.

## Development

```sh
pnpm install
pnpm test                                  # unit tests: corpus, formats, errors, HTTP, cluster
pnpm typecheck && pnpm lint
bun scripts/diff-report.ts                 # differential report against the recorded oracles
pnpm dev                                   # wrangler dev on http://localhost:8787
bun scripts/q.ts 24.8 "SELECT * FROM system.clusters"   # run SQL on the engine
bun scripts/run-one.ts 25.8 chart:cpu-usage             # one corpus query vs its oracle
```

### Differential tests against a real server

```sh
# A throwaway server from the official binary (seeded with a little activity), as CI does:
bun scripts/differential.ts "$(scripts/fetch-clickhouse.sh v25.8.33.6-lts)"

# A server you already run. Read-only; its system log tables should have some activity:
CLICKHOUSE_HOST=http://localhost:8123 CLICKHOUSE_USER=default bun test test/differential --isolate
```

Without `CLICKHOUSE_HOST` the differential suite is skipped ("differential: pending server").

### Re-recording oracles

```sh
bun scripts/record-oracle.ts --bin "$(scripts/fetch-clickhouse.sh v26.10.2.103-stable)"
bun scripts/build-schemas.ts               # regenerate src/data/schemas from the oracles
```

Oracles are scrubbed of the recording machine's hostname and paths (`scripts/lib/scrub.ts`).

## Deployment

On every push to `main`, CI runs typecheck, lint, the unit tests and the differential matrix (one official
binary per version). If all pass, it deploys with `wrangler deploy` and smoke-tests the live URL. CI needs
the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

To deploy by hand, copy `.env.example` to `.env.local` (gitignored), fill it in, then run:

```sh
set -a && . ./.env.local && set +a && pnpm deploy
```

## Differences from plan 204

- Differential CI runs the official static binaries (`scripts/fetch-clickhouse.sh`, sha512-checked) instead of
  Docker service containers. That is the same server and starts faster.
- The project is named **fakehouse** everywhere.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
