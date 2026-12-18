// Bit-exact implementations of the libm-like functions ClickHouse evaluates through
// FastOps (github.com/ClickHouse/fastops) or its bundled musl math. JS `Math` differs
// from those in the last digits, so each function here follows the original algorithm,
// including the SIMD code's fused multiply-add.

const f64 = new Float64Array(1)
const u64 = new BigUint64Array(f64.buffer)
const i64 = new BigInt64Array(f64.buffer)
const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
const i32 = new Int32Array(f32.buffer)
const d32 = new Uint32Array(f64.buffer)

const MANT52 = (1n << 52n) - 1n
const MANT23 = (1n << 23n) - 1n

/** Sign, 53-bit significand and exponent of a double: x = (-1)^neg * m * 2^e. */
function decompose(x: number) {
  f64[0] = x
  const b = u64[0] as bigint
  const neg = b >> 63n === 1n
  const exp = Number((b >> 52n) & 0x7ffn)
  const frac = b & MANT52
  return exp === 0 ? { neg, m: frac, e: -1074 } : { neg, m: (1n << 52n) | frac, e: exp - 1075 }
}

/**
 * Round N * 2^k to the nearest value with `p` significand bits (ties to even), in the
 * IEEE range [emin, emax]. The result is exact in a double for p <= 53.
 */
function roundTo(N: bigint, k: number, p: number, emin: number, emax: number): number {
  const neg = N < 0n
  const n = neg ? -N : N
  if (n === 0n) return neg ? -0 : 0
  const len = n.toString(2).length
  const top = k + len - 1
  if (top > emax) return neg ? -Infinity : Infinity
  // Drop the bits below the target ulp (for subnormals the ulp is fixed at emin-(p-1)).
  const drop = top >= emin ? Math.max(0, len - p) : emin - (p - 1) - k
  let q = n
  if (drop > 0) {
    q = n >> BigInt(drop)
    const rem = n & ((1n << BigInt(drop)) - 1n)
    const half = 1n << BigInt(drop - 1)
    if (rem > half || (rem === half && (q & 1n) === 1n)) q += 1n
  } else {
    q = n << BigInt(-drop)
  }
  const value = Number(q) * 2 ** (k + drop)
  return neg ? -value : value
}

/** Correctly rounded a*b + c as a double (an AVX2 vfmadd instruction). */
function fma(a: number, b: number, c: number): number {
  if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c)) return NaN
  const infA = a === Infinity || a === -Infinity
  const infB = b === Infinity || b === -Infinity
  if ((infA && b === 0) || (infB && a === 0)) return NaN
  if (infA || infB) {
    const s = Math.sign(a) * Math.sign(b)
    if (c === -Infinity * s) return NaN
    return Number.isFinite(c) || c === Infinity * s ? s * Infinity : NaN
  }
  if (!Number.isFinite(c)) return c
  const A = decompose(a)
  const B = decompose(b)
  const C = decompose(c)
  const ep = A.e + B.e
  const k = Math.min(ep, C.e)
  const sp = A.neg !== B.neg ? -1n : 1n
  const sc = C.neg ? -1n : 1n
  const N = sp * ((A.m * B.m) << BigInt(ep - k)) + sc * (C.m << BigInt(C.e - k))
  if (N === 0n) return sp < 0n && C.neg ? -0 : 0
  return roundTo(N, k, 53, -1022, 1023)
}

/** Correctly rounded a*b + c as a Float32. */
function fma32(a: number, b: number, c: number): number {
  a = Math.fround(a)
  b = Math.fround(b)
  c = Math.fround(c)
  if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(c)) return NaN
  const infA = a === Infinity || a === -Infinity
  const infB = b === Infinity || b === -Infinity
  if ((infA && b === 0) || (infB && a === 0)) return NaN
  if (infA || infB) {
    const s = Math.sign(a) * Math.sign(b)
    if (c === -Infinity * s) return NaN
    return Number.isFinite(c) || c === Infinity * s ? s * Infinity : NaN
  }
  if (!Number.isFinite(c)) return c
  const A = decompose(a)
  const B = decompose(b)
  const C = decompose(c)
  const ep = A.e + B.e
  const k = Math.min(ep, C.e)
  const sp = A.neg !== B.neg ? -1n : 1n
  const sc = C.neg ? -1n : 1n
  const N = sp * ((A.m * B.m) << BigInt(ep - k)) + sc * (C.m << BigInt(C.e - k))
  if (N === 0n) return sp < 0n && C.neg ? -0 : 0
  return Math.fround(roundTo(N, k, 24, -126, 127))
}

/** Float32 or Float64 arithmetic, mirroring the FastOps SIMD wrapper. */
interface Ops {
  width: 32 | 64
  mant: number
  r: (x: number) => number
  add: (a: number, b: number) => number
  sub: (a: number, b: number) => number
  mul: (a: number, b: number) => number
  div: (a: number, b: number) => number
  min: (a: number, b: number) => number
  max: (a: number, b: number) => number
  floor: (x: number) => number
  fma: (a: number, b: number, c: number) => number
  cmpGt: (a: number, b: number) => boolean
  cmpEq: (a: number, b: number) => boolean
  castI: (x: number) => bigint
  cvtF2I: (x: number) => bigint
  fromI: (b: bigint) => number
  norm: (b: bigint) => bigint
  iAdd: (a: bigint, b: bigint) => bigint
  iSub: (a: bigint, b: bigint) => bigint
  iShl: (a: bigint, n: number) => bigint
  iShr: (a: bigint, n: number) => bigint
  iSign: (a: bigint) => boolean
  iF: (x: bigint) => number
  blend: (v1: number, v2: number, maskNeg: boolean) => number
  andBits: (x: number, mask: bigint) => number
  orBits: (x: number, mask: bigint) => number
  bits: (x: number) => bigint
}

function mkOps(width: 32 | 64, fused: boolean): Ops {
  const mant = width === 64 ? 52 : 23
  const signMask = width === 64 ? 1n << 63n : 1n << 31n
  const norm = (b: bigint) => BigInt.asIntN(width, b)
  const castI = (x: number) => {
    if (width === 64) {
      f64[0] = x
      return i64[0] as bigint
    }
    f32[0] = x
    return BigInt(i32[0] as number)
  }
  const fromI = (b: bigint) => {
    if (width === 64) {
      i64[0] = BigInt.asIntN(64, b)
      return f64[0] as number
    }
    i32[0] = Number(BigInt.asIntN(32, b))
    return f32[0] as number
  }
  const r = width === 64 ? (x: number) => x : Math.fround
  const fm =
    width === 64
      ? fused
        ? fma
        : (a: number, b: number, c: number) => a * b + c
      : fused
        ? fma32
        : (a: number, b: number, c: number) => Math.fround(Math.fround(a * b) + c)
  return {
    width,
    mant,
    r,
    add: (a, b) => r(a + b),
    sub: (a, b) => r(a - b),
    mul: (a, b) => r(a * b),
    div: (a, b) => r(a / b),
    // Intel MIN/MAX return the second operand for NaN and for equal zeros.
    min: (a, b) => (a < b ? a : b),
    max: (a, b) => (a > b ? a : b),
    floor: (x) => r(Math.floor(x)),
    fma: fm,
    cmpGt: (a, b) => a > b,
    cmpEq: (a, b) => a === b,
    castI,
    cvtF2I: (x) => BigInt(Math.trunc(x)),
    fromI,
    norm,
    iAdd: (a, b) => norm(a + b),
    iSub: (a, b) => norm(a - b),
    iShl: (a, n) => norm(a << BigInt(n)),
    iShr: (a, n) => norm(BigInt.asUintN(width, a) >> BigInt(n)),
    iSign: (a) => (a & signMask) !== 0n,
    iF: (x) => r(Number(x)),
    blend: (v1, v2, maskNeg) => (maskNeg ? v2 : v1),
    andBits: (x, mask) => fromI(castI(x) & mask),
    orBits: (x, mask) => fromI(castI(x) | mask),
    bits: (x) => {
      if (width === 64) {
        f64[0] = x
        return u64[0] as bigint
      }
      f32[0] = x
      return BigInt(u32[0] as number)
    },
  }
}

const opsCache = new Map<string, Ops>()
function opsFor(width: 32 | 64, fused: boolean): Ops {
  const key = `${width}:${fused}`
  let o = opsCache.get(key)
  if (!o) {
    o = mkOps(width, fused)
    opsCache.set(key, o)
  }
  return o
}

