/**
 * Remove details of the recording machine (hostname, home directory, temp
 * paths) from oracle files before they are written; they are committed.
 */

import { homedir, hostname, tmpdir } from 'node:os'

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function scrub(text: string): string {
  let out = text
  const host = hostname()
  if (host) out = out.replace(new RegExp(escape(host), 'g'), 'fakehouse-oracle')
  out = out.replace(new RegExp(`${escape(tmpdir())}/[^/"\\s]+`, 'g'), '/var/lib/clickhouse')
  out = out.replace(new RegExp(escape(homedir()), 'g'), '/home/runner')
  return out
}
