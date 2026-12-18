// S2 spherical geometry, a port of Google's s2geometry (Apache-2.0), the
// library behind ClickHouse's s2* functions. A cell id is a 64-bit Hilbert
// position on a cube face; the recorded answers compare doubles exactly, so
// every formula below keeps the C++ operation order.
import { CHError } from '../../errors'
import { bare, isNothing, T, typeToString } from '../../types'
import type { Arg, Env, ScalarDef } from '../functions'
import { narrow, U64 } from './util'

// ---- Points ----------------------------------------------------------------

type P3 = [number, number, number]

const sub = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const add = (a: P3, b: P3): P3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const mul = (a: P3, m: number): P3 => [a[0] * m, a[1] * m, a[2] * m]
const dot = (a: P3, b: P3): number => 0 + a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: P3, b: P3): P3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm2 = (a: P3): number => dot(a, a)
const norm = (a: P3): number => Math.sqrt(norm2(a))
/** Vector::Normalize: one reciprocal multiply, as in the C++ vector library. */
const normalize = (a: P3): P3 => {
  let n = norm(a)
  if (n !== 0) n = 1 / n
  return [a[0] * n, a[1] * n, a[2] * n]
}
/** Vector::LargestAbsComponent, including its tie-breaking. */
const largestAbsComponent = (a: P3): number => {
  const t = [Math.abs(a[0]), Math.abs(a[1]), Math.abs(a[2])]
  return t[0]! > t[1]! ? (t[0]! > t[2]! ? 0 : 2) : t[1]! > t[2]! ? 1 : 2
}

/** Round half to even, like lrint (the C++ FastIntRound). */
const rint = (x: number): number => {
  const r = Math.round(x)
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r
}

// ---- LatLng ----------------------------------------------------------------

interface LL {
  lat: number
  lng: number
}
const llFromPoint = (p: P3): LL => ({
  lat: Math.atan2(p[2] + 0.0, Math.sqrt(p[0] * p[0] + p[1] * p[1])),
  lng: Math.atan2(p[1] + 0.0, p[0] + 0.0),
})
const llToPoint = (ll: LL): P3 => {
  const cosphi = Math.cos(ll.lat)
  return [Math.cos(ll.lng) * cosphi, Math.sin(ll.lng) * cosphi, Math.sin(ll.lat)]
}
const llValid = (ll: LL): boolean => Math.abs(ll.lat) <= Math.PI / 2 && Math.abs(ll.lng) <= Math.PI
const DEG = Math.PI / 180
const llDegrees = (lat: number, lng: number): LL => ({ lat: DEG * lat, lng: DEG * lng })
const degrees = (radians: number): number => (180 / Math.PI) * radians

// ---- Cube coordinates (s2coords.h, quadratic projection) -------------------

const kMaxLevel = 30
const kPosBits = 61
const kMaxSize = 1 << kMaxLevel
const kLimitIJ = 1 << kMaxLevel
const kMaxSiTi = 2 ** 31

const stToUV = (s: number): number => (s >= 0.5 ? (1 / 3) * (4 * s * s - 1) : (1 / 3) * (1 - 4 * (1 - s) * (1 - s)))
const uvToST = (u: number): number => (u >= 0 ? 0.5 * Math.sqrt(1 + 3 * u) : 1 - 0.5 * Math.sqrt(1 - 3 * u))
const stToIJ = (s: number): number => Math.max(0, Math.min(kLimitIJ - 1, rint(kLimitIJ * s - 0.5)))
const siTiToST = (si: number): number => (1 / kMaxSiTi) * si

const faceUVtoXYZ = (face: number, u: number, v: number): P3 => {
  switch (face) {
    case 0:
      return [1, u, v]
    case 1:
      return [-u, 1, v]
    case 2:
      return [-u, -v, 1]
    case 3:
      return [-1, -v, -u]
    case 4:
      return [v, -1, -u]
    default:
      return [v, u, -1]
  }
}

const validFaceXYZtoUV = (face: number, p: P3): [number, number] => {
  switch (face) {
    case 0:
      return [p[1] / p[0], p[2] / p[0]]
    case 1:
      return [-p[0] / p[1], p[2] / p[1]]
    case 2:
      return [-p[0] / p[2], -p[1] / p[2]]
    case 3:
      return [p[2] / p[0], p[1] / p[0]]
    case 4:
      return [p[2] / p[1], -p[0] / p[1]]
    default:
      return [-p[1] / p[2], -p[0] / p[2]]
  }
}