/** Estrin evaluation of a polynomial with c0..cN, as FastOps' EvalPolynomial does. */
function evalPoly(o: Ops, x: number, x2: number, c: number[]): number {
  const { fma } = o
  switch (c.length) {
    case 3: {
      const r = fma(c[1] as number, x, c[0] as number)
      return fma(c[2] as number, x2, r)
    }
    case 4: {
      const r = fma(c[1] as number, x, c[0] as number)
      const h = fma(c[3] as number, x, c[2] as number)
      return fma(h, x2, r)
    }
    case 5: {
      let r = fma(c[2] as number, x, c[1] as number)
      const h = fma(c[4] as number, x, c[3] as number)
      r = fma(h, x2, r)
      return fma(r, x, c[0] as number)
    }
    case 6: {
      const c2 = fma(c[5] as number, x, c[4] as number)
      let c1 = fma(c[3] as number, x, c2)
      const c0 = fma(c[1] as number, x, c[0] as number)
      c1 = fma(c2, x2, c1)
      return fma(c1, x2, c0)
    }
    case 7: {
      let a0 = fma(c[1] as number, x, c[0] as number)
      let a1 = fma(c[3] as number, x, c[2] as number)
      const a2 = fma(c[6] as number, x, c[5] as number)
      const x4 = o.mul(x2, x2)
      a0 = fma(a1, x2, a0)
      a1 = fma(a2, x, c[4] as number)
      return fma(a1, x4, a0)
    }
    default: {
      let a0 = fma(c[1] as number, x, c[0] as number)
      let a1 = fma(c[3] as number, x, c[2] as number)
      const a2 = fma(c[5] as number, x, c[4] as number)
      const a3 = fma(c[7] as number, x, c[6] as number)
      const x4 = o.mul(x2, x2)
      a0 = fma(a1, x2, a0)
      a1 = fma(a3, x2, a2)
      return fma(a1, x4, a0)
    }
  }
}

interface Pow2Args {
  one: number
  maxPow: number
  minDenorm: number
  minNorm: number
  denormOffset: number
  denormConst: number
  poly: number[]
  exact: boolean
}

/** FastOps Pow2V: 2^x with its range reduction and polynomial. */
function pow2v(xOrig: number, o: Ops, p: Pow2Args): number {
  let x = o.min(xOrig, p.maxPow)
  x = o.max(x, p.exact ? p.minDenorm : p.minNorm)
  const xf = o.floor(x)
  x = o.sub(x, xf)
  let xfi = o.cvtF2I(xf)
  const x2 = o.mul(x, x)
  let res = evalPoly(o, x, x2, p.poly)
  res = o.fma(res, o.sub(x, x2), x)
  res = o.add(res, p.one)
  const off = o.norm(BigInt(p.denormOffset))
  const flag = o.iSub(xfi, off)
  if (flag !== 0n) {
    const neg = o.iSign(flag)
    xfi = neg ? off : xfi
    const denorm = o.blend(p.one, o.fromI(o.iShl(o.iAdd(flag, o.norm(BigInt(p.denormConst))), o.mant)), neg)
    res = o.mul(o.fromI(o.iAdd(o.iShl(xfi, o.mant), o.castI(res))), denorm)
  } else {
    res = o.fromI(o.iAdd(o.iShl(xfi, o.mant), o.castI(res)))
  }
  return o.cmpEq(xOrig, xOrig) ? res : xOrig
}

interface LnArgs {
  one: number
  half: number
  mantMask: bigint
  bias: number
  ciDenormConst: bigint
  rangeThreshold: number
  ln2: number
  c1h: number
  c1tPlusC0t: number
  c1hByC0tMinusC2h: number
  poly: number[]
  exact: boolean
  negMantBits: number
}

/** FastOps LnV: natural log with its range reduction and polynomial. */
function lnv(xOrig: number, o: Ops, p: LnArgs): number {
  const zero = o.r(0)
  let e = o.iShr(o.castI(xOrig), o.mant)
  let x = o.andBits(xOrig, p.mantMask)
  let eFloat: number
  if (p.exact && e === 0n) {
    const coef = o.fromI(o.norm(p.ciDenormConst))
    x = o.mul(xOrig, coef)
    eFloat = o.r(p.negMantBits)
    e = o.iSub(o.iShr(o.castI(x), o.mant), o.norm(BigInt(p.bias)))
    eFloat = o.add(eFloat, o.iF(e))
    x = o.andBits(x, p.mantMask)
  } else {
    e = o.iSub(e, o.norm(BigInt(p.bias)))
    eFloat = o.iF(e)
  }
  x = o.orBits(x, o.bits(p.half))
  const bm = o.cmpGt(x, p.rangeThreshold)
  x = o.add(x, bm ? zero : x) // AndNotF(mask, x)
  eFloat = o.add(eFloat, bm ? p.one : zero)
  const u = o.sub(x, p.one)
  const u2 = o.mul(u, u)
  let res = evalPoly(o, u, u2, p.poly)
  const l = o.fma(x, p.c1tPlusC0t, u2)
  res = o.fma(res, l, -o.mul(u, p.c1h)) // FMSUB(res, l, u*c1h)
  res = o.sub(res, p.c1hByC0tMinusC2h)
  res = o.fma(res, u, o.mul(eFloat, p.ln2))
  const spec = o.bits(xOrig) === o.bits(Infinity)
  if (!(o.cmpGt(xOrig, zero) && !spec)) {
    const zeroMask = xOrig === zero
    const sm = spec || zeroMask
    let resSpec = o.blend(Infinity, -Infinity, zeroMask)
    resSpec = o.blend(xOrig, resSpec, sm)
    const mask = sm || !o.cmpEq(xOrig, xOrig)
    res = o.add(res, o.fromI(qnanBits(o, xOrig)))
    res = o.blend(res, resSpec, mask)
  }
  return res
}

/** The quiet-NaN payload the SIMD code builds with a 32-bit arithmetic shift. */
function qnanBits(o: Ops, x: number): bigint {
  const sign = o.castI(x) & (o.width === 64 ? -(1n << 63n) : -(1n << 31n))
  if (o.width === 64) {
    const hi = Number(BigInt.asIntN(32, sign >> 32n))
    return BigInt.asIntN(64, BigInt((hi >> 12) >>> 0) << 32n)
  }
  return BigInt(Number(BigInt.asIntN(32, sign)) >> 9)
}

const fr = Math.fround

// FastOps S_Constants<8> / S_Constants<4>. The float variants are the same decimals
// rounded to Float32, as the C++ `f` suffixed literals are.
const POW2_6 = [
  -0.30685281953723686, -0.06662630929237755, -0.011122238173010833, -0.0015039035669090954, -0.0001711643253068146, -1.6062185238544545e-5,
  -1.8638706138730086e-6,
]
const POW2_4 = [-0.30685296759934594, -0.06662345431318903, -0.01113930183733997, -0.0014612379600551656, -0.0002171502549397976]
const POW2_2 = [-0.30696787918033946, -0.06558811624324781, -0.013555747234814917]
const LN9 = [
  0.3274040414833277, -0.24604261088172152, 0.19717056511718561, -0.16440826988949675, 0.14089176364079287, -0.12732281415503188, 0.12052759639123857,
  -0.0766482905246683,
]
const C1H = 0.4901290717342736
const C1T_PLUS_C0T = -0.12132034355964258
const C1H_BY_C0T_MINUS_C2H = -1.0397207708399179
const LN_RANGE_THRESHOLD = Math.SQRT1_2
const LN_2 = Math.LN2
const K_LOG2E = Math.LOG2E

function expArgs(o: Ops) {
  const f32 = o.width === 32
  return {
    one: o.r(1),
    maxPow: o.r(f32 ? 128 : 1024),
    minDenorm: o.r(f32 ? -150 : -1075),
    minNorm: o.r(f32 ? -127 : -1023),
    denormOffset: f32 ? -126 : -1022,
    denormConst: f32 ? 127 : 1023,
  }
}

/** exp(x), as FastOps Exp<true> (exact polynomial). */
export function expPrecise(x: number, float32: boolean, fused: boolean): number {
  const o = opsFor(float32 ? 32 : 64, fused)
  return pow2v(o.mul(x, o.r(K_LOG2E)), o, { ...expArgs(o), poly: float32 ? POW2_4.map(fr) : POW2_6, exact: true })
}

/** sigmoid(x), as FastOps Sigmoid (the approximate polynomial in released binaries). */
export function sigmoidPrecise(x: number, float32: boolean, fused: boolean): number {
  const o = opsFor(float32 ? 32 : 64, fused)
  const e = pow2v(o.mul(x, -o.r(K_LOG2E)), o, { ...expArgs(o), poly: float32 ? POW2_2.map(fr) : POW2_2, exact: false })
  return o.div(1, o.add(e, 1))
}

/** tanh(x), as FastOps Tanh (the approximate polynomial in released binaries). */
export function tanhPrecise(x: number, float32: boolean, fused: boolean): number {
  const o = opsFor(float32 ? 32 : 64, fused)
  const m = float32 ? fr(-2 * K_LOG2E) : -2 * K_LOG2E
  const e = pow2v(o.mul(x, m), o, { ...expArgs(o), poly: float32 ? POW2_2.map(fr) : POW2_2, exact: false })
  return o.sub(o.div(2, o.add(e, 1)), 1)
}

