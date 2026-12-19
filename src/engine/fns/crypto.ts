// AES block cipher and the encrypt/decrypt function family: ECB, CBC, CFB, OFB, CTR and
// GCM (AEAD), with PKCS#7 padding for the block modes. The MySQL pair folds a key longer
// than the cipher's into it, like MySQL's my_aes_create_key.
// Import values only from ../../types and ../text; import types from ../functions with `import type` (it imports this file).
import { CHError } from '../../errors'
import { bare, type CHType, T, typeToString } from '../../types'
import type { ScalarDef } from '../functions'
import { bytesString, stringBytes } from '../text'
import { S } from './util'

const BLOCK = 16

// --- GF(2^8) and the AES tables, built once at load -------------------------------

const xtime = (b: number) => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff
function gmul(a: number, b: number): number {
  let p = 0
  while (b) {
    if (b & 1) p ^= a
    a = xtime(a)
    b >>= 1
  }
  return p
}

const SBOX = new Uint8Array(256)
const INV_SBOX = new Uint8Array(256)
for (let x = 0; x < 256; x++) {
  // The multiplicative inverse (0 maps to 0), then the affine transform.
  let y = 0
  if (x)
    for (let c = 1; c < 256; c++)
      if (gmul(x, c) === 1) {
        y = c
        break
      }
  const s = y ^ ((y << 1) | (y >> 7)) ^ ((y << 2) | (y >> 6)) ^ ((y << 3) | (y >> 5)) ^ ((y << 4) | (y >> 4)) ^ 0x63
  SBOX[x] = s & 0xff
  INV_SBOX[s & 0xff] = x
}

const MUL2 = Uint8Array.from({ length: 256 }, (_, i) => xtime(i))
const MUL3 = Uint8Array.from({ length: 256 }, (_, i) => xtime(i) ^ i)
const MUL9 = Uint8Array.from({ length: 256 }, (_, i) => gmul(i, 9))
const MUL11 = Uint8Array.from({ length: 256 }, (_, i) => gmul(i, 11))
const MUL13 = Uint8Array.from({ length: 256 }, (_, i) => gmul(i, 13))
const MUL14 = Uint8Array.from({ length: 256 }, (_, i) => gmul(i, 14))

// --- AES block ---------------------------------------------------------------------

interface Cipher {
  rk: Uint8Array
  rounds: number
}

function expandKey(key: Uint8Array): Cipher {
  const nk = key.length / 4
  const rounds = nk + 6
  const rk = new Uint8Array((rounds + 1) * BLOCK)
  rk.set(key)
  let rcon = 1
  for (let i = nk; i < 4 * (rounds + 1); i++) {
    let t0 = rk[(i - 1) * 4] as number
    let t1 = rk[(i - 1) * 4 + 1] as number
    let t2 = rk[(i - 1) * 4 + 2] as number
    let t3 = rk[(i - 1) * 4 + 3] as number
    if (i % nk === 0) {
      const r = t0
      t0 = (SBOX[t1] as number) ^ rcon
      t1 = SBOX[t2] as number
      t2 = SBOX[t3] as number
      t3 = SBOX[r] as number
      rcon = xtime(rcon)
    } else if (nk > 6 && i % nk === 4) {
      t0 = SBOX[t0] as number
      t1 = SBOX[t1] as number
      t2 = SBOX[t2] as number
      t3 = SBOX[t3] as number
    }
    for (let j = 0; j < 4; j++) rk[i * 4 + j] = (rk[(i - nk) * 4 + j] as number) ^ [t0, t1, t2, t3][j]!
  }
  return { rk, rounds }
}

function addKey(s: Uint8Array, rk: Uint8Array, off: number): void {
  for (let i = 0; i < BLOCK; i++) s[i] = (s[i] as number) ^ (rk[off + i] as number)
}

function subBytes(s: Uint8Array, box: Uint8Array): void {
  for (let i = 0; i < BLOCK; i++) s[i] = box[s[i] as number] as number
}

/** Rows of the column-major state, shifted by their row index (or back). */
function shiftRows(s: Uint8Array, back = false): void {
  for (let r = 1; r < 4; r++) {
    const row = [s[r] as number, s[r + 4] as number, s[r + 8] as number, s[r + 12] as number]
    for (let c = 0; c < 4; c++) s[r + 4 * c] = row[(c + (back ? 4 - r : r)) % 4] as number
  }
}