const xyzToFaceUV = (p: P3): [number, number, number] => {
  let face = largestAbsComponent(p)
  if (p[face]! < 0) face += 3
  const [u, v] = validFaceXYZtoUV(face, p)
  return [face, u, v]
}

const faceSiTiToXYZ = (face: number, si: number, ti: number): P3 => faceUVtoXYZ(face, stToUV(siTiToST(si)), stToUV(siTiToST(ti)))

// ---- Cell ids (s2cell_id.h) -------------------------------------------------

const MASK64 = (1n << 64n) - 1n
const kSwapMask = 1
const kInvertMask = 2
const kPosToIJ = [
  [0, 1, 3, 2],
  [0, 2, 3, 1],
  [3, 2, 0, 1],
  [3, 1, 0, 2],
]
const kPosToOrientation = [kSwapMask, 0, 0, kInvertMask + kSwapMask]

const kLookupBits = 4
const lookupPos = new Uint16Array(1 << (2 * kLookupBits + 2))
const lookupIj = new Uint16Array(1 << (2 * kLookupBits + 2))
const initLookupCell = (level: number, i: number, j: number, origOrientation: number, pos: number, orientation: number): void => {
  if (level === kLookupBits) {
    const ij = (i << kLookupBits) + j
    lookupPos[(ij << 2) + origOrientation] = (pos << 2) + orientation
    lookupIj[(pos << 2) + origOrientation] = (ij << 2) + orientation
    return
  }
  level++
  i <<= 1
  j <<= 1
  pos <<= 2
  const r = kPosToIJ[orientation]!
  for (let k = 0; k < 4; k++) initLookupCell(level, i + (r[k]! >> 1), j + (r[k]! & 1), origOrientation, pos + k, orientation ^ kPosToOrientation[k]!)
}
for (const o of [0, kSwapMask, kInvertMask, kSwapMask | kInvertMask]) initLookupCell(0, 0, 0, o, 0, o)

const fromFaceIJ = (face: number, i: number, j: number): bigint => {
  let n = BigInt(face) << BigInt(kPosBits - 1)
  let bits = face & kSwapMask
  for (let k = 7; k >= 0; k--) {
    const mask = (1 << kLookupBits) - 1
    bits += ((i >> (k * kLookupBits)) & mask) << (kLookupBits + 2)
    bits += ((j >> (k * kLookupBits)) & mask) << 2
    bits = lookupPos[bits]!
    n |= BigInt(bits >> 2) << BigInt(k * 2 * kLookupBits)
    bits &= kSwapMask | kInvertMask
  }
  return (n << 1n) | 1n
}

const toFaceIJ = (id: bigint): [number, number, number] => {
  let i = 0
  let j = 0
  const face = Number(id >> BigInt(kPosBits))
  let bits = face & kSwapMask
  for (let k = 7; k >= 0; k--) {
    const nbits = k === 7 ? kMaxLevel - 7 * kLookupBits : kLookupBits
    bits += Number((id >> BigInt(k * 2 * kLookupBits + 1)) & ((1n << BigInt(2 * nbits)) - 1n)) << 2
    bits = lookupIj[bits]!
    i += (bits >> (kLookupBits + 2)) << (k * kLookupBits)
    j += ((bits >> 2) & ((1 << kLookupBits) - 1)) << (k * kLookupBits)
    bits &= kSwapMask | kInvertMask
  }
  return [face, i, j]
}

const lsb = (id: bigint): bigint => id & -id
const face = (id: bigint): number => Number(id >> BigInt(kPosBits))
const isValid = (id: bigint): boolean => face(id) < 6 && (lsb(id) & 0x1555555555555555n) !== 0n
const trailingZeros = (x: bigint): number => {
  let n = 0
  while (x !== 0n && (x & 1n) === 0n) {
    x >>= 1n
    n++
  }
  return n
}
const level = (id: bigint): number => kMaxLevel - (trailingZeros(lsb(id)) >> 1)
const rangeMin = (id: bigint): bigint => id - (lsb(id) - 1n)
const rangeMax = (id: bigint): bigint => id + (lsb(id) - 1n)
const intersects = (a: bigint, b: bigint): boolean => rangeMin(b) <= rangeMax(a) && rangeMax(b) >= rangeMin(a)
const parent = (id: bigint, lvl: number): bigint => {
  const newLsb = 1n << BigInt(2 * (kMaxLevel - lvl))
  return ((id & ~(newLsb - 1n)) | newLsb) & MASK64
}