/** log(x), as FastOps Log<true> (exact polynomial). */
export function logPrecise(x: number, float32: boolean, fused: boolean): number {
  const o = opsFor(float32 ? 32 : 64, fused)
  const f32 = float32
  return lnv(x, o, {
    one: o.r(1),
    half: o.r(0.5),
    mantMask: f32 ? MANT23 : MANT52,
    bias: f32 ? 127 : 1023,
    ciDenormConst: BigInt(f32 ? 23 + 127 : 52 + 1023) << BigInt(f32 ? 23 : 52),
    rangeThreshold: f32 ? fr(LN_RANGE_THRESHOLD) : LN_RANGE_THRESHOLD,
    ln2: f32 ? fr(LN_2) : LN_2,
    c1h: f32 ? fr(C1H) : C1H,
    c1tPlusC0t: f32 ? fr(C1T_PLUS_C0T) : C1T_PLUS_C0T,
    c1hByC0tMinusC2h: f32 ? fr(C1H_BY_C0T_MINUS_C2H) : C1H_BY_C0T_MINUS_C2H,
    // Released builds use the double-precision coefficient set for Float32 too.
    poly: f32 ? LN9.map(fr) : LN9,
    exact: true,
    negMantBits: f32 ? -23 : -52,
  })
}

/** 10^x, as ClickHouse' preciseExp10 (musl exp10) on top of exp2. */
export function exp10Precise(x: number): number {
  if (Number.isNaN(x)) return NaN
  const n = Math.trunc(x)
  const y = x - n
  if (n > 308) return Infinity
  if (n < -323) return 0
  return 2 ** (3.321928094887362 * y) * Number(`1e${n}`)
}

/** cbrt from glibc, used before 25.8. */
export function cbrtGlibc(x: number): number {
  const CBRT2 = 1.2599210498948732
  const SQR_CBRT2 = 1.5874010519681996
  const factor = [1 / SQR_CBRT2, 1 / CBRT2, 1, CBRT2, SQR_CBRT2]
  const { m: xm, e: xe } = frexp(Math.abs(x))
  if (xe === 0 && x === 0) return x + x
  const u =
    0.35489576504391984 +
    (1.508191937815849 +
      (-2.114994941673713 + (2.4469312256353444 + (-1.8346927748361308 + (0.7849323449766392 - 0.14526389938548637 * xm) * xm) * xm) * xm) * xm) *
      xm
  const t2 = u * u * u
  const ym = ((u * (t2 + 2 * xm)) / (2 * t2 + xm)) * (factor[2 + (xe % 3)] as number)
  return (x > 0 ? ym : -ym) * 2 ** Math.trunc(xe / 3)
}

/** cbrt as ClickHouse computes it: glibc's before 25.8, musl's (via Rust) from 25.8 on. */
export function cbrtPrecise(x: number, version: string): number {
  return Number.parseInt(version, 10) >= 25 ? Math.cbrt(x) : cbrtGlibc(x)
}

// glibc's erf/erfc (fdlibm), which ClickHouse uses in every version. The only external
// call is exp; Math.exp stands in for glibc's.
const TINY = 1e-300
const ERX = 0.8450629115104675
const EFX = 0.1283791670955126
const PP = [0.12837916709551256, -0.3250421072470015, -0.02848174957559851, -0.005770270296489442, -2.3763016656650163e-5]
const QQ = [0, 0.39791722395915535, 0.0650222499887673, 0.005081306281875766, 0.00013249473800432164, -3.960228278775368e-6]
const PA = [
  -0.0023621185607526594, 0.41485611868374833, -0.3722078760357013, 0.31834661990116175, -0.11089469428239668, 0.035478304325618236, -0.002166375594868791,
]
const QA = [0, 0.10642088040084423, 0.540397917702171, 0.07182865441419627, 0.12617121980876164, 0.01363708391202905, 0.011984499846799107]
const RA = [
  -0.009864944034847148, -0.6938585727071818, -10.558626225323291, -62.375332450326006, -162.39666946257347, -184.60509290671104, -81.2874355063066,
  -9.814329344169145,
]
const SA = [
  0, 19.651271667439257, 137.65775414351904, 434.56587747522923, 645.3872717332679, 429.00814002756783, 108.63500554177944, 6.570249770319282,
  -0.0604244152148581,
]
const RB = [-0.0098649429247001, -0.799283237680523, -17.757954917754752, -160.63638485582192, -637.5664433683896, -1025.0951316110772, -483.5191916086514]
const SB = [0, 30.33806074348246, 325.7925129965739, 1536.729586084437, 3199.8582195085955, 2553.0504064331644, 474.52854120695537, -22.44095244658582]

/** High word of a double as a signed 32-bit integer. */
function hi32(x: number): number {
  f64[0] = x
  return (d32[1] as number) | 0
}

/** Zero the low 32 bits of a double, as SET_LOW_WORD(z, 0). */
function lowZero(x: number): number {
  f64[0] = x
  d32[0] = 0
  return f64[0] as number
}

export function erfPrecise(x: number): number {
  const hx = hi32(x)
  const ix = hx & 0x7fffffff
  if (ix >= 0x7ff00000) {
    const i = (hx >>> 31) << 1
    return 1 - i + 1 / x
  }
  if (ix < 0x3feb0000) {
    if (ix < 0x3e300000) return ix < 0x00800000 ? 0.0625 * (16 * x + 16 * EFX * x) : x + EFX * x
    const z = x * x
    const z2 = z * z
    const z4 = z2 * z2
    const r = PP[0]! + z * PP[1]! + z2 * (PP[2]! + z * PP[3]!) + z4 * PP[4]!
    const s = 1 + z * QQ[1]! + z2 * (QQ[2]! + z * QQ[3]!) + z4 * (QQ[4]! + z * QQ[5]!)
    return x + x * (r / s)
  }
  if (ix < 0x3ff40000) {
    const s = Math.abs(x) - 1
    const s2 = s * s
    const s4 = s2 * s2
    const s6 = s4 * s2
    const P = PA[0]! + s * PA[1]! + s2 * (PA[2]! + s * PA[3]!) + s4 * (PA[4]! + s * PA[5]!) + s6 * PA[6]!
    const Q = 1 + s * QA[1]! + s2 * (QA[2]! + s * QA[3]!) + s4 * (QA[4]! + s * QA[5]!) + s6 * QA[6]!
    return hx >= 0 ? ERX + P / Q : -ERX - P / Q
  }
  if (ix >= 0x40180000) return hx >= 0 ? 1 - TINY : TINY - 1
  const ax = Math.abs(x)
  const s = 1 / (ax * ax)
  const s2 = s * s
  const s4 = s2 * s2
  const s6 = s4 * s2
  let R: number
  let S: number
  if (ix < 0x4006db6e) {
    R = RA[0]! + s * RA[1]! + s2 * (RA[2]! + s * RA[3]!) + s4 * (RA[4]! + s * RA[5]!) + s6 * (RA[6]! + s * RA[7]!)
    S = 1 + s * SA[1]! + s2 * (SA[2]! + s * SA[3]!) + s4 * (SA[4]! + s * SA[5]!) + s6 * (SA[6]! + s * SA[7]!) + s4 * s4 * SA[8]!
  } else {
    R = RB[0]! + s * RB[1]! + s2 * (RB[2]! + s * RB[3]!) + s4 * (RB[4]! + s * RB[5]!) + s6 * RB[6]!
    S = 1 + s * SB[1]! + s2 * (SB[2]! + s * SB[3]!) + s4 * (SB[4]! + s * SB[5]!) + s6 * (SB[6]! + s * SB[7]!)
  }
  const z = lowZero(ax)
  const r = Math.exp(-z * z - 0.5625) * Math.exp((z - ax) * (z + ax) + R / S)
  return hx >= 0 ? 1 - r / ax : r / ax - 1
}

