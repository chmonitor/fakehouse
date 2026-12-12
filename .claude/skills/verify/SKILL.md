---
name: verify
description: Verify a change to fakehouse - run the checks that must pass, in the right order, with the developer's ClickHouse credentials cleared. Use before calling any change done, when asked to verify, or when a report shows mismatches or regressions.
---

# Verifying a change in fakehouse

Run from the repo root. Always clear the developer's ClickHouse credentials first:
they may point at a real server and the suite must never read them.

```sh
export CLICKHOUSE_HOST= CLICKHOUSE_USER= CLICKHOUSE_PASSWORD=
```

## The gate (all must pass)

```sh
pnpm test          # unit tests
pnpm typecheck     # tsc --noEmit
pnpm lint          # biome check; `pnpm exec biome check --write .` fixes formatting
pnpm diff:report   # corpus verdicts - must show 0 mismatch on every version
```

`pnpm diff:report` compares fakehouse with recorded real-server answers. Fix the
engine or fixtures, never the oracle. A difference that truly cannot be emulated
goes in `KNOWN_GAPS` in `scripts/lib/compare.ts` with a reason, and is listed in
the README "Known gaps".

## When the SQL suite is involved

`pnpm sql:report` prints the pass rate per version and the largest failure
groups. The baseline is the set of cases that pass; a case in it must never stop
passing.

```sh
pnpm sql:report                      # full score per version
pnpm sql:report --version 23.3        # one version
pnpm sql:report --only '^fn:hex#'     # one group, verbose
pnpm test:sql                        # baseline regression check (CI)
pnpm sql:baseline                    # record newly passing cases (only after 0 regressions)
```

Order matters: fix, re-run the full report, confirm `regressions 0`, then write
the baseline, then `pnpm test:sql`.

## Before a deploy-sized change

```sh
pnpm test:e2e   # real JS/Python/Go clients; or FAKEHOUSE_URL=... for a deployed server
pnpm size       # Worker gzip and src budgets
pnpm bench      # CPU per corpus query after engine, fixture or format changes
```

## Judging a failure

- `bun scripts/q.ts <version> "SELECT ..."` runs one query on the engine.
- `bun scripts/run-one.ts <version> <id>` shows one corpus query against its oracle.
- Compare the meta (column names and types) before the data: most mismatches are
  naming or type rules, not values.
- Never delete or skip a corpus query or a baseline case to make a check green.