const centerSiTi = (id: bigint): [number, number, number] => {
  const [f, i, j] = toFaceIJ(id)
  const isLeaf = (id & 1n) === 1n
  const delta = isLeaf ? 1 : (i ^ Number((id >> 2n) & 1n)) & 1 ? 2 : 0
  return [f, 2 * i + delta, 2 * j + delta]
}
const toPointRaw = (id: bigint): P3 => {
  const [f, si, ti] = centerSiTi(id)
  return faceSiTiToXYZ(f, si, ti)
}
const toPoint = (id: bigint): P3 => normalize(toPointRaw(id))
const toLatLng = (id: bigint): LL => llFromPoint(toPointRaw(id))

const fromPoint = (p: P3): bigint => {
  const [f, u, v] = xyzToFaceUV(p)
  return fromFaceIJ(f, stToIJ(uvToST(u)), stToIJ(uvToST(v)))
}
const fromLatLng = (ll: LL): bigint => fromPoint(llToPoint(ll))

const fromFaceIJWrap = (faceIn: number, iIn: number, jIn: number): bigint => {
  // Leaf cell coordinates just beyond the face edge, clamped so the reprojection
  // cannot land in the wrong leaf cell.
  const i = Math.max(-1, Math.min(kMaxSize, iIn))
  const j = Math.max(-1, Math.min(kMaxSize, jIn))
  const kScale = 1 / kMaxSize
  const kLimit = 1 + Number.EPSILON
  const u0 = Math.max(-kLimit, Math.min(kLimit, kScale * (2 * (i - kMaxSize / 2) + 1)))
  const v0 = Math.max(-kLimit, Math.min(kLimit, kScale * (2 * (j - kMaxSize / 2) + 1)))
  const [f, u, v] = xyzToFaceUV(faceUVtoXYZ(faceIn, u0, v0))
  return fromFaceIJ(f, stToIJ(0.5 * (u + 1)), stToIJ(0.5 * (v + 1)))
}
const fromFaceIJSame = (f: number, i: number, j: number, same: boolean): bigint => (same ? fromFaceIJ(f, i, j) : fromFaceIJWrap(f, i, j))

const edgeNeighbors = (id: bigint): bigint[] => {
  const lvl = level(id)
  const size = 1 << (kMaxLevel - lvl)
  const [f, i, j] = toFaceIJ(id)
  // Edges 0, 1, 2, 3 are down, right, up, left.
  return [
    parent(fromFaceIJSame(f, i, j - size, j - size >= 0), lvl),
    parent(fromFaceIJSame(f, i + size, j, i + size < kMaxSize), lvl),
    parent(fromFaceIJSame(f, i, j + size, j + size < kMaxSize), lvl),
    parent(fromFaceIJSame(f, i - size, j, i - size >= 0), lvl),
  ]
}

// ---- Angles (s1angle, s1chord_angle) ----------------------------------------