export function erfcPrecise(x: number): number {
  const hx = hi32(x)
  const ix = hx & 0x7fffffff
  if (ix >= 0x7ff00000) return ((hx >>> 31) << 1) + 1 / x
  if (ix < 0x3feb0000) {
    if (ix < 0x3c700000) return 1 - x
    const z = x * x
    const z2 = z * z
    const z4 = z2 * z2
    const r = PP[0]! + z * PP[1]! + z2 * (PP[2]! + z * PP[3]!) + z4 * PP[4]!
    const s = 1 + z * QQ[1]! + z2 * (QQ[2]! + z * QQ[3]!) + z4 * (QQ[4]! + z * QQ[5]!)
    const y = r / s
    if (hx < 0x3fd00000) return 1 - (x + x * y)
    const r2 = x * y
    return 0.5 - (r2 + (x - 0.5))
  }
  if (ix < 0x3ff40000) {
    const s = Math.abs(x) - 1
    const s2 = s * s
    const s4 = s2 * s2
    const s6 = s4 * s2
    const P = PA[0]! + s * PA[1]! + s2 * (PA[2]! + s * PA[3]!) + s4 * (PA[4]! + s * PA[5]!) + s6 * PA[6]!
    const Q = 1 + s * QA[1]! + s2 * (QA[2]! + s * QA[3]!) + s4 * (QA[4]! + s * QA[5]!) + s6 * QA[6]!
    return hx >= 0 ? 1 - ERX - P / Q : 1 + (ERX + P / Q)
  }
  if (ix < 0x403c0000) {
    const ax = Math.abs(x)
    const s = 1 / (ax * ax)
    const s2 = s * s
    const s4 = s2 * s2
    const s6 = s4 * s2
    let R: number
    let S: number
    if (ix < 0x4006db6d) {
      R = RA[0]! + s * RA[1]! + s2 * (RA[2]! + s * RA[3]!) + s4 * (RA[4]! + s * RA[5]!) + s6 * (RA[6]! + s * RA[7]!)
      S = 1 + s * SA[1]! + s2 * (SA[2]! + s * SA[3]!) + s4 * (SA[4]! + s * SA[5]!) + s6 * (SA[6]! + s * SA[7]!) + s4 * s4 * SA[8]!
    } else {
      if (hx < 0 && ix >= 0x40180000) return 2 - TINY
      R = RB[0]! + s * RB[1]! + s2 * (RB[2]! + s * RB[3]!) + s4 * (RB[4]! + s * RB[5]!) + s6 * RB[6]!
      S = 1 + s * SB[1]! + s2 * (SB[2]! + s * SB[3]!) + s4 * (SB[4]! + s * SB[5]!) + s6 * (SB[6]! + s * SB[7]!)
    }
    const z = lowZero(ax)
    const r = Math.exp(-z * z - 0.5625) * Math.exp((z - ax) * (z + ax) + R / S)
    return hx > 0 ? r / ax : 2 - r / ax
  }
  return hx > 0 ? TINY * TINY : 2 - TINY
}

// musl's lgamma_r (FreeBSD e_lgamma_r), which ClickHouse bundles in every version.
const LG_PI = Math.PI
const LG_A = [
  0.07721566490153287, 0.3224670334241136, 0.06735230105312927, 0.020580808432516733, 0.007385550860814029, 0.0028905138367341563, 0.0011927076318336207,
  0.0005100697921535113, 0.00022086279071390839, 0.00010801156724758394, 2.5214456545125733e-5, 4.4864094961891516e-5,
]
const LG_TC = 1.4616321449683622
const LG_TF = -0.12148629053584961
const LG_TT = -3.638676997039505e-18
const LG_T = [
  0.48383612272381005, -0.1475877229945939, 0.06462494023913339, -0.032788541075985965, 0.01797067508118204, -0.010314224129834144, 0.006100538702462913,
  -0.0036845201678113826, 0.0022596478090061247, -0.0014034646998923284, 0.000881081882437654, -0.0005385953053567405, 0.00031563207090362595,
  -0.00031275416837512086, 0.0003355291926355191,
]
const LG_U = [-0.07721566490153287, 0.6328270640250934, 1.4549225013723477, 0.9777175279633727, 0.22896372806469245, 0.013381091853678766]
const LG_V = [0, 2.4559779371304113, 2.128489763798934, 0.7692851504566728, 0.10422264559336913, 0.003217092422824239]
const LG_S = [
  -0.07721566490153287, 0.21498241596060885, 0.325778796408931, 0.14635047265246445, 0.02664227030336386, 0.0018402845140733772, 3.194753265841009e-5,
]
const LG_R = [0, 1.3920053346762105, 0.7219355475671381, 0.17193386563280308, 0.01864591917156529, 0.0007779424963818936, 7.326684307446256e-6]
const LG_W = [
  0.4189385332046727, 0.08333333333333297, -0.0027777777772877554, 0.0007936505586430196, -0.00059518755745034, 0.0008363399189962821, -0.0016309293409657527,
]

/** sin(pi*x) with the argument reduced first; x is taken positive. */
function sinPi(x: number): number {
  x = 2 * (x * 0.5 - Math.floor(x * 0.5))
  let n = Math.trunc(x * 4)
  n = Math.trunc((n + 1) / 2)
  x -= n * 0.5
  x *= LG_PI
  switch (n) {
    case 0:
      return Math.sin(x)
    case 1:
      return Math.cos(x)
    case 2:
      return Math.sin(-x)
    case 3:
      return -Math.cos(x)
    default:
      return Math.sin(x)
  }
}

/**
 * lgamma (log |Gamma|). ClickHouse bundles musl's lgamma_r. Up to 24.8 the negative branch
 * used sin(pi*x); 25.8 switched to the reduced sin_pi and made lgamma of a negative integer
 * NaN.
 */
export function lgammaPrecise(x: number, version: string): number {
  const major = Number.parseInt(version, 10)
  if (major >= 25 && x < 0 && Number.isInteger(x)) return NaN
  const sign = x < 0
  let a = x
  f64[0] = x
  const ix = Number((u64[0] as bigint) >> 32n) & 0x7fffffff
  if (ix >= 0x7ff00000) return x * x
  if (ix < (0x3ff - 70) << 20) {
    if (sign) a = -a
    return -Math.log(a)
  }
  let nadj = 0
  if (sign) {
    a = -a
    let t = major >= 25 ? sinPi(a) : Math.sin(LG_PI * a)
    if (t === 0) return 1 / (a - a)
    if (t < 0) t = -t
    nadj = Math.log(LG_PI / (t * a))
  }
  let r: number
  if ((ix === 0x3ff00000 || ix === 0x40000000) && Number((u64[0] as bigint) & 0xffffffffn) === 0) r = 0
  else if (ix < 0x40000000) {
    let y: number
    let i: number
    if (ix <= 0x3feccccc) {
      r = -Math.log(a)
      if (ix >= 0x3fe76944) [y, i] = [1 - a, 0]
      else if (ix >= 0x3fcda661) [y, i] = [a - (LG_TC - 1), 1]
      else [y, i] = [a, 2]
    } else {
      r = 0
      if (ix >= 0x3ffbb4c3) [y, i] = [2 - a, 0]
      else if (ix >= 0x3ff3b4c4) [y, i] = [a - LG_TC, 1]
      else [y, i] = [a - 1, 2]
    }
    const z = y * y
    if (i === 0) {
      const p1 = LG_A[0]! + z * (LG_A[2]! + z * (LG_A[4]! + z * (LG_A[6]! + z * (LG_A[8]! + z * LG_A[10]!))))
      const p2 = z * (LG_A[1]! + z * (LG_A[3]! + z * (LG_A[5]! + z * (LG_A[7]! + z * (LG_A[9]! + z * LG_A[11]!)))))
      r += y * p1 + p2 - 0.5 * y
    } else if (i === 1) {
      const w = z * y
      const p1 = LG_T[0]! + w * (LG_T[3]! + w * (LG_T[6]! + w * (LG_T[9]! + w * LG_T[12]!)))
      const p2 = LG_T[1]! + w * (LG_T[4]! + w * (LG_T[7]! + w * (LG_T[10]! + w * LG_T[13]!)))
      const p3 = LG_T[2]! + w * (LG_T[5]! + w * (LG_T[8]! + w * (LG_T[11]! + w * LG_T[14]!)))
      r += LG_TF + (z * p1 - (LG_TT - w * (p2 + y * p3)))
    } else {
      const p1 = y * (LG_U[0]! + y * (LG_U[1]! + y * (LG_U[2]! + y * (LG_U[3]! + y * (LG_U[4]! + y * LG_U[5]!)))))
      const p2 = 1 + y * (LG_V[1]! + y * (LG_V[2]! + y * (LG_V[3]! + y * (LG_V[4]! + y * LG_V[5]!))))
      r += -0.5 * y + p1 / p2
    }
  } else if (ix < 0x40200000) {
    const i = Math.trunc(a)
    const y = a - i
    const p = y * (LG_S[0]! + y * (LG_S[1]! + y * (LG_S[2]! + y * (LG_S[3]! + y * (LG_S[4]! + y * (LG_S[5]! + y * LG_S[6]!))))))
    const q = 1 + y * (LG_R[1]! + y * (LG_R[2]! + y * (LG_R[3]! + y * (LG_R[4]! + y * (LG_R[5]! + y * LG_R[6]!)))))
    r = 0.5 * y + p / q
    let z = 1
    if (i >= 3) {
      for (let k = i; k >= 3; k--) z *= y + (k - 1)
      r += Math.log(z)
    }
  } else if (ix < 0x43900000) {
    const t = Math.log(a)
    const z = 1 / a
    const y = z * z
    const w = LG_W[0]! + z * (LG_W[1]! + y * (LG_W[2]! + y * (LG_W[3]! + y * (LG_W[4]! + y * (LG_W[5]! + y * LG_W[6]!)))))
    r = (a - 0.5) * (t - 1) + w
  } else r = a * (Math.log(a) - 1)
  return sign ? nadj - r : r
}
function frexp(x: number): { m: number; e: number } {
  if (x === 0 || !Number.isFinite(x)) return { m: x, e: 0 }
  f64[0] = x
  let b = u64[0] as bigint
  let e = Number((b >> 52n) & 0x7ffn)
  if (e === 0) {
    // Subnormal: scale into the normal range first.
    f64[0] = x * 2 ** 64
    b = u64[0] as bigint
    e = Number((b >> 52n) & 0x7ffn) - 64
  }
  u64[0] = (b & MANT52) | (1022n << 52n)
  return { m: f64[0] as number, e: e - 1022 }
}

