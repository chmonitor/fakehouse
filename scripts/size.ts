#!/usr/bin/env bun
/**
 * Size budgets, so every feature pays for its bytes:
 * - the Worker script (gzip), which is what loads on every cold start;
 * - the hand-written source in src/ (generated schemas excluded).
 * Raise a budget on purpose, in its own commit, with the reason.
 *
 *   bun scripts/size.ts
 */

import { mkdtempSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Raised to 298 KiB with substringIndex/splitByRegexp validation, tuple intDiv/modulo, COLLATE sorting and UUIDv7,
// then to 299 KiB for the ArgMin/ArgMax combinators, nullable conversions and IN/range type validation,
// then to 301 KiB for the token-based normalizedQueryHash family, bech32, digits/kqlBin/gini,
// version-aware unhex and wide bitHammingDistance,
// then to 303 KiB for convertCharset, HTML entity decoding, UTF-8 char() and IPv6 canonicalization,
// then to 304 KiB for contingency statistics, MySQL INET helpers and the join/supertype/decimal fixes,
// then to 306 KiB for the SQL-suite fidelity fixes (week modes 8/9, constant strings in numeric
// comparisons and IN sets, FixedString-preserving functions, CAST/Enum/window naming),
// then to 308 KiB for the histogram aggregate, Nullable date conversions, compact best-effort parsing,
// morton range masks and the color-conversion constants,
// then to 311 KiB for SQL-suite fidelity: version-aware locate/least-greatest/dateDiff and DateTime64
// subtraction, deltaSumTimestamp, serialization-stream names, IPv4-to-number conversions, mortonDecode,
// jaro/damerau/base32, natural sort keys and WITH TOTALS parsing,
// then to 312 KiB for SQL-suite fidelity: intExp saturation, exact dateDiff ticks, wrapping integer avg,
// byte-wise string functions, binary literals, UUID variants, indexOfAssumeSorted/getSizeOfEnumType
// and the IPv4/ASOF/table-function argument rules,
// then to 318 KiB for the SQL lexer as data (tokenizeQuery/highlightQuery), WKT LineString/Ring types,
// per-version contingency and t-test statistics, and Nothing-argument validation.
// Raised to 319 KiB for greatCircleAngle's lookup-table algorithm, exact intDiv, Enum member text
// and the one-pass analysisOfVariance.
// Raised to 321 KiB for SQL-suite fidelity: arrayReduceInRanges, intervalLengthSum and the
// sumMapFiltered/sumMapWithOverflow variants, the MySQL/SQL-standard aliases (power, char_length,
// to_base64, isnull, instr, mod), tuple nesting in the parser, aggregate parameter types for zero
// max_elements, and RE2 escape / LIKE UTF-8 validation.
// Raised to 324 KiB for SQL-suite fidelity: GROUPING SETS, APPLY and REGEXP parsing, MySQL @@ variables,
// untuple, map helpers, array arithmetic and the transform/bar/intDiv/least-greatest argument rules.
// Raised to 325 KiB for post-aggregation arrayJoin, byte-exact string codecs, UUID/IP conversions,
// Nullable CASTs, version-aware aggregate argument checks and tuple-element slices.
// Raised to 326 KiB for hilbertDecode, kostikConsistentHash, simpleJSONHas and generateSerialID,
// the 25.8 arrayAUC scale argument, Enum sums, Unicode minus and overlay position/length edges.
// Raised to 327 KiB for SQL-suite fidelity: arrayJoin in lambdas, interval value aliases, LIMIT WITH TIES,
// legacy hex escapes, 23.x transform/case semantics, tuple text CASTs and DateTime64 time zone propagation.
// Raised to 328 KiB for SQL-suite fidelity: analyzer-order subquery numbering, NOT precedence,
// 64-bit-wrapping integer sums, exact wide CASTs of large literals and binary-literal cast errors.
// Raised to 329 KiB for old-planner naming rewrites (MySQL aliases, distributive aggregates over
// arithmetic), FixedString comparison padding and array-literal IN semantics,
// then to 330 KiB for byte-exact aggregate state serialization and state-byte validation,
// then to 331 KiB for getMostSubtype (arrayIntersect element types), constant-column tracking
// through subquery columns, and the per-version if()/toRelativeWeekNum/toUnixTimestamp rules,
// then to 336 KiB for the uniqHLL12 and uniqCombined cardinality sketches,
// then to 337 KiB for the sparseGrams/sparseGramsHashes winnowing over suffix hashes,
// then to 338 KiB for exact DateTime64 ticks (sub-second parsing, arithmetic and formatting),
// then to 340 KiB for exact Decimal values (scaled-bigint arithmetic, casts, formatting and aggregates),
// then to 344 KiB for the S2 geometry functions (cell ids, caps and lat/lng rectangles),
// then to 350 KiB for the polygon geometry functions (Boost-compatible overlay, area,
// convex hull and predicates over rings),
// then to 352 KiB for the JSON path and type functions (JSONExtract fidelity, Variant, JSONMergePatch,
// SQL/JSON, exact 64-bit numbers and JSON type output),
// then to 353 KiB for Dynamic type semantics (runtime-typed values, per-version CAST rules and
// Dynamic comparisons),
// then to 385 KiB for obfuscateQuery/obfuscateQueryWithSeed (the server's noun dictionary and the
// seeded SipHash rewrite stream),
// then to 390 KiB for the bit-exact math functions (FastOps exp/log/sigmoid/tanh, preciseExp10,
// glibc cbrt/erf/erfc/tgamma and musl lgamma),
// then to 396 KiB for LLVM libc's tan in 26.10,
// then to 404 KiB for the ZSTD block compressor (match finder, FSE and Huffman sizes),
// then to 409 KiB for the statistics aggregates (Kolmogorov-Smirnov, Mann-Whitney, stochastic
// regression and the long-double-accurate one-sample t-test),
// then to 414 KiB for the bitmap functions (roaring containers and their portable serialization).
// Raised to 418 KiB for the AES family: the block cipher (128/192/256), the ECB/CBC/CFB/OFB/CTR/GCM
// modes with their padding and tag, and the MySQL key folding.
// Raised to 421 KiB for compress=1: ClickHouse's CityHash128 and the NONE block frame.
const SCRIPT_GZIP_KIB = 421
// Raised from 360 and then 420 KiB (owner, 2026-12-11) to work toward the whole SQL suite.
// Raised to 715 KiB for the surrogateescape strings, alias-aware CAST parsing, window state and tuple functions.
// Raised to 794 KiB for H3, Bool/DateTime64 rules and the special-function argument grammars.
// Raised to 796 KiB for version-aware aggregate parameters and the modulo result type,
// then to 798 KiB for the uniqCombined sketch,
// then to 806 KiB for the ClickHouse-faithful HTML text tokenizer and polygon/multipolygon handling,
// then to 810 KiB for time zone arguments, calendar toStartOfInterval grids, NaN/NULL min/max and Map ordering,
// then to 814 KiB for wide-integer bitCount/array functions and exact toDecimalString formatting,
// then to 825 KiB for precision-aware rounding, ASOF joins, LIMIT validation and the general supertype fixes,
// then to 836 KiB for the ngram/wordShingle MinHash and SimHash family,
// then to 841 KiB for ngramDistance/ngramSearch,
// then to 852 KiB for partitionId's SipHash and field hashing and the Time/Time64 type with toTime and kqlToTimespan,
// then to 864 KiB for interval comparisons, day-anchored hour rounding, timeSeriesRange/FromGrid, string plus interval and Nested values,
// then to 872 KiB for SQL-suite arity and type validation (zero-argument calls, transform, UUID functions, aggregate parameters),
// then to 875 KiB for exact binary strings in hashes and bit operations, IN tuple rows and IPv6 byte paths,
// then to 910 KiB for the SQL-suite function families (iceberg partitions, maps, snowflake ids, punycode/IDNA,
// tumbling/hop windows), the any/all subquery operators and version-aware CAST/aggregate result types,
// then to 928 KiB for the collation-aware ORDER BY, date_bin/time_bucket, greatCircleDistance, UUIDv7,
// flatten, literal-container integer narrowing and the remaining text/date validation rules,
// then to 936 KiB for the ArgMin/ArgMax combinators, nullable conversions, IPv4/IPv6 comparison
// and the IN/range/bit-index/CAST type validation,
// then to 950 KiB for the token-based normalizedQueryHash family, bech32, digits/kqlBin/gini,
// version-aware unhex, wide bitHammingDistance and multi-join column naming,
// then to 957 KiB for convertCharset, HTML entity decoding, UTF-8 char() and IPv6 canonicalization,
// then to 967 KiB for contingency statistics, MySQL INET helpers and the join/supertype/decimal fixes,
// then to 977 KiB for the SQL-suite fidelity fixes (week modes 8/9, constant strings in numeric
// comparisons and IN sets, FixedString-preserving functions, CAST/Enum/window naming),
// then to 992 KiB for the histogram aggregate, Nullable date conversions, compact best-effort parsing,
// morton range masks, WITH FILL bounds and the color-conversion constants,
// then to 1015 KiB for the SQL-suite fidelity work listed at the Worker-script budget,
// then to 1023 KiB for the intExp/dateDiff/avg/string-bytes fixes and the new small functions,
// then to 1054 KiB for the SQL lexer as data, WKT LineString/Ring types and per-version statistics,
// then to 1062 KiB for greatCircleAngle's lookup tables, exact integer intDiv, Enum member text
// and the one-pass analysisOfVariance,
// then to 1074 KiB for the SQL-suite fidelity batch listed at the Worker-script budget.
// then to 1090 KiB for the GROUPING SETS / APPLY / REGEXP / untuple batch listed at the Worker-script budget.
// then to 1100 KiB for post-aggregation arrayJoin, byte-exact string codecs, UUID/IP conversions,
// Nullable CASTs, version-aware aggregate argument checks and tuple-element slices.
// then to 1110 KiB for hilbertDecode, kostikConsistentHash, simpleJSONHas and generateSerialID,
// the 25.8 arrayAUC scale argument, Enum sums, Unicode minus and overlay position/length edges.
// then to 1115 KiB for the SQL-suite fidelity batch listed at the Worker-script budget.
// then to 1128 KiB for analyzer-order subquery numbering, NOT precedence, 64-bit-wrapping integer
// sums, exact wide CASTs of large literals and binary-literal cast errors.
// then to 1130 KiB for the old-planner naming rewrites, FixedString comparison padding, the
// legacy modulo type and array-literal IN semantics.
// then to 1137 KiB for byte-exact aggregate state serialization and state-byte validation,
// then to 1148 KiB for getMostSubtype, constant-column tracking and the per-version
// if()/toRelativeWeekNum/toUnixTimestamp/concat rules,
// then to 1162 KiB for the uniqHLL12 and uniqCombined cardinality sketches and their bias table,
// then to 1170 KiB for the sparseGrams/sparseGramsHashes winnowing over suffix hashes,
// then to 1179 KiB for exact DateTime64 ticks (sub-second parsing, arithmetic and formatting),
// then to 1188 KiB for exact Decimal values (scaled-bigint arithmetic, casts, formatting and aggregates),
// then to 1212 KiB for the S2 geometry functions (cell ids, caps and lat/lng rectangles),
// then to 1240 KiB for the polygon geometry functions,
// then to 1258 KiB for the JSON path and type functions (JSONExtract fidelity, Variant, JSONMergePatch,
// SQL/JSON, exact 64-bit numbers and JSON type output),
// then to 1262 KiB for Dynamic type semantics (runtime-typed values, per-version CAST rules),
// then to 1266 KiB for groupUniqArray's hash-table iteration order and anyHeavy's candidate rule,
// then to 1285 KiB for the SpaceSaving top-K family (approx_top_k/approx_top_sum, 26.x ordering),
// groupArraySample's PCG reservoir and estimateCompressionRatio's LZ4 size,
// then to 1300 KiB for the quantile reservoir state (faithful self-merges), recursive untuple,
// Variant array elements and bitmapBuild,
// then to 1370 KiB for the topK state reader and obfuscateQuery's noun dictionary,
// then to 1372 KiB for the H3 reference algorithms (CI counts a little more than a local tree),
// then to 1404 KiB for the bit-exact math functions in src/engine/fns/precise.ts,
// then to 1422 KiB for LLVM libc's tan (26.10): its range-reduction and sin tables and polynomial,
// then to 1470 KiB for the ZSTD block compressor, the long-double gini and the cross-tab theilsU,
// then to 1495 KiB for the statistics aggregates (Kolmogorov-Smirnov, Mann-Whitney, stochastic
// regression and the 192-bit incomplete beta behind the one-sample t-test),
// then to 1530 KiB for the bitmap functions (the small-set/roaring bitmap type, its containers
// and portable (64-bit) serialization, and the groupBitmap aggregate's state),
// then to 1535 KiB for SQL-suite fidelity: the server's directional NULL ordering in
// least/greatest, DateTime64 timeSlots, depth-aware ranked arrays, the quantileTiming histogram
// and typographic quotes.
// Raised to 1560 KiB for the AES family (src/engine/fns/crypto.ts) and the SQL-suite fidelity fixes
// (LowCardinality propagation and column dumps, join column qualifiers, numeric/DateTime64 supertypes).
// Raised to 1573 KiB for compress=1 (src/compress.ts): ClickHouse's CityHash128 and the NONE block frame.
const SOURCE_KIB = 1573

const root = join(import.meta.dir, '..')
const out = mkdtempSync(join(tmpdir(), 'fakehouse-size-'))
const r = Bun.spawnSync(['pnpm', 'exec', 'wrangler', 'deploy', '--dry-run', '--outdir', out], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
if (r.exitCode !== 0) {
  console.error(r.stdout.toString(), r.stderr.toString())
  process.exit(1)
}
const js = new Uint8Array(await Bun.file(join(out, 'index.js')).arrayBuffer())
const gzip = Bun.gzipSync(js).length / 1024

const sourceBytes = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return p.endsWith(join('data', 'schemas')) ? sum : sum + sourceBytes(p)
    return e.name.endsWith('.ts') ? sum + statSync(p).size : sum
  }, 0)
const source = sourceBytes(join(root, 'src')) / 1024

console.log(`worker script: ${(js.length / 1024).toFixed(0)} KiB, gzip ${gzip.toFixed(1)} KiB (budget ${SCRIPT_GZIP_KIB})`)
console.log(`source (src/*.ts): ${source.toFixed(1)} KiB (budget ${SOURCE_KIB})`)
if (gzip > SCRIPT_GZIP_KIB || source > SOURCE_KIB) {
  console.error('over budget')
  process.exit(1)
}