interface Chord {
  length2: number
}
const chordFromAngle = (radians: number): Chord => {
  if (radians < 0) return { length2: -1 }
  if (radians === Number.POSITIVE_INFINITY) return { length2: Number.POSITIVE_INFINITY }
  const length = 2 * Math.sin(0.5 * Math.min(Math.PI, radians))
  return { length2: length * length }
}
const chordBetween = (x: P3, y: P3): Chord => ({ length2: Math.min(4, norm2(sub(x, y))) })
type Asin = (x: number) => number
const chordToAngle = (c: Chord, asin: Asin = Math.asin): number => {
  if (c.length2 < 0) return -1
  if (c.length2 === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY
  return 2 * asin(0.5 * Math.sqrt(c.length2))
}
const angleBetween = (x: P3, y: P3): number => Math.atan2(norm(cross(x, y)), dot(x, y))

// ---- Exact fused multiply-add ----------------------------------------------
// JavaScript has no FMA. The 26.x binary's asin (LLVM libc's fast polynomial)
// is compiled with FMA, so reproduce each fused step exactly with integers.
const f64View = new DataView(new ArrayBuffer(8))
const decompose = (x: number): [bigint, number] => {
  f64View.setFloat64(0, x)
  const hi = f64View.getUint32(0)
  const lo = f64View.getUint32(4)
  const exp = (hi >>> 20) & 0x7ff
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo)
  if (exp !== 0) mant |= 1n << 52n
  return [hi >>> 31 ? -mant : mant, exp === 0 ? -1074 : exp - 1075]
}
/** m * 2^e rounded to the nearest double (ties to even). */
const roundToDouble = (n: bigint, e: number): number => {
  if (n === 0n) return 0
  const neg = n < 0n
  let m = neg ? -n : n
  let shift = m.toString(2).length - 53
  if (shift > 0) {
    let q = m >> BigInt(shift)
    const r = m & ((1n << BigInt(shift)) - 1n)
    const half = 1n << BigInt(shift - 1)
    if (r > half || (r === half && (q & 1n) === 1n)) q += 1n
    if (q === 1n << 53n) {
      q >>= 1n
      shift += 1
    }
    m = q
  } else shift = 0
  const v = Number(m) * 2 ** (e + shift)
  return neg ? -v : v
}
/** a * b + c with a single rounding, as the hardware FMA does. */
const fma = (a: number, b: number, c: number): number => {
  const [ma, ea] = decompose(a)
  const [mb, eb] = decompose(b)
  const [mc, ec] = decompose(c)
  const pe = ea + eb
  const e = Math.min(pe, ec)
  return roundToDouble(((ma * mb) << BigInt(pe - e)) + (mc << BigInt(ec - e)), e)
}

/** LLVM libc's fast asin polynomial (ASIN_COEFFS), as the 26.x binary evaluates it. */
const ASIN_COEFFS = [
  1.0, 0.16666666666684057, 0.07499999996087349, 0.04464286021566353, 0.030381824085445538, 0.022374891916650343, 0.017313925288091232, 0.014323689262483102,
  0.009374920907974909, 0.018270868566586534, -0.011731504999346118, 0.0315405398056207,
]
const asinEval = (u: number): number => {
  const u2 = u * u
  const c0 = fma(u, ASIN_COEFFS[1]!, ASIN_COEFFS[0]!)
  const c1 = fma(u, ASIN_COEFFS[3]!, ASIN_COEFFS[2]!)
  const c2 = fma(u, ASIN_COEFFS[5]!, ASIN_COEFFS[4]!)
  const c3 = fma(u, ASIN_COEFFS[7]!, ASIN_COEFFS[6]!)
  const c4 = fma(u, ASIN_COEFFS[9]!, ASIN_COEFFS[8]!)
  const c5 = fma(u, ASIN_COEFFS[11]!, ASIN_COEFFS[10]!)
  const u4 = u2 * u2
  const d0 = fma(u2, c1, c0)
  const d1 = fma(u2, c3, c2)
  const d2 = fma(u2, c5, c4)
  return fma(u4, fma(u4, d2, d1), d0)
}
const PI_OVER_TWO_HI = 1.5707963267948966
const PI_OVER_TWO_LO = 6.123233995736766e-17
const asinFast = (x: number): number => {
  // The sign of the bit pattern, so -0.0 counts as negative like FPBits::is_neg.
  const sign = x < 0 || Object.is(x, -0) ? -1 : 1
  const ax = Math.abs(x)
  if (ax < 0.5) {
    if (ax < 2 ** -26) return x
    return x * asinEval(x * x)
  }
  if (ax >= 1) {
    if (ax === 1) return fma(sign, PI_OVER_TWO_HI, sign * PI_OVER_TWO_LO)
    return Number.NaN
  }
  const u = fma(ax, -0.5, 0.5)
  const vHi = Math.sqrt(u)
  return sign * fma(-2 * vHi, asinEval(u), PI_OVER_TWO_HI)
}

// ---- Caps (s2cap) ----------------------------------------------------------