// tgamma from glibc (e_gamma_r.c). Its internal lgamma_r is the bundled musl one, which
// ClickHouse's lgamma also uses; the remaining helpers are plain libm calls.
const GAMMA_COEFF = [0.08333333333333333, -0.002777777777777778, 0.0007936507936507937, -0.0005952380952380953, 0.0008417508417508417, -0.0019175269175269176]

/** Exact product hi + lo = x*y. */
function mulSplit(x: number, y: number): [number, number] {
  const hi = x * y
  return [hi, fma(x, y, -hi)]
}

/** hi + lo = a + b exactly, assuming |a| >= |b|. */
function fastTwoSum(a: number, b: number): [number, number] {
  const hi = a + b
  const e = hi - a
  return [hi, b - e]
}

function mulExpansion(h1: number, l1: number, h2: number, l2: number): [number, number] {
  const [p, l] = mulSplit(h1, h2)
  const r = h1 * l2 + h2 * l1
  const [hi, e] = fastTwoSum(p, r)
  return [hi, l - e]
}

function divExpansion(h1: number, l1: number, h2: number, l2: number): [number, number] {
  const q = h1 / h2
  const [a0, b] = mulSplit(q, h2)
  const a = h1 - a0 - b
  const lo0 = a / h2
  const r = (l1 * h2 - l2 * h1) / (h2 * h2)
  const [hi, e] = fastTwoSum(q, r)
  return fastTwoSum(hi, lo0 + e)
}

/** Product x(x+1)...(x+n-1) as R*(1+eps); x+1..x+n-1 must be exact. */
function gammaProduct(x: number, xEps: number, n: number): [number, number] {
  let ret = x
  let eps = xEps / x
  for (let i = 1; i < n; i++) {
    eps += xEps / (x + i)
    let lo: number
    ;[ret, lo] = mulSplit(ret, x + i)
    eps += lo / ret
  }
  return [ret, eps]
}

/** x*2^n without overflowing an intermediate power of two. */
function scalbn(x: number, n: number): number {
  if (n > 1023) {
    x *= 2 ** 1023
    n -= 1023
    if (n > 1023) {
      x *= 2 ** 1023
      n -= 1023
      if (n > 1023) n = 1023
    }
  } else if (n < -1022) {
    x *= 2 ** -1022
    n += 1022
    if (n < -1022) {
      x *= 2 ** -1022
      n += 1022
      if (n < -1022) n = -1022
    }
  }
  return x * 2 ** n
}

/** Gamma(x) for x > 0, as R * 2^(*exp2Adj). */
function gammaPositive(x: number): [number, number] {
  if (x < 0.5) return [Math.exp(lgammaPrecise(x + 1, '26.1')) / x, 0]
  if (x <= 1.5) return [Math.exp(lgammaPrecise(x, '26.1')), 0]
  if (x < 6.5) {
    const n = Math.ceil(x - 1.5)
    const xAdj = x - n
    const [prod, eps] = gammaProduct(xAdj, 0, n)
    return [Math.exp(lgammaPrecise(xAdj, '26.1')) * prod * (1 + eps), 0]
  }
  let eps = 0
  let xEps = 0
  let xAdj = x
  let prod = 1
  if (x < 12) {
    const n = Math.ceil(12 - x)
    xAdj = x + n
    xEps = x - (xAdj - n)
    ;[prod, eps] = gammaProduct(xAdj - n, xEps, n)
  }
  const xAdjInt = Math.round(xAdj)
  const xAdjFrac = xAdj - xAdjInt
  let { m: xAdjMant, e: xAdjLog2 } = frexp(xAdj)
  if (xAdjMant < Math.SQRT1_2) {
    xAdjLog2--
    xAdjMant *= 2
  }
  const exp2Adj = xAdjLog2 * xAdjInt
  let [h1, l1] = mulSplit(xAdjMant ** xAdj, 2 ** (xAdjLog2 * xAdjFrac))
  const [h2, l2] = mulSplit(Math.exp(-xAdj), Math.sqrt((2 * Math.PI) / xAdj))
  ;[h1, l1] = mulExpansion(h1, l1, h2, l2)
  ;[h1, l1] = divExpansion(h1, l1, prod, prod * eps)
  let expAdj = xEps * Math.log(xAdj)
  let bsum = GAMMA_COEFF[GAMMA_COEFF.length - 1]!
  const xAdj2 = xAdj * xAdj
  for (let i = 1; i <= GAMMA_COEFF.length - 1; i++) bsum = bsum / xAdj2 + GAMMA_COEFF[GAMMA_COEFF.length - 1 - i]!
  expAdj += bsum / xAdj
  l1 += h1 * Math.expm1(expAdj)
  return [h1 + l1, exp2Adj]
}

/** tgamma, as glibc's e_gamma_r.c. */
export function tgammaPrecise(x: number): number {
  if (x === 0) return 1 / x
  if (x < 0 && Number.isInteger(x)) return (x - x) / (x - x)
  if (!Number.isFinite(x)) return x + x
  if (x >= 172) return Number.MAX_VALUE * Number.MAX_VALUE
  let ret: number
  if (x > 0) {
    const [t, adj] = gammaPositive(x)
    ret = scalbn(t, adj)
  } else if (x >= -Number.EPSILON / 4) {
    ret = 1 / x
  } else {
    const tx = Math.trunc(x)
    if (x <= -184) ret = 2 ** -1022 * 2 ** -1022
    else {
      let frac = tx - x
      if (frac > 0.5) frac = 1 - frac
      const sinpix = frac <= 0.25 ? Math.sin(Math.PI * frac) : Math.cos(Math.PI * (0.5 - frac))
      const [h2, adj] = gammaPositive(-x)
      let [h1, l1] = mulSplit(sinpix, h2)
      let [h2b, l2] = mulSplit(h1, x)
      l2 += l1 * x
      h1 = Math.PI
      l1 = 1.2246467991473532e-16
      ;[h1] = divExpansion(h1, l1, h2b, l2)
      ret = -scalbn(h1, -adj)
    }
  }
  return ret
}