function mixColumns(s: Uint8Array, inverse = false): void {
  for (let c = 0; c < 4; c++) {
    const i = c * 4
    const a0 = s[i] as number
    const a1 = s[i + 1] as number
    const a2 = s[i + 2] as number
    const a3 = s[i + 3] as number
    if (inverse) {
      s[i] = MUL14[a0]! ^ MUL11[a1]! ^ MUL13[a2]! ^ MUL9[a3]!
      s[i + 1] = MUL9[a0]! ^ MUL14[a1]! ^ MUL11[a2]! ^ MUL13[a3]!
      s[i + 2] = MUL13[a0]! ^ MUL9[a1]! ^ MUL14[a2]! ^ MUL11[a3]!
      s[i + 3] = MUL11[a0]! ^ MUL13[a1]! ^ MUL9[a2]! ^ MUL14[a3]!
    } else {
      s[i] = MUL2[a0]! ^ MUL3[a1]! ^ a2 ^ a3
      s[i + 1] = a0 ^ MUL2[a1]! ^ MUL3[a2]! ^ a3
      s[i + 2] = a0 ^ a1 ^ MUL2[a2]! ^ MUL3[a3]!
      s[i + 3] = MUL3[a0]! ^ a1 ^ a2 ^ MUL2[a3]!
    }
  }
}

function encryptBlock(c: Cipher, input: Uint8Array, out: Uint8Array, off: number): void {
  const s = new Uint8Array(BLOCK)
  s.set(input.subarray(0, BLOCK))
  addKey(s, c.rk, 0)
  for (let r = 1; r < c.rounds; r++) {
    subBytes(s, SBOX)
    shiftRows(s)
    mixColumns(s)
    addKey(s, c.rk, r * BLOCK)
  }
  subBytes(s, SBOX)
  shiftRows(s)
  addKey(s, c.rk, c.rounds * BLOCK)
  out.set(s, off)
}

function decryptBlock(c: Cipher, input: Uint8Array, out: Uint8Array, off: number): void {
  const s = new Uint8Array(BLOCK)
  s.set(input.subarray(0, BLOCK))
  addKey(s, c.rk, c.rounds * BLOCK)
  for (let r = c.rounds - 1; r > 0; r--) {
    shiftRows(s, true)
    subBytes(s, INV_SBOX)
    addKey(s, c.rk, r * BLOCK)
    mixColumns(s, true)
  }
  shiftRows(s, true)
  subBytes(s, INV_SBOX)
  addKey(s, c.rk, 0)
  out.set(s, off)
}

// --- Modes -------------------------------------------------------------------------

function ecb(c: Cipher, data: Uint8Array, decrypt: boolean): Uint8Array {
  const out = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i += BLOCK) (decrypt ? decryptBlock : encryptBlock)(c, data.subarray(i), out, i)
  return out
}

function cbc(c: Cipher, data: Uint8Array, iv: Uint8Array, decrypt: boolean): Uint8Array {
  const out = new Uint8Array(data.length)
  let prev = iv
  for (let i = 0; i < data.length; i += BLOCK) {
    const block = new Uint8Array(BLOCK)
    if (decrypt) {
      decryptBlock(c, data.subarray(i), block, 0)
      for (let j = 0; j < BLOCK; j++) block[j] = (block[j] as number) ^ (prev[j] as number)
      out.set(block, i)
      prev = data.subarray(i, i + BLOCK)
    } else {
      for (let j = 0; j < BLOCK; j++) block[j] = (data[i + j] as number) ^ (prev[j] as number)
      encryptBlock(c, block, out, i)
      prev = out.subarray(i, i + BLOCK)
    }
  }
  return out
}

/** CFB-128: the keystream is the encryption of the previous ciphertext block. */
function cfb(c: Cipher, data: Uint8Array, iv: Uint8Array, decrypt: boolean): Uint8Array {
  const out = new Uint8Array(data.length)
  let prev = iv
  for (let i = 0; i < data.length; i += BLOCK) {
    const ks = new Uint8Array(BLOCK)
    encryptBlock(c, prev, ks, 0)
    const n = Math.min(BLOCK, data.length - i)
    for (let j = 0; j < n; j++) out[i + j] = (data[i + j] as number) ^ (ks[j] as number)
    prev = decrypt ? data.subarray(i, i + n) : out.subarray(i, i + n)
  }
  return out
}