interface Cap {
  center: P3
  radius: Chord
}
const capFrom = (center: P3, radiansIn: number): Cap => {
  const radians = Math.min(radiansIn, Math.PI)
  return { center, radius: chordFromAngle(radians) }
}
const capFull = (c: Cap): boolean => c.radius.length2 === 4
const capEmpty = (c: Cap): boolean => c.radius.length2 < 0
const capRadius = (c: Cap, asin: Asin = Math.asin): number => chordToAngle(c.radius, asin)
const capContainsPoint = (c: Cap, p: P3): boolean => c.radius.length2 >= chordBetween(c.center, p).length2

/** S2::GetPointOnLine with an S1Angle: robust tangent, then rotate along it. */
const getPointOnLine = (a: P3, b: P3, radians: number): P3 => {
  // RobustCrossProd's double path: (a - b) x (a + b), which stays accurate
  // even when a and b are nearly equal.
  const dir = normalize(cross(normalize(cross(sub(a, b), add(a, b))), a))
  return normalize(add(mul(a, Math.cos(radians)), mul(dir, Math.sin(radians))))
}
const capUnion = (c1: Cap, c2: Cap, asin: Asin = Math.asin): Cap => {
  if (c1.radius.length2 < c2.radius.length2) return capUnion(c2, c1, asin)
  if (capFull(c1) || capEmpty(c2)) return c1
  const r1 = capRadius(c1, asin)
  const r2 = capRadius(c2, asin)
  const distance = angleBetween(c1.center, c2.center)
  if (r1 >= distance + r2) return c1
  const resultRadius = 0.5 * (distance + r1 + r2)
  const resultCenter = getPointOnLine(c1.center, c2.center, 0.5 * (distance - r1 + r2))
  return capFrom(resultCenter, resultRadius)
}

// ---- LatLng rectangles (r1interval, s1interval, s2latlng_rect) --------------

interface R1 {
  lo: number
  hi: number
}
const r1Empty = (): R1 => ({ lo: 1, hi: 0 })
const r1IsEmpty = (r: R1): boolean => r.lo > r.hi
const r1AddPoint = (r: R1, p: number): void => {
  if (r1IsEmpty(r)) {
    r.lo = p
    r.hi = p
  } else if (p < r.lo) r.lo = p
  else if (p > r.hi) r.hi = p
}
const r1Union = (x: R1, y: R1): R1 => (r1IsEmpty(x) ? y : r1IsEmpty(y) ? x : { lo: Math.min(x.lo, y.lo), hi: Math.max(x.hi, y.hi) })
const r1Intersection = (x: R1, y: R1): R1 => ({ lo: Math.max(x.lo, y.lo), hi: Math.min(x.hi, y.hi) })