// LLVM libc tan, which ClickHouse 26.10 uses for its bundled libm. The constants are from
// libc/src/__support/math/range_reduction_double_common.h and _fma.h, and the polynomial
// from libc/src/__support/math/tan.h.
const TAN_SIN_K_PI_OVER_128: [number, number][] = [
  [0, 0],
  [0.024541228522912288, -9.186849012577878e-20],
  [0.049067674327418015, -6.79610372051828e-19],
  [0.07356456359966743, -2.7784941506273593e-18],
  [0.0980171403295606, -1.634582362244256e-18],
  [0.1224106751992162, 2.8354501489965335e-18],
  [0.14673047445536175, 3.726947147046568e-18],
  [0.17096188876030122, 9.19199801817591e-18],
  [0.19509032201612828, -7.991079068461731e-18],
  [0.2191012401568698, -3.6513812299150776e-19],
  [0.2429801799032639, -8.751431529719663e-18],
  [0.26671275747489837, 2.0941222578826688e-17],
  [0.2902846772544624, -1.892797870777425e-17],
  [0.31368174039889146, 1.4560447299968912e-17],
  [0.33688985339222005, -4.200094003347509e-19],
  [0.35989503653498817, -1.7601687123839282e-17],
  [0.3826834323650898, -1.0050772696461588e-17],
  [0.40524131400498986, 9.911140194289988e-18],
  [0.4275550934302821, 9.411189816295473e-18],
  [0.4496113296546066, 4.883192423203524e-18],
  [0.47139673682599764, 6.516678136069013e-18],
  [0.49289819222978404, -1.0257831676562186e-18],
  [0.5141027441932218, -4.5712707523615624e-17],
  [0.5349976198870973, -5.3683132708358134e-17],
  [0.5555702330196022, 4.709410940561677e-17],
  [0.5758081914178453, -3.7909495458942734e-17],
  [0.5956993044924334, -1.3438641936579467e-17],
  [0.6152315905806268, 2.623141776726695e-17],
  [0.6343932841636455, 1.0420901929280035e-17],
  [0.6531728429537768, 8.569564206002624e-18],
  [0.6715589548470184, -4.048903774929669e-17],
  [0.6895405447370669, -1.588932329480679e-17],
  [0.7071067811865476, -4.833646656726457e-17],
  [0.7242470829514669, 2.9198471334403004e-17],
  [0.7409511253549591, -1.4708616952297345e-17],
  [0.7572088465064846, -1.9909098777335502e-17],
  [0.773010453362737, -3.256590703364977e-17],
  [0.7883464276266062, 3.439699315405971e-17],
  [0.8032075314806449, -3.306060980481491e-17],
  [0.8175848131515837, -1.4883149812426772e-17],
  [0.8314696123025452, 1.4073856984728024e-18],
  [0.8448535652497071, -4.363136029687964e-17],
  [0.8577286100002721, -4.818344793633662e-17],
  [0.8700869911087115, -4.188851086854997e-17],
  [0.881921264348355, -1.9843248405890562e-17],
  [0.8932243011955153, -4.116123915190891e-18],
  [0.9039892931234433, -6.609754468748431e-18],
  [0.9142097557035307, -3.631618252781442e-17],
  [0.9238795325112867, 1.7645047084336677e-17],
  [0.9329927988347388, 4.2041415555384355e-17],
  [0.9415440651830208, -2.789637954769834e-17],
  [0.9495281805930367, -7.55441519280433e-18],
  [0.9569403357322088, 4.05538698618757e-17],
  [0.9637760657954398, 2.646395056122003e-17],
  [0.970031253194544, 1.8365300348428844e-17],
  [0.9757021300385286, -2.5572556081259686e-17],
  [0.9807852804032304, 1.8546939997825006e-17],
  [0.9852776423889412, 2.3155637027900207e-17],
  [0.989176509964781, -4.098730993704711e-17],
  [0.99247953459871, 3.1093055095428906e-17],
  [0.9951847266721969, -4.248691367830441e-17],
  [0.9972904566786902, 9.164769537110173e-18],
  [0.9987954562051724, -1.2291693337075465e-17],
  [0.9996988186962042, -2.985148640379975e-17],
  [1, 0],
  [0.9996988186962042, -2.985148640379975e-17],
  [0.9987954562051724, -1.2291693337075465e-17],
  [0.9972904566786902, 9.164769537110173e-18],
  [0.9951847266721969, -4.248691367830441e-17],
  [0.99247953459871, 3.1093055095428906e-17],
  [0.989176509964781, -4.098730993704711e-17],
  [0.9852776423889412, 2.3155637027900207e-17],
  [0.9807852804032304, 1.8546939997825006e-17],
  [0.9757021300385286, -2.5572556081259686e-17],
  [0.970031253194544, 1.8365300348428844e-17],
  [0.9637760657954398, 2.646395056122003e-17],
  [0.9569403357322088, 4.05538698618757e-17],
  [0.9495281805930367, -7.55441519280433e-18],
  [0.9415440651830208, -2.789637954769834e-17],
  [0.9329927988347388, 4.2041415555384355e-17],
  [0.9238795325112867, 1.7645047084336677e-17],
  [0.9142097557035307, -3.631618252781442e-17],
  [0.9039892931234433, -6.609754468748431e-18],
  [0.8932243011955153, -4.116123915190891e-18],
  [0.881921264348355, -1.9843248405890562e-17],
  [0.8700869911087115, -4.188851086854997e-17],
  [0.8577286100002721, -4.818344793633662e-17],
  [0.8448535652497071, -4.363136029687964e-17],
  [0.8314696123025452, 1.4073856984728024e-18],
  [0.8175848131515837, -1.4883149812426772e-17],
  [0.8032075314806449, -3.306060980481491e-17],
  [0.7883464276266062, 3.439699315405971e-17],
  [0.773010453362737, -3.256590703364977e-17],
  [0.7572088465064846, -1.9909098777335502e-17],
  [0.7409511253549591, -1.4708616952297345e-17],
  [0.7242470829514669, 2.9198471334403004e-17],
  [0.7071067811865476, -4.833646656726457e-17],
  [0.6895405447370669, -1.588932329480679e-17],
  [0.6715589548470184, -4.048903774929669e-17],
  [0.6531728429537768, 8.569564206002624e-18],
  [0.6343932841636455, 1.0420901929280035e-17],
  [0.6152315905806268, 2.623141776726695e-17],
  [0.5956993044924334, -1.3438641936579467e-17],
  [0.5758081914178453, -3.7909495458942734e-17],
  [0.5555702330196022, 4.709410940561677e-17],
  [0.5349976198870973, -5.3683132708358134e-17],
  [0.5141027441932218, -4.5712707523615624e-17],
  [0.49289819222978404, -1.0257831676562186e-18],
  [0.47139673682599764, 6.516678136069013e-18],
  [0.4496113296546066, 4.883192423203524e-18],
  [0.4275550934302821, 9.411189816295473e-18],
  [0.40524131400498986, 9.911140194289988e-18],
  [0.3826834323650898, -1.0050772696461588e-17],
  [0.35989503653498817, -1.7601687123839282e-17],
  [0.33688985339222005, -4.200094003347509e-19],
  [0.31368174039889146, 1.4560447299968912e-17],
  [0.2902846772544624, -1.892797870777425e-17],
  [0.26671275747489837, 2.0941222578826688e-17],
  [0.2429801799032639, -8.751431529719663e-18],
  [0.2191012401568698, -3.6513812299150776e-19],
  [0.19509032201612828, -7.991079068461731e-18],
  [0.17096188876030122, 9.19199801817591e-18],
  [0.14673047445536175, 3.726947147046568e-18],
  [0.1224106751992162, 2.8354501489965335e-18],
  [0.0980171403295606, -1.634582362244256e-18],
  [0.07356456359966743, -2.7784941506273593e-18],
  [0.049067674327418015, -6.79610372051828e-19],
  [0.024541228522912288, -9.186849012577878e-20],
  [0, 0],
  [-0.024541228522912288, 9.186849012577878e-20],
  [-0.049067674327418015, 6.79610372051828e-19],
  [-0.07356456359966743, 2.7784941506273593e-18],
  [-0.0980171403295606, 1.634582362244256e-18],
  [-0.1224106751992162, -2.8354501489965335e-18],
  [-0.14673047445536175, -3.726947147046568e-18],
  [-0.17096188876030122, -9.19199801817591e-18],
  [-0.19509032201612828, 7.991079068461731e-18],
  [-0.2191012401568698, 3.6513812299150776e-19],
  [-0.2429801799032639, 8.751431529719663e-18],
  [-0.26671275747489837, -2.0941222578826688e-17],
  [-0.2902846772544624, 1.892797870777425e-17],
  [-0.31368174039889146, -1.4560447299968912e-17],
  [-0.33688985339222005, 4.200094003347509e-19],
  [-0.35989503653498817, 1.7601687123839282e-17],
  [-0.3826834323650898, 1.0050772696461588e-17],
  [-0.40524131400498986, -9.911140194289988e-18],
  [-0.4275550934302821, -9.411189816295473e-18],
  [-0.4496113296546066, -4.883192423203524e-18],
  [-0.47139673682599764, -6.516678136069013e-18],
  [-0.49289819222978404, 1.0257831676562186e-18],
  [-0.5141027441932218, 4.5712707523615624e-17],
  [-0.5349976198870973, 5.3683132708358134e-17],
  [-0.5555702330196022, -4.709410940561677e-17],
  [-0.5758081914178453, 3.7909495458942734e-17],
  [-0.5956993044924334, 1.3438641936579467e-17],
  [-0.6152315905806268, -2.623141776726695e-17],
  [-0.6343932841636455, -1.0420901929280035e-17],
  [-0.6531728429537768, -8.569564206002624e-18],
  [-0.6715589548470184, 4.048903774929669e-17],
  [-0.6895405447370669, 1.588932329480679e-17],
  [-0.7071067811865476, 4.833646656726457e-17],
  [-0.7242470829514669, -2.9198471334403004e-17],
  [-0.7409511253549591, 1.4708616952297345e-17],
  [-0.7572088465064846, 1.9909098777335502e-17],
  [-0.773010453362737, 3.256590703364977e-17],
  [-0.7883464276266062, -3.439699315405971e-17],
  [-0.8032075314806449, 3.306060980481491e-17],
  [-0.8175848131515837, 1.4883149812426772e-17],
  [-0.8314696123025452, -1.4073856984728024e-18],
  [-0.8448535652497071, 4.363136029687964e-17],
  [-0.8577286100002721, 4.818344793633662e-17],
  [-0.8700869911087115, 4.188851086854997e-17],
  [-0.881921264348355, 1.9843248405890562e-17],
  [-0.8932243011955153, 4.116123915190891e-18],
  [-0.9039892931234433, 6.609754468748431e-18],
  [-0.9142097557035307, 3.631618252781442e-17],
  [-0.9238795325112867, -1.7645047084336677e-17],
  [-0.9329927988347388, -4.2041415555384355e-17],
  [-0.9415440651830208, 2.789637954769834e-17],
  [-0.9495281805930367, 7.55441519280433e-18],
  [-0.9569403357322088, -4.05538698618757e-17],
  [-0.9637760657954398, -2.646395056122003e-17],
  [-0.970031253194544, -1.8365300348428844e-17],
  [-0.9757021300385286, 2.5572556081259686e-17],
  [-0.9807852804032304, -1.8546939997825006e-17],
  [-0.9852776423889412, -2.3155637027900207e-17],
  [-0.989176509964781, 4.098730993704711e-17],
  [-0.99247953459871, -3.1093055095428906e-17],
  [-0.9951847266721969, 4.248691367830441e-17],
  [-0.9972904566786902, -9.164769537110173e-18],
  [-0.9987954562051724, 1.2291693337075465e-17],
  [-0.9996988186962042, 2.985148640379975e-17],
  [-1, 0],
  [-0.9996988186962042, 2.985148640379975e-17],
  [-0.9987954562051724, 1.2291693337075465e-17],
  [-0.9972904566786902, -9.164769537110173e-18],
  [-0.9951847266721969, 4.248691367830441e-17],
  [-0.99247953459871, -3.1093055095428906e-17],
  [-0.989176509964781, 4.098730993704711e-17],
  [-0.9852776423889412, -2.3155637027900207e-17],
  [-0.9807852804032304, -1.8546939997825006e-17],
  [-0.9757021300385286, 2.5572556081259686e-17],
  [-0.970031253194544, -1.8365300348428844e-17],
  [-0.9637760657954398, -2.646395056122003e-17],
  [-0.9569403357322088, -4.05538698618757e-17],
  [-0.9495281805930367, 7.55441519280433e-18],
  [-0.9415440651830208, 2.789637954769834e-17],
  [-0.9329927988347388, -4.2041415555384355e-17],
  [-0.9238795325112867, -1.7645047084336677e-17],
  [-0.9142097557035307, 3.631618252781442e-17],
  [-0.9039892931234433, 6.609754468748431e-18],
  [-0.8932243011955153, 4.116123915190891e-18],
  [-0.881921264348355, 1.9843248405890562e-17],
  [-0.8700869911087115, 4.188851086854997e-17],
  [-0.8577286100002721, 4.818344793633662e-17],
  [-0.8448535652497071, 4.363136029687964e-17],
  [-0.8314696123025452, -1.4073856984728024e-18],
  [-0.8175848131515837, 1.4883149812426772e-17],
  [-0.8032075314806449, 3.306060980481491e-17],
  [-0.7883464276266062, -3.439699315405971e-17],
  [-0.773010453362737, 3.256590703364977e-17],
  [-0.7572088465064846, 1.9909098777335502e-17],
  [-0.7409511253549591, 1.4708616952297345e-17],
  [-0.7242470829514669, -2.9198471334403004e-17],
  [-0.7071067811865476, 4.833646656726457e-17],
  [-0.6895405447370669, 1.588932329480679e-17],
  [-0.6715589548470184, 4.048903774929669e-17],
  [-0.6531728429537768, -8.569564206002624e-18],
  [-0.6343932841636455, -1.0420901929280035e-17],
  [-0.6152315905806268, -2.623141776726695e-17],
  [-0.5956993044924334, 1.3438641936579467e-17],
  [-0.5758081914178453, 3.7909495458942734e-17],
  [-0.5555702330196022, -4.709410940561677e-17],
  [-0.5349976198870973, 5.3683132708358134e-17],
  [-0.5141027441932218, 4.5712707523615624e-17],
  [-0.49289819222978404, 1.0257831676562186e-18],
  [-0.47139673682599764, -6.516678136069013e-18],
  [-0.4496113296546066, -4.883192423203524e-18],
  [-0.4275550934302821, -9.411189816295473e-18],
  [-0.40524131400498986, -9.911140194289988e-18],
  [-0.3826834323650898, 1.0050772696461588e-17],
  [-0.35989503653498817, 1.7601687123839282e-17],
  [-0.33688985339222005, 4.200094003347509e-19],
  [-0.31368174039889146, -1.4560447299968912e-17],
  [-0.2902846772544624, 1.892797870777425e-17],
  [-0.26671275747489837, -2.0941222578826688e-17],
  [-0.2429801799032639, 8.751431529719663e-18],
  [-0.2191012401568698, 3.6513812299150776e-19],
  [-0.19509032201612828, 7.991079068461731e-18],
  [-0.17096188876030122, -9.19199801817591e-18],
  [-0.14673047445536175, -3.726947147046568e-18],
  [-0.1224106751992162, -2.8354501489965335e-18],
  [-0.0980171403295606, 1.634582362244256e-18],
  [-0.07356456359966743, 2.7784941506273593e-18],
  [-0.049067674327418015, 6.79610372051828e-19],
  [-0.024541228522912288, 9.186849012577878e-20],
]
const TAN_128_OVER_PI: [number, number, number, number][] = [
  [32.00000000000014, 2.642030351030676e-15, 5.175047756616543e-31, -1.3722985865315694e-46],
  [32.00000000948637, 3.0472351252000854e-15, 4.849405004284789e-31, 3.7527343382551514e-47],
  [32.00062169899644, 1.2670707094270964e-14, -5.675134633306804e-31, 1.1317102884207171e-46],
  [40.743665431525216, -9.624297972024358e-15, -2.5038171000840656e-30, -2.9622547724501325e-46],
  [-31.14227956410241, -3.41621506273634e-15, -7.782978971163955e-31, 1.5604802682596271e-46],
  [19.566486984267456, 6.945686518727014e-15, 1.2151461705391607e-30, 8.729342377719622e-47],
  [5.291000952468028, 1.0715949794663455e-15, 3.1105039330186277e-31, 6.084005626616146e-47],
  [-0.9615790552223036, -2.1907138246478996e-16, 4.392361471658168e-32, -5.690469068686208e-48],
  [-42.04496304890179, -4.098858858448074e-15, 8.134318196456917e-31, -1.8518937501796503e-46],
  [-2.698372828111454, -3.565363076395804e-16, 1.71249534205928e-32, -1.5151698832292564e-48],
  [55.438336887722755, -3.3183056754460725e-15, 5.407401476908646e-31, -1.563071163317445e-46],
  [54.84627379827808, -1.3981894012711528e-14, 2.314456540642793e-30, -2.5140170279512226e-46],
  [37.39964395111065, -1.4939808373787285e-15, -3.732865196409636e-31, 7.986222594444654e-47],
  [-48.934020012715024, 3.2608292894282406e-15, 4.490415238339448e-31, 1.0752420564422926e-48],
  [-27.935553291598836, -1.1248952385249948e-15, -7.076328843927631e-32, 8.025001669886938e-48],
  [-0.42051822140734396, -1.0507081442234206e-16, 2.2479218187774234e-32, 1.6795458024992116e-48],
  [-39.08215815170075, -7.867211824837853e-15, 2.7613158220063374e-30, -6.318649690722102e-46],
  [-8.31662986106575, -1.574230329440634e-15, 1.1319240195483914e-31, 4.3468454342564876e-47],
  [-14.6545748050425, 2.046362145164603e-15, -2.7069818605407995e-31, 8.40081300191524e-47],
  [-18.214423265174034, 2.5535981460902506e-15, -5.722846300643855e-31, -1.4485739703466177e-46],
  [27.556893554683484, 5.582975951829844e-15, 3.5736192820791425e-31, 7.239912096047844e-47],
  [16.575999737151776, -9.643731853153146e-16, 3.687728324748394e-31, -4.780893791549012e-47],
  [-11.281226021300874, 1.6152730364810108e-15, 3.536567201538083e-31, -7.835130731023164e-47],
  [1.5714680260174578, 1.0058844041959779e-16, 2.037854088622264e-32, -2.953894352399725e-48],
  [-52.27144691987701, -1.6725565149678724e-15, -1.345701968632378e-32, 7.730387546027048e-49],
  [2.454658940324844, -7.886329026312651e-16, 2.724987417591634e-32, -3.8297791012982274e-48],
  [-27.471686871075534, 1.0326923470996166e-15, -1.333354275178893e-31, 1.9184239502236698e-47],
  [63.529217193902156, 6.435505728523106e-15, -8.471915844649358e-31, 2.9359751922339424e-46],
  [-5.221980427901393, 4.517593675490969e-16, 6.055177123704665e-32, 2.1596757312585618e-47],
  [44.290677054349146, -8.919314783356554e-15, -1.2271952810407273e-30, 5.363826954576042e-47],
  [-22.188566174942665, -1.1266416512068564e-15, -3.117900977247947e-31, 8.043519215120482e-47],
  [58.1271589574597, 4.013846697049299e-15, 1.1770443529490254e-30, -2.8406996860295852e-46],
  [13.489436079079702, 1.4309320762498848e-15, 1.5097830671192804e-32, -1.0339514141574963e-48],
  [-52.31712143253469, -1.407657122077267e-14, -1.3578660902992933e-30, 2.0193564152794614e-46],
  [-46.870202594427894, -1.0326832504567767e-14, 7.089023174242974e-31, -1.5881852417619454e-46],
  [58.40277157283697, -1.550062572938664e-15, 2.3698353769828754e-31, -1.129433046597578e-47],
  [28.037797443467127, -5.711275844343934e-15, -1.403753963091229e-31, -3.690879262445604e-47],
  [45.09325506128195, -8.68224593371412e-15, 1.6316259832009352e-30, -2.1348401171674565e-46],
  [-32.43630382661797, 2.9532847997798412e-15, 1.447323483240667e-31, 2.6000566412671284e-47],
  [-49.607581235274836, -5.368582679607611e-15, -8.434461140885705e-32, -5.812198152298478e-48],
  [-10.443834971988366, -3.0934517931785173e-15, 7.287704979949435e-31, -1.0536042876400394e-46],
  [-31.168724229762034, -4.033506754762673e-16, -9.128910432715596e-32, -2.8765172263657e-48],
  [-49.51112168471178, -1.800097736932228e-15, -1.635988339555932e-33, 2.6417053238639923e-49],
  [39.12927072855953, 7.310558016551542e-15, 6.895128892005372e-32, 1.5402091465600172e-47],
  [23.88646687801409, -2.569559851442287e-17, -8.096676192990864e-34, 1.9205592684695208e-49],
  [-16.50668246857991, 7.104966867821226e-15, 5.801644566438866e-31, -2.510895708150293e-47],
  [-53.94226085254925, -1.7569487769573088e-15, 1.3992077142143658e-31, 2.1691594060812413e-47],
  [-56.00723266799341, -7.05014410754403e-15, 1.2851358622816506e-31, -3.6983688124640617e-47],
  [37.99987038364995, 1.348597807242407e-14, -2.7680807113832867e-30, 4.833583454860071e-46],
  [-8.494537116075875, 1.3716518254273739e-15, -1.1715387550769889e-31, -3.023013976954715e-47],
  [-25.98443914847772, -5.292897159510175e-15, -6.020556616693162e-31, -7.673599783193307e-47],
  [-4.204034636144019, 9.972113856304237e-16, 1.3605327903857505e-31, 2.709108614229162e-47],
  [-59.61391433438271, 1.1735388176646568e-14, -8.959775462612314e-31, -3.7328783194974506e-48],
  [-41.48981810470502, -1.0576420230470147e-15, 7.700834995001415e-32, 2.0040209126103225e-47],
  [27.280690051545918, 6.9216783462247606e-15, 1.2648725305369551e-30, 3.3848421594739137e-46],
  [-36.69678188628791, 8.6295889380341e-15, 1.1822406459934731e-30, 3.468860663863564e-46],
  [31.70230023619463, -6.444578912663878e-16, 1.658781887700646e-31, -2.4835073157449688e-48],
  [-54.05172074869773, -5.321484536252873e-16, 9.527483680071663e-32, 1.043930206725317e-47],
  [-61.570986654644315, -1.4435856811028467e-15, 9.763974745735073e-32, 9.915649921977047e-48],
  [-44.181398769935214, 9.039497058784628e-15, -3.211737879098961e-31, -2.0129543946163366e-47],
  [15.850213526409213, -2.5266954741682667e-15, -5.869135591413594e-32, -1.8659624977523438e-47],
  [39.593666754031744, -4.6354535577840654e-15, 8.907266883940766e-32, 1.847105848775058e-47],
  [-5.455607775902553, -9.040238447201117e-17, -5.66596291344246e-33, -5.270474793754151e-50],
  [-34.71120154974642, -1.2895107233690865e-14, 1.0178017689525217e-30, 4.918779997732236e-47],
]