function ofb(c: Cipher, data: Uint8Array, iv: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length)
  let prev = iv
  for (let i = 0; i < data.length; i += BLOCK) {
    const ks = new Uint8Array(BLOCK)
    encryptBlock(c, prev, ks, 0)
    prev = ks
    const n = Math.min(BLOCK, data.length - i)
    for (let j = 0; j < n; j++) out[i + j] = (data[i + j] as number) ^ (ks[j] as number)
  }
  return out
}

/** CTR with the whole 128-bit counter incremented big-endian. */
function ctr(c: Cipher, data: Uint8Array, iv: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length)
  const counter = iv.slice()
  for (let i = 0; i < data.length; i += BLOCK) {
    const ks = new Uint8Array(BLOCK)
    encryptBlock(c, counter, ks, 0)
    for (let j = counter.length - 1; j >= 0; j--) {
      counter[j] = ((counter[j] as number) + 1) & 0xff
      if (counter[j] !== 0) break
    }
    const n = Math.min(BLOCK, data.length - i)
    for (let j = 0; j < n; j++) out[i + j] = (data[i + j] as number) ^ (ks[j] as number)
  }
  return out
}

// GCM (NIST SP 800-38D) over 128-bit integers.
const R = 0xe1n << 120n
function gfMul(x: bigint, y: bigint): bigint {
  let z = 0n
  let v = y
  for (let i = 127; i >= 0; i--) {
    if ((x >> BigInt(i)) & 1n) z ^= v
    v = v & 1n ? (v >> 1n) ^ R : v >> 1n
  }
  return z
}
const blockInt = (b: Uint8Array, off = 0): bigint => {
  let x = 0n
  for (let i = 0; i < 16; i++) x = (x << 8n) | BigInt(b[off + i] ?? 0)
  return x
}
const intBlock = (x: bigint): Uint8Array => {
  const out = new Uint8Array(16)
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(x & 0xffn)
    x >>= 8n
  }
  return out
}

function ghash(h: bigint, aad: Uint8Array, data: Uint8Array): bigint {
  let y = 0n
  const feed = (b: Uint8Array) => {
    for (let i = 0; i < b.length; i += 16) {
      const block = new Uint8Array(16)
      block.set(b.subarray(i, i + 16))
      y = gfMul(y ^ blockInt(block), h)
    }
  }
  feed(aad)
  feed(data)
  // Lengths in bits, as the last block.
  const lens = new Uint8Array(16)
  const put = (n: number, off: number) => {
    let bits = BigInt(n) * 8n
    for (let i = 7; i >= 0; i--) {
      lens[off + i] = Number(bits & 0xffn)
      bits >>= 8n
    }
  }
  put(aad.length, 0)
  put(data.length, 8)
  return gfMul(y ^ blockInt(lens), h)
}