interface S1 {
  lo: number
  hi: number
}
const s1Make = (lo: number, hi: number): S1 => {
  if (lo === -Math.PI && hi !== Math.PI) lo = Math.PI
  if (hi === -Math.PI && lo !== Math.PI) hi = Math.PI
  return { lo, hi }
}
const s1Empty = (): S1 => ({ lo: Math.PI, hi: -Math.PI })
const s1IsEmpty = (s: S1): boolean => s.lo === Math.PI && s.hi === -Math.PI
const s1IsInverted = (s: S1): boolean => s.lo > s.hi
const s1FastContains = (s: S1, p: number): boolean => (s1IsInverted(s) ? (p >= s.lo || p <= s.hi) && !s1IsEmpty(s) : p >= s.lo && p <= s.hi)
const s1Contains = (s: S1, p: number): boolean => s1FastContains(s, p === -Math.PI ? Math.PI : p)
const s1ContainsInterval = (s: S1, y: S1): boolean => {
  if (s1IsInverted(s)) {
    if (s1IsInverted(y)) return y.lo >= s.lo && y.hi <= s.hi
    return (y.lo >= s.lo || y.hi <= s.hi) && !s1IsEmpty(s)
  }
  if (s1IsInverted(y)) return (s.lo === -Math.PI && s.hi === Math.PI) || s1IsEmpty(y)
  return y.lo >= s.lo && y.hi <= s.hi
}
const s1Length = (s: S1): number => {
  let length = s.hi - s.lo
  if (length >= 0) return length
  length += 2 * Math.PI
  return length > 0 ? length : -1
}
const positiveDistance = (a: number, b: number): number => {
  const d = b - a
  return d >= 0 ? d : b + Math.PI - (a - Math.PI)
}
const s1AddPoint = (s: S1, pIn: number): void => {
  const p = pIn === -Math.PI ? Math.PI : pIn
  if (s1FastContains(s, p)) return
  if (s1IsEmpty(s)) {
    s.hi = p
    s.lo = p
  } else {
    const dlo = positiveDistance(p, s.lo)
    const dhi = positiveDistance(s.hi, p)
    if (dlo < dhi) s.lo = p
    else s.hi = p
  }
}
const s1Union = (s: S1, y: S1): S1 => {
  if (s1IsEmpty(y)) return s
  if (s1FastContains(s, y.lo)) {
    if (s1FastContains(s, y.hi)) return s1ContainsInterval(s, y) ? s : { lo: -Math.PI, hi: Math.PI }
    return { lo: s.lo, hi: y.hi }
  }
  if (s1FastContains(s, y.hi)) return { lo: y.lo, hi: s.hi }
  if (s1IsEmpty(s) || s1FastContains(y, s.lo)) return y
  const dlo = positiveDistance(y.hi, s.lo)
  const dhi = positiveDistance(s.hi, y.lo)
  return dlo < dhi ? { lo: y.lo, hi: s.hi } : { lo: s.lo, hi: y.hi }
}
const s1Intersection = (s: S1, y: S1): S1 => {
  if (s1IsEmpty(y)) return s1Empty()
  if (s1FastContains(s, y.lo)) {
    if (s1FastContains(s, y.hi)) return s1Length(y) < s1Length(s) ? y : s
    return { lo: y.lo, hi: s.hi }
  }
  if (s1FastContains(s, y.hi)) return { lo: s.lo, hi: y.hi }
  if (s1FastContains(y, s.lo)) return s
  return s1Empty()
}

interface Rect {
  lat: R1
  lng: S1
}
const rectFrom = (lo: LL, hi: LL): Rect => ({ lat: { lo: lo.lat, hi: hi.lat }, lng: s1Make(lo.lng, hi.lng) })
const rectEmpty = (): Rect => ({ lat: r1Empty(), lng: s1Empty() })
const rectIsValid = (r: Rect): boolean =>
  Math.abs(r.lat.lo) <= Math.PI / 2 &&
  Math.abs(r.lat.hi) <= Math.PI / 2 &&
  Math.abs(r.lng.lo) <= Math.PI &&
  Math.abs(r.lng.hi) <= Math.PI &&
  !(r.lng.lo === -Math.PI && r.lng.hi !== Math.PI) &&
  !(r.lng.hi === -Math.PI && r.lng.lo !== Math.PI) &&
  r1IsEmpty(r.lat) === s1IsEmpty(r.lng)
const rectLo = (r: Rect): LL => ({ lat: r.lat.lo, lng: r.lng.lo })
const rectHi = (r: Rect): LL => ({ lat: r.lat.hi, lng: r.lng.hi })
const rectAddPoint = (r: Rect, p: P3): void => {
  const ll = llFromPoint(p)
  r1AddPoint(r.lat, ll.lat)
  s1AddPoint(r.lng, ll.lng)
}
const rectContains = (r: Rect, ll: LL): boolean => r.lat.lo <= ll.lat && ll.lat <= r.lat.hi && s1Contains(r.lng, ll.lng)
const rectUnion = (x: Rect, y: Rect): Rect => ({ lat: r1Union(x.lat, y.lat), lng: s1Union(x.lng, y.lng) })
const rectIntersection = (x: Rect, y: Rect): Rect => {
  const lat = r1Intersection(x.lat, y.lat)
  const lng = s1Intersection(x.lng, y.lng)
  if (r1IsEmpty(lat) || s1IsEmpty(lng)) return rectEmpty()
  return { lat, lng }
}

// ---- Function plumbing -----------------------------------------------------

const u64 = (x: unknown): bigint => (typeof x === 'bigint' ? x : BigInt(x as number))
const out64 = (x: bigint): number | bigint => narrow(x)
const outPoint = (p: P3): [number, number] => {
  const ll = llFromPoint(p)
  return [degrees(ll.lng), degrees(ll.lat)]
}

const major = (env: Env | undefined): number => Number.parseInt(env?.version ?? '0', 10)

