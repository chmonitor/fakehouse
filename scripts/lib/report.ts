/**
 * The differential report: every corpus query, every text format and every
 * error probe of one recorded (or freshly recorded) server, run through
 * fakehouse and classified.
 */

import { classify, compareErrors, compareFormats, type Oracle, type Outcome, oracleSets, type SampleOutcome, type Verdict } from './compare'
import { loadCorpus } from './corpus'

export interface Report {
  version: string
  counts: Partial<Record<Verdict, number>>
  /** Corpus queries that are not equal, shape-only or gated. */
  problems: Outcome[]
  formats: SampleOutcome[]
  errors: SampleOutcome[]
}

export async function diffOracle(o: Oracle): Promise<Report> {
  const sets = oracleSets(o)
  const outcomes = loadCorpus().queries.map((q) => classify(q, o, sets))
  const counts: Partial<Record<Verdict, number>> = {}
  for (const x of outcomes) counts[x.verdict] = (counts[x.verdict] ?? 0) + 1
  // biome-ignore lint/suspicious/noExplicitAny: the oracle carries the HTTP samples too
  const full = o as any
  return {
    version: o.version,
    counts,
    problems: outcomes.filter((x) => x.verdict === 'mismatch' || x.verdict === 'known-gap'),
    formats: full.formatSamples ? await compareFormats(full) : [],
    errors: full.errorSamples ? await compareErrors(full) : [],
  }
}

export const failed = (r: Report) => r.problems.some((p) => p.verdict === 'mismatch') || r.formats.some((x) => !x.ok) || r.errors.some((x) => !x.ok)

export function markdown(reports: Report[]): string {
  const ok = (xs: SampleOutcome[]) => `${xs.filter((x) => x.ok).length}/${xs.length}`
  const lines = [
    '| Version | equal | shape-only | gated | known-gap | mismatch | text formats | error probes |',
    '|---|---|---|---|---|---|---|---|',
    ...reports.map(
      (r) =>
        `| ${r.version} | ${r.counts.equal ?? 0} | ${r.counts['shape-only'] ?? 0} | ${r.counts.gated ?? 0} | ${r.counts['known-gap'] ?? 0} | ${r.counts.mismatch ?? 0} | ${ok(r.formats)} | ${ok(r.errors)} |`
    ),
  ]
  for (const r of reports) {
    const bad = [
      ...r.problems.map((p) => `- \`${p.id}\` ${p.verdict}: ${p.detail ?? ''}`),
      ...[...r.formats, ...r.errors].filter((x) => !x.ok).map((x) => `- \`${x.id}\` mismatch: ${x.detail ?? ''}`),
    ]
    if (bad.length) lines.push('', `### ${r.version}`, ...bad)
  }
  return `${lines.join('\n')}\n`
}
