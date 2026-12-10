# Contributing

1. `pnpm install`, then `pnpm test`, `pnpm typecheck` and `pnpm lint` must pass.
2. A change to the engine, fixtures or formats must keep `bun scripts/diff-report.ts` at 0 mismatches on every
   recorded version.
3. When chmonitor adds or changes queries, refresh the corpus (`bun scripts/extract-corpus.ts`, which reads a
   chmonitor checkout) and re-record the oracles (see README).
4. Never delete a failing corpus query to make CI green. If a difference really cannot be emulated, add it to
   `KNOWN_GAPS` in `scripts/lib/compare.ts` with the reason, and list it in the README.
5. No outbound network calls from the Worker, and no credentials or real hostnames in fixtures or oracles.
6. Use conventional commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`).