const needArgs = (name: string, n: number) => (a: Arg[]) => {
  if (a.length !== n) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
}
const argU64 = (name: string, a: Arg[], i: number): void => {
  const t = bare(a[i]!.type)
  if (!isNothing(t) && t.base !== 'UInt64')
    throw new CHError(43, `Illegal type ${typeToString(a[i]!.type)} of argument #${i + 1} of function ${name}. Must be UInt64`)
}
const argF64 = (name: string, a: Arg[], i: number): void => {
  const t = bare(a[i]!.type)
  if (!isNothing(t) && t.base !== 'Float64')
    throw new CHError(43, `Illegal type ${typeToString(a[i]!.type)} of argument #${i + 1} of function ${name}. Must be Float64`)
}
const cell = (name: string, id: bigint, which = ''): bigint => {
  if (!isValid(id)) throw new CHError(36, `${which}Cell${which ? ` (id ${id})` : 'Id'} is not valid in function ${name}`)
  return id
}
const finiteRadius = (name: string, r: number): number => {
  if (Number.isNaN(r)) throw new CHError(43, `Radius of the cap must not be nan in function ${name}`)
  if (!Number.isFinite(r)) throw new CHError(43, `Radius of the cap must not be infinite in function ${name}`)
  return r
}

const S2_TO_GEO: ScalarDef = {
  args: [1, 1],
  ret: (a) => {
    needArgs('s2ToGeo', 1)(a)
    argU64('s2ToGeo', a, 0)
    return T('Tuple(Float64, Float64)')
  },
  run: (v) => outPoint(toPoint(cell('s2ToGeo', u64(v[0])))),
}

const S2_GET_NEIGHBORS: ScalarDef = {
  args: [1, 1],
  ret: (a) => {
    needArgs('s2GetNeighbors', 1)(a)
    argU64('s2GetNeighbors', a, 0)
    return T('Array(UInt64)')
  },
  run: (v) => edgeNeighbors(cell('s2GetNeighbors', u64(v[0]))).map(out64),
}

const S2_CELLS_INTERSECT: ScalarDef = {
  args: [2, 2],
  ret: (a) => {
    needArgs('s2CellsIntersect', 2)(a)
    argU64('s2CellsIntersect', a, 0)
    argU64('s2CellsIntersect', a, 1)
    return T('UInt8')
  },
  run: (v) => (intersects(cell('s2CellsIntersect', u64(v[0]), 'First '), cell('s2CellsIntersect', u64(v[1]), 'Second ')) ? 1 : 0),
}

const S2_CAP_CONTAINS: ScalarDef = {
  args: [3, 3],
  ret: (a) => {
    needArgs('s2CapContains', 3)(a)
    argU64('s2CapContains', a, 0)
    argF64('s2CapContains', a, 1)
    argU64('s2CapContains', a, 2)
    return T('UInt8')
  },
  run: (v) => {
    const r = finiteRadius('s2CapContains', v[1] as number)
    const center = cell('s2CapContains', u64(v[0]), 'Center ')
    const point = cell('s2CapContains', u64(v[2]), 'Point ')
    return capContainsPoint(capFrom(toPoint(center), DEG * r), toPoint(point)) ? 1 : 0
  },
}

const S2_CAP_UNION: ScalarDef = {
  args: [4, 4],
  ret: (a) => {
    needArgs('s2CapUnion', 4)(a)
    argU64('s2CapUnion', a, 0)
    argF64('s2CapUnion', a, 1)
    argU64('s2CapUnion', a, 2)
    argF64('s2CapUnion', a, 3)
    return T('Tuple(UInt64, Float64)')
  },
  run: (v, _a, _r, env) => {
    const r1 = finiteRadius('s2CapUnion', v[1] as number)
    const r2 = finiteRadius('s2CapUnion', v[3] as number)
    const c1 = cell('s2CapUnion', u64(v[0]), 'Center ')
    const c2 = cell('s2CapUnion', u64(v[2]), 'Center ')
    // 26.x links LLVM libc's fast asin, whose FMA rounding differs from libm's.
    const asin = major(env) >= 26 ? asinFast : Math.asin
    const u = capUnion(capFrom(toPoint(c1), DEG * r1), capFrom(toPoint(c2), DEG * r2), asin)
    return [out64(fromPoint(u.center)), degrees(capRadius(u, asin))]
  },
}