function gcm(c: Cipher, data: Uint8Array, iv: Uint8Array, aad: Uint8Array, decrypt: boolean): Uint8Array {
  const h = blockInt(ecb(c, new Uint8Array(BLOCK), false))
  let j0: Uint8Array
  if (iv.length === 12) {
    j0 = new Uint8Array(16)
    j0.set(iv)
    j0[15] = 1
  } else {
    j0 = intBlock(ghash(h, new Uint8Array(0), iv))
  }
  const inc32 = (b: Uint8Array) => {
    for (let i = 15; i >= 12; i--) {
      b[i] = ((b[i] as number) + 1) & 0xff
      if (b[i] !== 0) break
    }
  }
  if (decrypt) {
    if (data.length === 0) return new Uint8Array(0)
    const ct = data.subarray(0, data.length - BLOCK)
    const tag = data.subarray(data.length - BLOCK)
    const counter = j0.slice()
    const out = new Uint8Array(ct.length)
    for (let i = 0; i < ct.length; i += BLOCK) {
      inc32(counter)
      const ks = new Uint8Array(BLOCK)
      encryptBlock(c, counter, ks, 0)
      const n = Math.min(BLOCK, ct.length - i)
      for (let j = 0; j < n; j++) out[i + j] = (ct[i + j] as number) ^ (ks[j] as number)
    }
    const mask = new Uint8Array(BLOCK)
    encryptBlock(c, j0, mask, 0)
    const want = ghash(h, aad, ct) ^ blockInt(mask)
    if (want !== blockInt(tag)) throw new CHError(454, 'EVP_DecryptFinal_ex failed')
    return out
  }
  const counter = j0.slice()
  const out = new Uint8Array(data.length + BLOCK)
  for (let i = 0; i < data.length; i += BLOCK) {
    inc32(counter)
    const ks = new Uint8Array(BLOCK)
    encryptBlock(c, counter, ks, 0)
    const n = Math.min(BLOCK, data.length - i)
    for (let j = 0; j < n; j++) out[i + j] = (data[i + j] as number) ^ (ks[j] as number)
  }
  const mask = new Uint8Array(BLOCK)
  encryptBlock(c, j0, mask, 0)
  const tag = intBlock(blockInt(mask) ^ ghash(h, aad, out.subarray(0, data.length)))
  out.set(tag, data.length)
  return out
}

// --- Padding -----------------------------------------------------------------------

function pad(data: Uint8Array): Uint8Array {
  const n = BLOCK - (data.length % BLOCK)
  const out = new Uint8Array(data.length + n)
  out.set(data)
  out.fill(n, data.length)
  return out
}

function unpad(data: Uint8Array): Uint8Array {
  if (data.length === 0) return data
  if (data.length % BLOCK !== 0) throw new CHError(454, `Cannot decrypt: data size ${data.length} is not a multiple of the cipher block size ${BLOCK}`)
  const n = data[data.length - 1] as number
  let ok = n >= 1 && n <= BLOCK
  for (let i = 0; ok && i < n; i++) if (data[data.length - 1 - i] !== n) ok = false
  if (!ok) throw new CHError(454, 'Cannot decrypt: invalid PKCS#7 padding')
  return data.subarray(0, data.length - n)
}

// --- The SQL functions -------------------------------------------------------------

type ModeName = 'ecb' | 'cbc' | 'gcm' | 'cfb' | 'ofb' | 'ctr'
interface Mode {
  mode: ModeName
  bits: number
}

const UNSUPPORTED = new Set(['xts', 'wrap', 'ocb', 'ccm', 'siv', 'gcm-siv', 'wrap-pad'])

