# AGENTS.md

Guidance for coding agents working on fakehouse. Read [README.md](README.md) first for what the project is.

## What fakehouse is

A Cloudflare Worker that pretends to be a ClickHouse server over HTTP. It exists to serve demos of
[chmonitor](https://github.com/chmonitor/chmonitor), most visibly the public dashboard at dash.chmonitor.dev.
Fidelity means **shape, formats and errors** match real ClickHouse per version. Row values are generated.

## Commands

```sh
pnpm install
pnpm test            # unit tests (bun test test/unit --isolate). Must pass.
pnpm typecheck       # tsc --noEmit. Must pass.
pnpm lint            # biome check. Must pass; `pnpm exec biome check --write .` fixes formatting.
pnpm diff:report     # verdicts against corpus/oracle/*.json. Must show 0 mismatches.
pnpm bench           # CPU per corpus query. Check it after touching the engine, fixtures or formats.
bun scripts/q.ts 25.8 "SELECT ..."            # run SQL on the engine
bun scripts/run-one.ts 25.8 chart:cpu-usage   # one corpus query against its oracle
pnpm test:e2e        # real JS/Python/Go clients against wrangler dev, or FAKEHOUSE_URL=... for a deployed one
```

The e2e suites in `test/e2e/` are read-only and CI runs them against `wrangler dev` and after each deploy.
If a client fails because of a fakehouse difference, fix `src/`; do not loosen the test.

Run `pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm diff:report` before calling a change done.

## Hard rules

1. **No outbound network calls from the Worker, and no stored credentials.** fakehouse is demo-only.
2. **Never use the developer's ClickHouse.** A developer shell may export `CLICKHOUSE_HOST`,
   `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` pointing at a real server. Unit tests must not read them.
   When you run tests or scripts, clear them: `CLICKHOUSE_HOST= CLICKHOUSE_PASSWORD= pnpm test`. The
   differential runner only writes (seeds activity) to servers it started itself, or when `FAKEHOUSE_SEED=1`.
3. **0 mismatches on every version.** Never delete or skip a corpus query to make CI green. If a
   difference truly cannot be emulated, add it to `KNOWN_GAPS` in `scripts/lib/compare.ts` with the reason
   and list it under "Known gaps" in the README.
4. **No private data in the repo.** Oracles are scrubbed of the recording machine's hostname and paths
   (`scripts/lib/scrub.ts`). No real hostnames, IPs or personal details in fixtures, docs or commits.
   `.env`, `.env.local` and every `.env.*` except `.env.example` are gitignored. Keep it that way.
5. **Stay within the free plan's CPU budget** (10 ms per request on Cloudflare). Fixture work must stay
   proportional to what a query reads; see "Performance" below.
6. **Deploys go through CI.** A push to `main` deploys after unit and differential jobs pass. Do not run
   `wrangler deploy` by hand unless the user asks.

## Where things live

| Path | What |
|---|---|
| `src/index.ts` | Worker entry: HTTP parsing, auth, settings validation, format choice, response headers |
| `src/cluster.ts` | Simulated instances and how a request addresses one (`/i/N`, `database=i/N`, header) |
| `src/errors.ts` | `CHError`, HTTP status per error code, per-version error bodies |
| `src/sql/` | Lexer, parser and AST (`ast.ts`) for the SELECT dialect |
| `src/engine/run.ts` | `runSql`: parse, build the session, run, fan out across instances; `columnDemand` |
| `src/engine/executor.ts` | FROM/JOIN/WHERE/GROUP BY/window/ORDER BY/LIMIT execution |
| `src/engine/compile.ts` | Expression compiler, type inference, per-instance functions (`ROW_ENV`) |
| `src/engine/functions.ts`, `aggregates.ts` | Scalar and aggregate functions |
| `src/engine/messages.ts` | Version-specific error message text |
| `src/formats/` | Output formats (`index.ts`), value serialisation (`values.ts`), per-version profile |
| `src/data/fixtures.ts` | System and user table rows: generators, `generic()` fallback, the lazy column cache |
| `src/data/schemas/` | Generated from the oracles by `scripts/build-schemas.ts`. Do not edit by hand |
| `corpus/queries.json` | Every SQL string chmonitor sends (from `scripts/extract-corpus.ts`) |
| `corpus/oracle/<version>.json` | What the real server answered, per version |
| `scripts/lib/compare.ts` | Verdict rules (equal, shape-only, gated, known-gap, mismatch) and `KNOWN_GAPS` |
| `test/unit/` | Unit tests; `test/differential/` runs only against a live server |

## How to make common changes

- **A query in the corpus mismatches.** Run `bun scripts/run-one.ts <version> <id>` to see the diff. Fix the
  engine or fixtures, not the oracle. Re-run `pnpm diff:report` for all versions.
- **Add a function.** Add it to `src/engine/functions.ts` (or `aggregates.ts`) with its return type rule.
  Check that it exists in each version it should, and compare its result type with a real server when one is
  available.
- **Add or change system table data.** Add a generator in `GENERATORS` in `src/data/fixtures.ts`. Columns a
  generator does not set fall back to `generic()`. Columns come from the version schema, so never hardcode a
  column list.
- **Add a format.** Add it to `FORMATS` in `src/formats/index.ts`. The oracle has a typed sample and an
  empty result per format; `test/unit/formats.test.ts` compares both byte for byte.
- **chmonitor changed its queries.** Re-extract the corpus from a chmonitor checkout, re-record the oracles
  with the official binaries and regenerate schemas (README, "Re-recording oracles"). Commit corpus, oracles
  and schemas together.

## Performance

System tables are built lazily: `systemTable(name, ctx, demand)` builds only the columns in `demand`, the
lowercased identifiers of the statement (`columnDemand` in `src/engine/run.ts`). A `*` or `COLUMNS()`
anywhere means every column. Built columns are cached per table, instance, version and minute.

Rules that keep this correct and fast:

- Generic values are seeded per column, so a column's values never depend on which other columns a query
  reads. `test/unit/fixtures.test.ts` checks this.
- If a query reads a column the demand missed, it fails loudly (unknown identifier). Fix `columnDemand`; do
  not work around it by building every column.
- Do per-column work (type dispatch, regexes, name escaping) once per column, not once per row.

## Conventions

- TypeScript, ES modules, Bun for tests and scripts, biome for lint and format (single quotes, no
  semicolons, 160 columns).
- Comments explain why, not what. Keep them short.
- Conventional commits in plain English: `feat:`, `fix:`, `perf:`, `test:`, `docs:`, `ci:`, `chore:`.
- Tests should fail when the behaviour they protect breaks. Assert the reason the behaviour matters, not
  only its current output.
