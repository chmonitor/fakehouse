/**
 * ClickHouse exceptions: numeric code, name, HTTP status and the text body
 * `Code: N. DB::Exception: <message>. (NAME) (version X (official build))`.
 */

export const ERROR_NAMES: Record<number, string> = {
  1: 'UNSUPPORTED_METHOD',
  6: 'CANNOT_PARSE_TEXT',
  27: 'CANNOT_PARSE_INPUT_ASSERTION_FAILED',
  36: 'BAD_ARGUMENTS',
  41: 'CANNOT_PARSE_DATETIME',
  42: 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
  43: 'ILLEGAL_TYPE_OF_ARGUMENT',
  44: 'ILLEGAL_COLUMN',
  46: 'UNKNOWN_FUNCTION',
  47: 'UNKNOWN_IDENTIFIER',
  48: 'NOT_IMPLEMENTED',
  49: 'LOGICAL_ERROR',
  50: 'UNKNOWN_TYPE',
  53: 'TYPE_MISMATCH',
  60: 'UNKNOWN_TABLE',
  62: 'SYNTAX_ERROR',
  63: 'UNKNOWN_AGGREGATE_FUNCTION',
  70: 'CANNOT_CONVERT_TYPE',
  72: 'CANNOT_PARSE_NUMBER',
  73: 'UNKNOWN_FORMAT',
  81: 'UNKNOWN_DATABASE',
  115: 'UNKNOWN_SETTING',
  130: 'CANNOT_READ_ARRAY_FROM_TEXT',
  164: 'READONLY',
  179: 'MULTIPLE_EXPRESSIONS_FOR_ALIAS',
  184: 'ILLEGAL_AGGREGATION',
  192: 'UNKNOWN_USER',
  193: 'WRONG_PASSWORD',
  194: 'REQUIRED_PASSWORD',
  210: 'NETWORK_ERROR',
  215: 'NOT_AN_AGGREGATE',
  279: 'ALL_CONNECTION_TRIES_FAILED',
  386: 'NO_COMMON_TYPE',
  396: 'TOO_MANY_ROWS_OR_BYTES',
  454: 'OPENSSL_ERROR',
  456: 'UNKNOWN_QUERY_PARAMETER',
  497: 'ACCESS_DENIED',
  516: 'AUTHENTICATION_FAILED',
  701: 'CLUSTER_DOESNT_EXIST',
}

const STATUS_400 = new Set([6, 27, 41, 53, 62, 72, 130])
const STATUS_401 = new Set([192, 193, 194, 516])
const STATUS_403 = new Set([164, 497])
const STATUS_404 = new Set([46, 47, 50, 60, 63, 73, 81, 115])

export function httpStatusFor(code: number): number {
  if (STATUS_400.has(code)) return 400
  if (STATUS_401.has(code)) return 401
  if (STATUS_403.has(code)) return 403
  if (STATUS_404.has(code)) return 404
  return 500
}

export class CHError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
  }

  get errorName(): string {
    return ERROR_NAMES[this.code] ?? 'UNKNOWN_EXCEPTION'
  }

  /** The text body ClickHouse sends for an exception; `names` is the version's error-code table. */
  body(version: string, names: Record<string, string> = {}): string {
    const name = names[String(this.code)] ?? this.errorName
    return `Code: ${this.code}. DB::Exception: ${this.message}. (${name}) (version ${version} (official build))\n`
  }
}

export const chError = (code: number, message: string) => new CHError(code, message)
