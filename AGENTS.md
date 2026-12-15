# AGENTS.md

Guidance for coding agents working on fakehouse. [README.md](README.md) explains what the project is.

## Verify

CI runs typecheck, lint, unit tests, size budgets, `diff:report`, the SQL baseline and e2e. Before calling a
change done, run the gate in `.claude/skills/verify/SKILL.md` (`/verify`).

## Hard rules

1. **No outbound network calls from the Worker, and no stored credentials.** fakehouse is demo-only.
   `test/unit/no-outbound.test.ts` checks the calls.
2. **Never use the developer's ClickHouse.** A shell may export `CLICKHOUSE_HOST`, `CLICKHOUSE_USER` and
   `CLICKHOUSE_PASSWORD` pointing at a real server. Clear them when running tests or scripts:
   `CLICKHOUSE_HOST= CLICKHOUSE_PASSWORD= pnpm test`. The differential runner only writes (seeds activity)
   to servers it started itself, or when `FAKEHOUSE_SEED=1`.
3. **0 mismatches on every version.** Never delete or skip a corpus query to make CI green. If a difference
   truly cannot be emulated, add it to `KNOWN_GAPS` in `scripts/lib/compare.ts` with the reason and list it
   under "Known gaps" in the README.
4. **No private data in the repo.** No real hostnames, IPs or personal details in fixtures, docs or commits.
   `.env`, `.env.local` and every `.env.*` except `.env.example` are gitignored; keep it that way.
5. **Stay within the free plan's CPU budget** (10 ms per request on Cloudflare). See the invariants below.
6. **Deploys go through CI.** A push to `main` deploys after every CI job passes. Do not run
   `wrangler deploy` by hand unless the user asks.

## Performance invariants

System tables are built lazily from `columnDemand` (`src/engine/run.ts`), cached per table, instance, version
and minute:

- A column's values never depend on which other columns a query reads (`test/unit/fixtures.test.ts`).
- A query that reads a column the demand missed must fail loudly. Fix `columnDemand`; never work around it
  by building every column.
- Do per-column work (type dispatch, regexes, name escaping) once per column, not once per row.

## Conventions

- Comments explain why, not what. Keep them short.
- Conventional commits in plain English: `feat:`, `fix:`, `perf:`, `test:`, `docs:`, `ci:`, `chore:`.
- A test must fail when the behaviour it protects breaks: assert why it matters, not only the current output.
- Schema JSON under `src/data/schemas/` is generated (`scripts/build-schemas.ts`); never edit it by hand.
  Corpus refresh and oracle re-recording steps are in the README.
