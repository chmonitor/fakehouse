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