interface DoubleDouble {
  hi: number
  lo: number
}

/** Round to nearest integer, ties to even (the SSE4.2 vroundsd LLVM libc calls). */
function nearestInteger(x: number): number {
  const f = Math.floor(x)
  const d = x - f
  return d < 0.5 ? f : d > 0.5 ? f + 1 : f % 2 === 0 ? f : f + 1
}

/** Dekker's FastTwoSum: hi + lo ~ a + b exactly when |a| >= |b|. */
function fastTwoSumDD(a: number, b: number): DoubleDouble {
  const hi = a + b
  const t = hi - a
  return { hi, lo: b - t }
}

/** 2Sum: hi + lo ~ a + b exactly for any a, b. */
function twoSum(a: number, b: number): DoubleDouble {
  const hi = a + b
  const t1 = hi - a
  const t2 = hi - t1
  const t3 = b - t1
  const t4 = a - t2
  return { hi, lo: t3 + t4 }
}

/** a * b as hi + lo, exact (the FMA path of LLVM libc's exact_mult). */
function exactMult(a: number, b: number): DoubleDouble {
  const hi = a * b
  return { hi, lo: fma(a, b, -hi) }
}

function quickMult(a: DoubleDouble, b: DoubleDouble): DoubleDouble {
  const r = exactMult(a.hi, b.hi)
  const t1 = fma(a.hi, b.lo, r.lo)
  return { hi: r.hi, lo: fma(a.lo, b.hi, t1) }
}