function parseMode(text: string): Mode {
  const m = /^aes-(\d+)-([a-z0-9-]+)$/.exec(text)
  if (m && [128, 192, 256].includes(Number(m[1])) && ['ecb', 'cbc', 'gcm', 'cfb', 'ofb', 'ctr'].includes(m[2] as string))
    return { mode: m[2] as ModeName, bits: Number(m[1]) }
  if (m && UNSUPPORTED.has(m[2] as string)) throw new CHError(36, 'Unsupported cipher mode')
  throw new CHError(36, `Invalid mode: ${text}`)
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const isBinary = (t: CHType) => {
  const b = bare(t)
  return b.base === 'String' || b.base === 'FixedString'
}

function badType(fn: string, n: number, name: string, expected: string, t: CHType): never {
  throw new CHError(
    43,
    `A value of illegal type was provided as ${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'} argument '${name}' to function '${fn}'. Expected: ${expected}, got: ${typeToString(t)}`
  )
}

/** The key of the MySQL pair: a longer key is XOR-folded into the cipher's size, like my_aes_create_key. */
function mysqlKey(key: Uint8Array, size: number): Uint8Array {
  if (key.length === size) return key
  if (key.length < size) throw new CHError(36, `Invalid key size: ${key.length} expected ${size}`)
  const out = new Uint8Array(size)
  for (let i = 0; i < key.length; i++) out[i % size] = (out[i % size] as number) ^ (key[i] as number)
  return out
}

function aesRun(mysql: boolean, decrypt: boolean, v: unknown[]): string {
  const modeText = str(v[0])
  const mode = parseMode(modeText)
  const size = mode.bits / 8
  const keyBytes = stringBytes(str(v[2]))
  const key = mysql ? mysqlKey(keyBytes, size) : keyBytes
  if (!mysql && key.length !== size) throw new CHError(36, `Invalid key size: ${key.length} expected ${size}`)
  const ivArg = v[3]
  let iv: Uint8Array
  if (mode.mode === 'ecb') {
    if (ivArg !== undefined) throw new CHError(36, `${modeText} does not support IV`)
    iv = new Uint8Array(0)
  } else if (mode.mode === 'gcm') {
    iv = ivArg === undefined ? new Uint8Array(0) : stringBytes(str(ivArg))
    if (!iv.length) throw new CHError(36, `Invalid IV size ${iv.length} != expected size 12`)
  } else {
    iv = ivArg === undefined ? new Uint8Array(BLOCK) : stringBytes(str(ivArg))
    if (!iv.length) iv = new Uint8Array(BLOCK)
    else if (iv.length !== BLOCK) throw new CHError(36, `Invalid IV size: ${iv.length} expected ${BLOCK}`)
  }
  const aad = v[4] === undefined ? new Uint8Array(0) : stringBytes(str(v[4]))
  if (aad.length && mode.mode !== 'gcm') throw new CHError(36, 'AAD can be only set for GCM-mode')
  const cipher = expandKey(key)
  const data = stringBytes(str(v[1]))
  switch (mode.mode) {
    case 'ecb':
      return bytesString(decrypt ? unpad(ecb(cipher, data, true)) : ecb(cipher, pad(data), false))
    case 'cbc':
      return bytesString(decrypt ? unpad(cbc(cipher, data, iv, true)) : cbc(cipher, pad(data), iv, false))
    case 'cfb':
      return bytesString(cfb(cipher, data, iv, decrypt))
    case 'ofb':
      return bytesString(ofb(cipher, data, iv))
    case 'ctr':
      return bytesString(ctr(cipher, data, iv))
    case 'gcm':
      if (decrypt && data.length > 0 && data.length < BLOCK)
        throw new CHError(36, 'Encrypted data is smaller than the size of additional data for AEAD mode, cannot decrypt')
      return bytesString(gcm(cipher, data, iv, aad, decrypt))
  }
}

function aesFunction(name: string, key: 'mysql' | 'plain', decrypt: boolean, tries = false): ScalarDef {
  return {
    ret: (a) => {
      // The argument types are checked before the upper bound, so five arguments with a bad
      // second one is an illegal type (43), not an arity error (42).
      if (a.length < 2) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      if (!a[0]?.konst)
        throw new CHError(
          44,
          `A value of illegal type was provided as 1st argument 'mode' to function '${name}'. Expected: encryption mode string, got: ${typeToString(a[0]?.type ?? S)}`
        )
      if (!isBinary(a[0]!.type)) badType(name, 1, 'mode', 'encryption mode string', a[0]!.type)
      if (!isBinary(a[1]!.type)) badType(name, 2, 'input', 'plaintext', a[1]!.type)
      if (a.length < 3) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      if (!isBinary(a[2]!.type)) badType(name, 3, 'key', 'encryption key binary string', a[2]!.type)
      if (a[3] && !isBinary(a[3].type)) badType(name, 4, 'IV', 'Initialization vector binary string', a[3].type)
      if (a[4] && !isBinary(a[4].type)) badType(name, 5, 'aad', 'Additional authenticated data binary string', a[4].type)
      if (a.length > 5) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      return tries ? T('Nullable(String)') : S
    },
    run: (v) => {
      if (tries) {
        try {
          return aesRun(key === 'mysql', true, v)
        } catch (err) {
          // tryDecrypt swallows decryption failures only; bad arguments stay errors.
          if (err instanceof CHError && err.code === 454) return null
          throw err
        }
      }
      return aesRun(key === 'mysql', decrypt, v)
    },
  }
}

export const CRYPTO_FUNCTIONS: Record<string, ScalarDef> = {
  encrypt: aesFunction('encrypt', 'plain', false),
  decrypt: aesFunction('decrypt', 'plain', true),
  aes_encrypt_mysql: aesFunction('aes_encrypt_mysql', 'mysql', false),
  aes_decrypt_mysql: aesFunction('aes_decrypt_mysql', 'mysql', true),
  tryDecrypt: aesFunction('tryDecrypt', 'plain', true, true),
}
