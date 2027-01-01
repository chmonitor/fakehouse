<p align="center"><img src="assets/logo.svg" width="112" alt="fakehouse logo: a dashed-outline house holding a bar chart"></p>

# fakehouse

[![CI](https://github.com/chmonitor/fakehouse/actions/workflows/ci.yml/badge.svg)](https://github.com/chmonitor/fakehouse/actions/workflows/ci.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)

**A fake ClickHouse server for demos, running on Cloudflare Workers.**

fakehouse answers ClickHouse's HTTP interface with generated data. It has a real SQL parser and executor,
every `system.*` table, 34 output formats, a simulated cluster (3 shards × 2 replicas and a 3-node Keeper quorum) and four ClickHouse versions. Column
names and types, formats and error responses match real ClickHouse 23.3, 24.8, 25.8 and 26.10, and CI
checks this against the official binaries on every push.

It powers the demo of [chmonitor](https://github.com/chmonitor/chmonitor) at
[dash.chmonitor.dev](https://dash.chmonitor.dev).

> [!WARNING]
> **Demo only.** fakehouse has no storage. It accepts and discards INSERTs, refuses DDL, makes no outbound
> calls and stores no credentials. Never point a real operator or real data at it.

- [Try it](#try-it)
- [Use it from code](#use-it-from-code)
- [The simulated cluster](#the-simulated-cluster)
- [What is supported](#what-is-supported)
- [Configuration](#configuration)
- [Deploy your own](#deploy-your-own)
- [Fidelity contract](#fidelity-contract)
- [Performance](#performance)
- [Known gaps](#known-gaps)
- [Development](#development)
- [Project layout](#project-layout)

## Try it

The public instance is `https://fakehouse.chmonitor.dev`. No password is needed.

```sh
B=https://fakehouse.chmonitor.dev

curl "$B/?query=SELECT%20version()"
# 26.10.2.103

curl "$B/" --data-binary "
  SELECT hostName() AS host, count() AS parts
  FROM clusterAllReplicas('default', system.parts)
  GROUP BY host ORDER BY host
  FORMAT PrettyCompact"
#    ┌─host─────┬─parts─┐
# 1. │ ch-s1-r1 │   126 │
# 2. │ ch-s1-r2 │   137 │
# 3. │ ch-s2-r1 │   149 │
#    …           (six hosts)

# Query parameters, as with a real server
curl "$B/?param_db=analytics" --data-binary \
  "SELECT name, engine FROM system.tables WHERE database = {db:String} FORMAT JSONEachRow"
# {"name":"events","engine":"ReplicatedMergeTree"}
# ...

# Another ClickHouse version, per request
curl -H 'X-ClickHouse-Version: 23.3' "$B/?query=SELECT%20version()"
# 23.3.22.3

# Errors look like the real thing (status 404, code 60)
curl "$B/" --data-binary "SELECT * FROM nope"
# Code: 60. DB::Exception: Unknown table expression identifier 'default.nope' in scope SELECT * FROM nope. (UNKNOWN_TABLE) (version 25.8.33.6 (official build))
```

## Use it from code

### JavaScript / TypeScript ([`@clickhouse/client`](https://github.com/ClickHouse/clickhouse-js))

```ts
import { createClient } from '@clickhouse/client' // or '@clickhouse/client-web'

const client = createClient({ url: 'https://fakehouse.chmonitor.dev' })

const rs = await client.query({
  query: 'SELECT event_time, query_duration_ms, query FROM system.query_log WHERE type = {type:String} ORDER BY event_time DESC LIMIT 3',
  query_params: { type: 'QueryFinish' },
  format: 'JSONEachRow',
})
console.log(await rs.json())

// Pick an instance of the simulated cluster and a ClickHouse version.
const replica = createClient({
  url: 'https://fakehouse.chmonitor.dev/i/1',
  http_headers: { 'X-ClickHouse-Version': '24.8' },
})
```

### Python (standard library)

```python
import json, urllib.parse, urllib.request

BASE = "https://fakehouse.chmonitor.dev"

def query(sql, instance=0, **params):
    qs = urllib.parse.urlencode({f"param_{k}": v for k, v in params.items()})
    req = urllib.request.Request(
        f"{BASE}/i/{instance}?{qs}",
        data=sql.encode(),
        # Cloudflare rejects urllib's default User-Agent.
        headers={"User-Agent": "fakehouse-example"},
    )
    with urllib.request.urlopen(req) as r:
        return [json.loads(line) for line in r.read().decode().splitlines()]

print(query("SELECT metric, value FROM system.metrics WHERE metric = {m:String} FORMAT JSONEachRow", m="Query"))
print(query("SELECT hostName() AS host, uptime() AS up FORMAT JSONEachRow", instance=2))
```

Binary formats (Native, RowBinary, RowBinaryWithNames, RowBinaryWithNamesAndTypes) are byte-exact, so drivers
such as Python's `clickhouse-connect` work. With `enable_http_compression=1` the Worker answers in gzip or
deflate; if the client offers neither (zstd, lz4, br only) the response stays uncompressed. `compress=1`
(what clickhouse-go sends for LZ4 and ZSTD) frames the body as ClickHouse blocks. The method byte is NONE:
the client accepts it, and the checksum is ClickHouse's CityHash128.

### chmonitor

Point chmonitor at fakehouse like any ClickHouse server. One host per simulated instance:

```sh
CLICKHOUSE_HOST=https://fakehouse.chmonitor.dev/i/0,https://fakehouse.chmonitor.dev/i/1,https://fakehouse.chmonitor.dev/i/2
CLICKHOUSE_NAME=node-0,node-1,node-2
CLICKHOUSE_USER=default
CLICKHOUSE_PASSWORD=
```

## The simulated cluster

fakehouse runs `INSTANCES` servers in a cluster named `default`, with 2 replicas per shard. The demo runs 6:
`ch-s1-r1` … `ch-s3-r2`, three shards of two replicas. Each instance has its own hostname, shard and replica
numbers, uptime, version and data. `system.clusters` lists them in `default` and in the two logical clusters a
Kubernetes operator adds: `all-replicated` (one shard, every replica) and `all-sharded` (one shard per
instance). All three work with `clusterAllReplicas`.

A three-node ClickHouse Keeper quorum coordinates the cluster; `keeper-1` leads:

| Table | What it shows |
|---|---|
| `system.zookeeper_info` (26.1+) | Each Keeper's role, latency, znode and watch counts, Raft log and commit indexes |
| `system.keeper_cluster` | The Raft configuration |
| `system.zookeeper_connection` | The instance's one session; instances spread over the three Keepers |
| `system.zookeeper` | The znode tree: `/clickhouse/tables/<shard>/<db>/<table>/replicas/<host>` for every replicated table, and the DDL queue |

Keeper data is deterministic: the same minute gives the same values, and Raft indexes grow with time. Keeper
roles exist only from 26.1, as on a real server, which is why the demo runs 26.10.

Address an instance in any of these ways (instance 0 when none is given):

| How | Example |
|---|---|
| URL path | `https://fakehouse.chmonitor.dev/i/2` |
| `database` parameter (what `@clickhouse/client` sends for a URL path) | `?database=i/2` |
| Request header | `X-Fakehouse-Instance: 2` |

`clusterAllReplicas`, `cluster` and `remote` fan out across instances, and `hostName()`, `uptime()` and
`version()` answer per replica. Set `DOWN_INSTANCES=2` to make instance 2 fail: requests to it get a 502,
and fan-out fails with error 279 unless the query sets `skip_unavailable_shards=1`.

## What is supported

- **HTTP interface.** GET and POST, the query in `?query=`, the body or both, `/ping`, `/replicas_status`,
  `default_format`, the `FORMAT` clause, the `X-ClickHouse-Format` header, `database`, `param_*` query
  parameters (a missing one is error 456), settings checked against the version's settings list (an unknown
  one is error 115), CORS, gzip/deflate (`enable_http_compression=1`), ClickHouse block framing
  (`compress=1`, method NONE), and the `X-ClickHouse-*` response headers (format, timezone, display name,
  query id, summary, exception code). Error bodies and HTTP statuses follow each version.
- **SQL engine.** A real parser and executor, not canned answers: joins, subqueries, CTEs, UNION, GROUP BY,
  window functions, ARRAY JOIN, WITH FILL, LIMIT BY, about 400 functions, and the analyzer's type rules
  (LowCardinality, Nullable, exact 64-bit integers).
- **System tables.** Every `system.*` table of the emulated version, with that version's columns. Rows are
  generated relative to the current time, so charts always show recent activity.
- **Versions.** 23.3, 24.8, 25.8 and 26.10, chosen by `MOCK_CLICKHOUSE_VERSION` or the `X-ClickHouse-Version`
  request header. Any other version uses the nearest recorded one at or below it.
- **Formats.** JSON, JSONCompact, JSONEachRow, JSONLines/NDJSON, JSONCompactEachRow (WithNames, WithNamesAndTypes),
  JSONStrings, JSONCompactStrings, JSONStringsEachRow, JSONCompactStringsEachRow, JSONColumns, TabSeparated/TSV
  (Raw, WithNames, WithNamesAndTypes), CSV (WithNames, WithNamesAndTypes), Values, Vertical, Pretty,
  PrettyCompact, PrettyCompactMonoBlock, PrettySpace, PrettyNoEscapes, PrettyCompactNoEscapes, Markdown, XML and
  Null. Each one matches the real server byte for byte, per version.
- **Writes.** `INSERT` returns 200 and discards the data. DDL and other writes return error 164 (READONLY).

## Configuration

Set these in `wrangler.toml` under `[vars]`:

| Var | Default | Meaning |
|---|---|---|
| `MOCK_CLICKHOUSE_VERSION` | `26.10` | One version for every instance, or one per instance: `25.8,25.8,24.8` |
| `INSTANCES` | `6` | Number of simulated servers (1 to 16), two replicas per shard |
| `DOWN_INSTANCES` | empty | Comma-separated instance indexes that fail, e.g. `2` |

To require a password, set the secret `MOCK_CH_KEY`. Every request must then send it, as Basic auth, the
`X-ClickHouse-Key` header or the `password` parameter, or it gets error 516:

```sh
pnpm exec wrangler secret put MOCK_CH_KEY
```

## Deploy your own

fakehouse is a single Worker with no bindings, so it deploys to any Cloudflare account, including the free
plan (see [Performance](#performance)).

1. Clone and install. You need Node 22.19 or newer, [pnpm](https://pnpm.io) and [Bun](https://bun.sh).

   ```sh
   git clone https://github.com/chmonitor/fakehouse && cd fakehouse
   pnpm install
   ```

2. Edit `wrangler.toml`. Replace the `[[routes]]` block with a hostname on a zone in your account, or delete
   it to use only `https://fakehouse.<your-subdomain>.workers.dev`. Adjust `[vars]` if you like.

3. Log in and deploy:

   ```sh
   pnpm exec wrangler login
   pnpm run deploy
   ```

   To use an API token instead of `wrangler login`, copy `.env.example` to `.env.local` (gitignored), fill
   in `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit, plus Workers Routes: Edit
   for a custom domain), then run:

   ```sh
   set -a && . ./.env.local && set +a && pnpm run deploy
   ```

4. Check it:

   ```sh
   curl "https://<your-host>/?query=SELECT%20version()"
   ```

### Deploying from CI

`.github/workflows/ci.yml` runs on every push to `main` and on every pull request:

1. **unit**: typecheck, lint, unit tests, and the oracle diff report in the job summary.
2. **differential**: one job per ClickHouse version. Each starts the official binary
   (`scripts/fetch-clickhouse.sh`, sha512-checked), runs the dashboard corpus against it and fails on any
   mismatch.
3. **deploy**: on pushes to `main` only, after both pass. Runs `wrangler deploy`, then smoke-tests the live URL.

In a fork, add the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and change the
smoke-test URL and `environment.url` in the deploy job to your hostname.

## Fidelity contract

The corpus (`corpus/queries.json`, from `bun scripts/extract-corpus.ts`) holds every SQL string chmonitor sends:
query configs, chart SQL, agent tool SQL and client probes, with all of their per-version variants.

Each ClickHouse version has a recorded oracle in `corpus/oracle/<version>.json`, taken from the official
binary by `scripts/record-oracle.ts`. It holds the schema, settings, functions, the result of every corpus
query, a typed sample in every format and 8 error probes. Each corpus query then gets one verdict:

- **equal**: same column names and types, and the same rows (deterministic queries only).
- **shape-only**: same column names and types and the same status. Row values come from fixtures.
- **gated**: the dashboard would not send this query to this version (its table or column does not exist
  there). Real ClickHouse and fakehouse agree on that.
- **known-gap**: a documented difference that cannot be emulated (none at the moment).
- **mismatch**: anything else. CI fails on it.

Current results (`pnpm diff:report`):

| Version | equal | shape-only | gated | known-gap | mismatch | text formats | error probes |
|---|---|---|---|---|---|---|---|
| 23.3.22.3 | 2 | 342 | 50 | 0 | 0 | 68/68 | 8/8 |
| 24.8.14.39 | 0 | 365 | 29 | 0 | 0 | 68/68 | 8/8 |
| 25.8.33.6 | 0 | 374 | 20 | 0 | 0 | 68/68 | 8/8 |
| 26.10.2.103 | 0 | 383 | 11 | 0 | 0 | 68/68 | 8/8 |

"Text formats" counts 34 formats, each with a typed row sample and an empty result. "Error probes" are an
unknown table, database, identifier, function and setting, a syntax error, an unknown format and a missing
parameter. Each is compared on HTTP status, headers, code and message.

## Performance

Cloudflare's free plan allows 10 ms of CPU per request. fakehouse stays within it by doing as little as
possible per request:

- System tables are generated once per minute per instance and cached in the isolate.
- Only the columns a query mentions are built. A chart that reads 3 of `system.metric_log`'s 1,435 columns
  builds 3.
- JSON writers, LIKE patterns and window aggregates are resolved once per query, not once per row.

`pnpm bench` runs the whole corpus through the Worker's handler and prints CPU time per query, both for a new
minute (tables rebuilt) and for a repeat:

```text
394 queries, ClickHouse 25.8
fresh   p50 2.1 ms  p90 7.4 ms  p99 17.5 ms
cached  p50 1.2 ms  p90 4.6 ms  p99 12.3 ms
```

Measured on Cloudflare (Workers Logs `cpuTimeMs`) while replaying the corpus against the live Worker, 788
requests:

| | p50 | p90 | p99 | max |
|---|---|---|---|---|
| Before lazy columns | 4.8 ms | 35 ms | 269 ms | 461 ms |
| Now | 2 ms | 9 ms | 29 ms | 63 ms |

Most requests fit in 10 ms. The ones that go over are the first queries a fresh isolate runs, before the JIT
has warmed up. Cloudflare allows a Worker to go over the limit occasionally, and every request in the replay
finished `ok`.

## Known gaps

- **Row values are fixtures.** The contract covers shape, formats and errors, not data. Almost every query is
  shape-only.
- **Other binary formats** (Parquet, Arrow, ORC, Avro and so on) return error 1 "fakehouse does not implement
  the binary format".
- **LZ4 and ZSTD codecs.** `compress=1` is framed, but every block is method NONE (the payload is not
  compressed). clickhouse-go accepts that. A client that rejects NONE, or that sends `decompress=1` on the
  request body, is not served.
- **Syntax errors** end after the failing token. The "Expected one of: …" list and 26.x's "Maybe you meant" hint
  are not reproduced.
- **A down instance** answers 502 with a text body. A real stopped server refuses the TCP connection, which a
  Worker cannot do.
- **No union-level ORDER BY.** ClickHouse does not have one either. Without parentheses, `ORDER BY` binds
  to the last `SELECT` (and `LIMIT` does too). With parentheses, `(SELECT …) UNION ALL (SELECT …) ORDER BY x`
  is syntax error 62. `ORDER BY` on a query that reads a UNION subquery is applied.
- **SQL suite: about 98.5% to 99.0% passes** (21038/21348, 21659/21916, 22057/22298, 22566/22800). What is left cannot be matched from the
  available information:
  - Random functions (`arrayShuffle`, `rand`, `uuid_v7`) were recorded from a single run.
  - Some system log tables are absent in the SQL-suite oracle (recorded on a cold server) but required by
    the dashboard corpus (recorded on a warm one); the two recordings disagree.
  - A few values depend on allocator behaviour or C++ undefined behaviour, or on libm implementations
    that differ between the recording (glibc) and the runtime (V8), including H3 values that would need a
    different libm per ClickHouse version.
  - NaN payloads and a few Decimal128/256 digits beyond double precision cannot be held exactly by the
    value representation.
  - A handful of aggregate state layouts and hash-table orders are not derivable from the recorded answers.

## Development

```sh
pnpm install
pnpm test                       # unit tests: corpus, formats, errors, HTTP, cluster, fixtures
pnpm test:sql                   # SQL suite: no case in the baseline may regress (one file per version, 2 at a time)
pnpm size                       # size budgets: Worker script (gzip) and hand-written src/
pnpm sql:report                 # SQL suite pass rate per version and the largest failure groups
pnpm typecheck && pnpm lint
pnpm diff:report                # verdicts against the recorded oracles
pnpm bench                      # CPU time per corpus query
pnpm dev                        # wrangler dev on http://localhost:8787

bun scripts/q.ts 24.8 "SELECT * FROM system.clusters"   # run SQL on the engine
bun scripts/run-one.ts 25.8 chart:cpu-usage             # one corpus query against its oracle
```

### End-to-end tests

`pnpm test:e2e` starts `wrangler dev` on port 8787 and drives it with the real JS (`@clickhouse/client`),
Python (`clickhouse-connect`) and Go (`clickhouse-go`, HTTP) clients: ping, typed results, query
parameters, instance addressing, error code 60, cluster topology and gzip. The checks are read-only. Set
`FAKEHOUSE_URL` to test another server, such as the deployment. Suites whose toolchain is missing are skipped
locally (Python needs `pip install -r test/e2e/python/requirements.txt`).

### SQL suite

`corpus/sql/` holds about 23,000 standalone queries whose answers do not depend on table data, each
answered by real ClickHouse 23.3, 24.8, 25.8 and 26.10:

- `ch:*`: single SELECTs from ClickHouse's own `tests/queries/0_stateless` (Apache-2.0, © ClickHouse, Inc.)
- `fn:*`: every function over a pool of typed literals
- `agg:*`, `clause:*`: aggregates and clause combinations
- `schema:*`: `SELECT * FROM system.<table> LIMIT 0` for every system table

Only answers that were the same on two runs are kept. `corpus/sql/baseline/<version>.json` lists the cases
fakehouse already answers exactly like the server; `pnpm test:sql` fails if any of them regresses. After
fixing something, `pnpm sql:baseline` records the new passes. To rebuild the suite:

```sh
bun scripts/build-sql-suite.ts --ch-tests <ClickHouse checkout>/tests/queries/0_stateless --bin <clickhouse>
bun scripts/record-sql-oracle.ts --bin <clickhouse 23.3> --bin <24.8> --bin <25.8> --bin <26.10>
```

### Differential tests against a real server

```sh
# A throwaway server from the official binary, seeded with a little activity, as CI does:
bun scripts/differential.ts "$(scripts/fetch-clickhouse.sh v25.8.33.6-lts)"

# A server you already run. Read-only; its system log tables should have some activity:
CLICKHOUSE_HOST=http://localhost:8123 CLICKHOUSE_USER=default bun test test/differential --isolate
```

Without `CLICKHOUSE_HOST` the differential suite is skipped ("differential: pending server").

### Re-recording oracles

```sh
bun scripts/record-oracle.ts --bin "$(scripts/fetch-clickhouse.sh v26.10.2.103-stable)"
bun scripts/build-schemas.ts    # regenerate src/data/schemas/profiles.json from the oracles (checks the round trip)
```

Oracles are scrubbed of the recording machine's hostname and paths (`scripts/lib/scrub.ts`).

## Project layout

```text
src/
  index.ts           Worker entry: HTTP parsing, auth, settings, formats, response headers
  cluster.ts         instances, hostnames, shards and replicas, addressing (/i/N)
  errors.ts          ClickHouse error codes, HTTP statuses, per-version error bodies
  versions.ts        version parsing and per-version SQL selection
  sql/               lexer, parser and AST for the SELECT dialect
  engine/            executor, expression compiler, functions, aggregates, values, messages
  formats/           every output format and its per-version profile
  data/              fixtures (system and user tables), schema model, generated schemas
scripts/             corpus extraction, oracle recording, diff report, differential runner, bench
corpus/              queries.json and one recorded oracle per version
test/unit/           unit tests (run in CI and before every commit)
test/differential/   live comparison against a real server
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Coding agents should also read [AGENTS.md](AGENTS.md).

## License

GPL-3.0-only. See [LICENSE](LICENSE).