const S2_RECT_ADD: ScalarDef = {
  args: [3, 3],
  ret: (a) => {
    needArgs('s2RectAdd', 3)(a)
    for (let i = 0; i < 3; i++) argU64('s2RectAdd', a, i)
    return T('Tuple(UInt64, UInt64)')
  },
  run: (v) => {
    const rect = rectFrom(toLatLng(u64(v[0])), toLatLng(u64(v[1])))
    const point = u64(v[2])
    if (!isValid(point)) throw new CHError(36, `Point is invalid in function s2RectAdd`)
    if (!rectIsValid(rect)) throw new CHError(36, `Rectangle is invalid in function s2RectAdd`)
    rectAddPoint(rect, toPoint(point))
    return [out64(fromLatLng(rectLo(rect))), out64(fromLatLng(rectHi(rect)))]
  },
}

const S2_RECT_CONTAINS: ScalarDef = {
  args: [3, 3],
  ret: (a) => {
    needArgs('s2RectContains', 3)(a)
    for (let i = 0; i < 3; i++) argU64('s2RectContains', a, i)
    return T('UInt8')
  },
  run: (v) => {
    const rect = rectFrom(toLatLng(u64(v[0])), toLatLng(u64(v[1])))
    const point = u64(v[2])
    if (!isValid(point)) throw new CHError(36, `Point is invalid in function s2RectContains`)
    if (!rectIsValid(rect)) throw new CHError(36, `Rectangle is invalid in function s2RectContains`)
    return rectContains(rect, llFromPoint(toPoint(point))) ? 1 : 0
  },
}

const rectBinary = (name: string, op: (x: Rect, y: Rect) => Rect): ScalarDef => ({
  args: [4, 4],
  ret: (a) => {
    needArgs(name, 4)(a)
    for (let i = 0; i < 4; i++) argU64(name, a, i)
    return T('Tuple(UInt64, UInt64)')
  },
  run: (v) => {
    const x = rectFrom(toLatLng(u64(v[0])), toLatLng(u64(v[1])))
    const y = rectFrom(toLatLng(u64(v[2])), toLatLng(u64(v[3])))
    if (!rectIsValid(x) || !rectIsValid(y)) throw new CHError(36, `Rectangle is invalid in function ${name}`)
    const r = op(x, y)
    return [out64(fromLatLng(rectLo(r))), out64(fromLatLng(rectHi(r)))]
  },
})

export const S2_FUNCTIONS: Record<string, ScalarDef> = {
  geoToS2: {
    args: [2, 2],
    ret: (a) => {
      needArgs('geoToS2', 2)(a)
      argF64('geoToS2', a, 0)
      argF64('geoToS2', a, 1)
      return U64
    },
    run: (v, _a, _r, env) => {
      const lon = v[0] as number
      const lat = v[1] as number
      if (Number.isNaN(lon)) throw new CHError(43, 'Illegal argument for longitude in function geoToS2. It must not be NaN')
      if (!Number.isFinite(lon)) throw new CHError(43, 'Illegal argument for longitude in function geoToS2. It must not be infinite')
      if (Number.isNaN(lat)) throw new CHError(43, 'Illegal argument for latitude in function geoToS2. It must not be NaN')
      if (!Number.isFinite(lat)) throw new CHError(43, 'Illegal argument for latitude in function geoToS2. It must not be infinite')
      const ll = llDegrees(lat, lon)
      // The validity check arrived in 24.1; 23.3 projects the angle anyway.
      if (major(env) >= 24 && !llValid(ll)) throw new CHError(36, `Point (${lon}, ${lat}) is invalid in function geoToS2`)
      return out64(fromLatLng(ll))
    },
  },
  s2ToGeo: S2_TO_GEO,
  s2GetNeighbors: S2_GET_NEIGHBORS,
  s2CellsIntersect: S2_CELLS_INTERSECT,
  s2CapContains: S2_CAP_CONTAINS,
  s2CapUnion: S2_CAP_UNION,
  s2RectAdd: S2_RECT_ADD,
  s2RectContains: S2_RECT_CONTAINS,
  s2RectUnion: rectBinary('s2RectUnion', rectUnion),
  s2RectIntersection: rectBinary('s2RectIntersection', rectIntersection),
}