/** sin(k*pi/128) as hi + lo. */
function sinKPi(k: number): DoubleDouble {
  const [hi, lo] = TAN_SIN_K_PI_OVER_128[k & 255] as [number, number]
  return { hi, lo }
}

/** The low 8 bits of (unsigned)(int64_t)kd, which is all the table index uses. */
function quadrant(kd: number): number {
  // cvttsd2si returns INT64_MIN for values outside the int64 range.
  const k64 = kd >= -(2 ** 63) && kd < 2 ** 63 ? BigInt(kd) : -(2n ** 63n)
  return Number(BigInt.asUintN(32, k64)) & 0xff
}

/** tan(x), bit-exact with LLVM libc's fast pass (ClickHouse 26.10). */
export function tanPrecise(x: number): number {
  f64[0] = x
  const bits = u64[0] as bigint
  const biased = Number((bits >> 52n) & 0x7ffn)
  if (biased === 0x7ff) return (bits & MANT52) === 0n && Number.isNaN(x) === false ? NaN : x + NaN
  let k: number
  let u: DoubleDouble
  if (biased < 1023 + 16) {
    if (biased < 1023 - 7) {
      // |x| < 2^-27: tan(x) = x + x*2^-54 to double precision.
      if (biased < 1023 - 27) {
        if (x === 0) return x + x
        return fma(x, 5.551115123125783e-17, x)
      }
      k = 0
      u = { hi: x, lo: 0 }
    } else {
      // |x| in [2^-7, 2^16): the small range reduction.
      const prodHi = x * 40.74366543152521
      const kd = nearestInteger(prodHi)
      const yHi = fma(kd, -0.024543692605220713, x)
      const uHi = fma(kd, -9.495469541099947e-13, yHi)
      const u0 = yHi - uHi
      const u1 = fma(kd, -9.495469541099947e-13, u0)
      u = { hi: uHi, lo: fma(kd, -3.159791013743673e-23, u1) }
      k = quadrant(kd)
    }
  } else {
    // |x| >= 2^16: scale x into [2^62, 2^78) and use the 1/pi table.
    const xEM62 = biased - (1023 + 62)
    const idx = (xEM62 >> 4) + 3
    u64[0] = (bits & 0x800fffffffffffffn) | (BigInt((xEM62 & 15) + 1023 + 62) << 52n)
    const xReduced = f64[0] as number
    const c = TAN_128_OVER_PI[idx] as [number, number, number, number]
    const ph = exactMult(xReduced, c[0])
    const pm = exactMult(xReduced, c[1])
    const pl = exactMult(xReduced, c[2])
    const kd = nearestInteger(ph.lo + pm.hi)
    const yHi = ph.lo - kd + pm.hi
    const yMid = fastTwoSumDD(pm.lo, pl.hi)
    const y = fastTwoSumDD(yHi, yMid.hi)
    y.lo += yMid.lo + fma(xReduced, c[3], pl.lo)
    u = quickMult(y, { hi: 0.02454369260617026, lo: 9.567553118338697e-19 })
    k = quadrant(kd)
  }
  // tan(y) with the degree-9 Taylor polynomial, as hi + lo.
  const uHiSq = u.hi * u.hi
  const p1 = fma(uHiSq, 0.021869488536155203, 0.05396825396825397)
  const p2 = fma(uHiSq, 0.13333333333333333, 0.3333333333333333)
  const q1 = fma(uHiSq, 0.6666666666666666, 1)
  const uHi3 = uHiSq * u.hi
  const uHi4 = uHiSq * uHiSq
  const p3 = fma(uHi4, p1, p2)
  const q2 = fma(uHiSq, q1, 1)
  const tanY = fastTwoSumDD(u.hi, fma(uHi3, p3, u.lo * q2))
  const msinK = sinKPi(k + 128)
  const cosK = sinKPi(k + 64)
  const cosKTanY = quickMult(tanY, cosK)
  const msinKTanY = quickMult(tanY, msinK)
  const num = twoSum(cosKTanY.hi, -msinK.hi)
  const den = twoSum(msinKTanY.hi, cosK.hi)
  num.lo += cosKTanY.lo - msinK.lo
  den.lo += msinKTanY.lo + cosK.lo
  return (num.hi + num.lo) / (den.hi + den.lo)
}
