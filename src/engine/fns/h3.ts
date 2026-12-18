// H3 geospatial indexing, a port of Uber's H3 (Apache-2.0) used by ClickHouse.
// The bit layout of an index, the IJK coordinate arithmetic and the tables in
// h3-tables.ts come from the same library, so indexes match the real server.
import { CHError } from '../../errors'
import {
  H3_BASE_CELL_DATA,
  H3_BASE_CELL_NEIGHBOR_ROTS,
  H3_BASE_CELL_NEIGHBORS,
  H3_DIRECTIONS,
  H3_FACE_AXES_AZ_RADS_CII,
  H3_FACE_CENTER_GEO,
  H3_FACE_IJK_BASE_CELLS,
  H3_FACE_NEIGHBORS,
  H3_MAX_DIM_BY_CII_RES,
  H3_NEW_ADJUSTMENT_II,
  H3_NEW_ADJUSTMENT_III,
  H3_NEW_DIGIT_II,
  H3_NEW_DIGIT_III,
  H3_UNIT_SCALE_BY_CII_RES,
  H3_UNIT_VECS,
} from './h3-tables'

// ---- Index bit layout -------------------------------------------------------

const CELL_MODE = 1n
const EDGE_MODE = 2n
const H3_INIT = 35184372088831n // (1 << 45) - 1: 15 digits

const MODE_MASK = 15n << 59n
const RESERVED_MASK = 7n << 56n
const RES_MASK = 15n << 52n
const BC_MASK = 127n << 45n

export const getMode = (h: bigint) => Number((h & MODE_MASK) >> 59n)
const getRes = (h: bigint) => Number((h & RES_MASK) >> 52n)
const getBaseCell = (h: bigint) => Number((h & BC_MASK) >> 45n)
const digitShift = (r: number) => BigInt(3 * (15 - r))
const getDigit = (h: bigint, r: number) => Number((h >> digitShift(r)) & 7n)
const setDigit = (h: bigint, r: number, d: number) => (h & ~(7n << digitShift(r))) | (BigInt(d) << digitShift(r))
const setRes = (h: bigint, r: number) => (h & ~RES_MASK) | (BigInt(r) << 52n)
const setBaseCell = (h: bigint, b: number) => (h & ~BC_MASK) | (BigInt(b) << 45n)
const makeCell = (baseCell: number, res: number, digits: number[]) => {
  let h = (CELL_MODE << 59n) | (BigInt(res) << 52n) | (BigInt(baseCell) << 45n) | H3_INIT
  for (let i = 0; i < digits.length; i++) h = setDigit(h, i + 1, digits[i] as number)
  return h
}

const isBaseCellPentagon = (b: number) => H3_BASE_CELL_DATA[b * 7 + 4] === 1
const baseCellFace = (b: number) => H3_BASE_CELL_DATA[b * 7] as number
const baseCellHomeIjk = (b: number): IJK => [
  H3_BASE_CELL_DATA[b * 7 + 1] as number,
  H3_BASE_CELL_DATA[b * 7 + 2] as number,
  H3_BASE_CELL_DATA[b * 7 + 3] as number,
]
const isPolarPentagon = (b: number) => b === 4 || b === 117

const isPentagon = (h: bigint) => {
  const b = getBaseCell(h)
  if (!isBaseCellPentagon(b)) return false
  if (getRes(h) === 0) return true
  for (let r = 1; r <= getRes(h); r++) {
    const d = getDigit(h, r)
    if (d !== 0 && d !== 1) return false
  }
  return true
}

const leadingNonZeroDigit = (h: bigint) => {
  for (let r = 1; r <= getRes(h); r++) {
    const d = getDigit(h, r)
    if (d !== 0) return d
  }
  return 0
}

const isValidCell = (h: bigint) => {
  if (getMode(h) !== 1) return false
  if ((h & RESERVED_MASK) !== 0n) return false
  const b = getBaseCell(h)
  if (b >= 122) return false
  const r = getRes(h)
  for (let i = 1; i <= 15; i++) {
    const d = getDigit(h, i)
    if (i <= r) {
      if (isBaseCellPentagon(b) && i === 1 && d === 1) return false
      if (d > 6) return false
    } else if (d !== 7) return false
  }
  return true
}

// ---- CoordIJK ---------------------------------------------------------------

type IJK = [number, number, number]

const ijkNormalize = (c: IJK): IJK => {
  if (c[0] < 0) {
    c[1] -= c[0]
    c[2] -= c[0]
    c[0] = 0
  }
  if (c[1] < 0) {
    c[0] -= c[1]
    c[2] -= c[1]
    c[1] = 0
  }
  if (c[2] < 0) {
    c[0] -= c[2]
    c[1] -= c[2]
    c[2] = 0
  }
  const min = Math.min(c[0], c[1], c[2])
  if (min > 0) {
    c[0] -= min
    c[1] -= min
    c[2] -= min
  }
  return c
}
const ijkAdd = (a: IJK, b: IJK): IJK => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const ijkSub = (a: IJK, b: IJK): IJK => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
// UNIT_VECS is indexed by digit: 0 is the center, 1..6 the six directions.
const unitVec = (d: number): IJK => [H3_UNIT_VECS[d * 3] as number, H3_UNIT_VECS[d * 3 + 1] as number, H3_UNIT_VECS[d * 3 + 2] as number]
const neighbor = (c: IJK, d: number): IJK => ijkNormalize(ijkAdd(c, unitVec(d)))
const unitIjkToDigit = (c: IJK) => {
  ijkNormalize(c)
  for (let d = 0; d <= 6; d++) {
    const u = d === 0 ? ([0, 0, 0] as IJK) : unitVec(d)
    if (c[0] === u[0] && c[1] === u[1] && c[2] === u[2]) return d
  }
  return 0
}

/** Rotate 60 degrees counter-clockwise: I->IJ, IJ->J, J->JK, JK->K, K->IK, IK->I. */
const rotate60ccw = (c: IJK): IJK => ijkNormalize([c[0] + c[2], c[0] + c[1], c[1] + c[2]])
const rotate60cw = (c: IJK): IJK => ijkNormalize([c[0] + c[1], c[1] + c[2], c[2] + c[0]])

const downAp7 = (c: IJK): IJK => ijkNormalize([3 * c[0] + c[1], 3 * c[1] + c[2], 3 * c[2] + c[0]])
const downAp7r = (c: IJK): IJK => ijkNormalize([3 * c[0] + c[2], c[0] + 3 * c[1], c[1] + 3 * c[2]])
const upAp7 = (c: IJK): IJK => {
  const i = c[0] - c[2]
  const j = c[1] - c[2]
  return ijkNormalize([Math.round((3 * i - j) / 7), Math.round((i + 2 * j) / 7), 0])
}
const upAp7r = (c: IJK): IJK => {
  const i = c[0] - c[2]
  const j = c[1] - c[2]
  return ijkNormalize([Math.round((2 * i + j) / 7), Math.round((3 * j - i) / 7), 0])
}

const digitRotate60ccw = (d: number) => {
  switch (d) {
    case 1:
      return 5
    case 5:
      return 4
    case 4:
      return 6
    case 6:
      return 2
    case 2:
      return 3
    case 3:
      return 1
    default:
      return d
  }
}
const digitRotate60cw = (d: number) => {
  switch (d) {
    case 5:
      return 1
    case 4:
      return 5
    case 6:
      return 4
    case 2:
      return 6
    case 3:
      return 2
    case 1:
      return 3
    default:
      return d
  }
}

const rotateIndex60ccw = (h: bigint) => {
  let out = h
  for (let r = 1; r <= getRes(h); r++) out = setDigit(out, r, digitRotate60ccw(getDigit(out, r)))
  return out
}
const rotateIndex60cw = (h: bigint) => {
  let out = h
  for (let r = 1; r <= getRes(h); r++) out = setDigit(out, r, digitRotate60cw(getDigit(out, r)))
  return out
}

const rotatePent60ccw = (h: bigint) => {
  let out = rotateIndex60ccw(h)
  // The pentagon has a deleted k subsequence: if the leading digit became k,
  // rotate again so it lands past the missing wedge.
  if (leadingNonZeroDigit(out) === 1) out = rotateIndex60ccw(out)
  return out
}
const rotatePent60cw = (h: bigint) => {
  let out = rotateIndex60cw(h)
  if (leadingNonZeroDigit(out) === 1) out = rotateIndex60cw(out)
  return out
}

// ---- Hex2d ------------------------------------------------------------------

const M_SIN60 = Math.sqrt(3) / 2
// H3's literal reciprocal of M_SIN60; 2 / Math.sqrt(3) rounds one ulp away.
const M_RSIN60 = 1.1547005383792515

type Vec2d = { x: number; y: number }

const ijkToHex2d = (c: IJK): Vec2d => {
  const i = c[0] - c[2]
  const j = c[1] - c[2]
  return { x: i - 0.5 * j, y: j * M_SIN60 }
}

// The exact partition H3 uses to map a 2D point onto the hex lattice. It is
// not the Euclidean nearest center, and the sign corrections are H3's own.
const hex2dToIjk = (v: Vec2d): IJK => {
  const a1 = Math.abs(v.x)
  const a2 = Math.abs(v.y)
  const x2 = a2 * M_RSIN60
  const x1 = a1 + x2 / 2
  const m1 = Math.trunc(x1)
  const m2 = Math.trunc(x2)
  const r1 = x1 - m1
  const r2 = x2 - m2
  let i: number
  let j: number
  if (r1 < 0.5) {
    if (r1 < 1 / 3) {
      i = m1
      j = m2 + (r2 >= (1 + r1) / 2 ? 1 : 0)
    } else {
      j = m2 + (1 - r1 <= r2 ? 1 : 0)
      i = 1 - r1 <= r2 && r2 < 2 * r1 ? m1 + 1 : m1
    }
  } else if (r1 < 2 / 3) {
    j = m2 + (1 - r1 <= r2 ? 1 : 0)
    i = 2 * r1 - 1 < r2 && r2 < 1 - r1 ? m1 : m1 + 1
  } else {
    i = m1 + 1
    j = m2 + (r2 >= r1 / 2 ? 1 : 0)
  }
  // Fold across the axes back into the positive quadrant.
  if (v.x < 0) {
    const axisi = j % 2 === 0 ? j / 2 : (j + 1) / 2
    const diff = i - axisi
    i = j % 2 === 0 ? i - 2 * diff : i - (2 * diff + 1)
  }
  if (v.y < 0) {
    i -= Math.trunc((2 * j + 1) / 2)
    j = -j
  }
  return ijkNormalize([i, j, 0])
}

// ---- FaceIJK ----------------------------------------------------------------

type FaceIJK = { face: number; coord: IJK }

const faceIjkBaseCell = (f: number, ijk: IJK, second = false) =>
  H3_FACE_IJK_BASE_CELLS[(f * 27 + ijk[0] * 9 + ijk[1] * 3 + ijk[2]) * 2 + (second ? 1 : 0)] as number
const faceIjkBaseCellRot = (f: number, ijk: IJK) => faceIjkBaseCell(f, ijk, true)

/**
 * Move a face coordinate that crossed a face edge onto the neighboring face.
 * Returns 0 (no overage), 1 (the cell touches the face edge) or 2 (new face).
 */
const adjustOverageClassII = (fijk: FaceIJK, res: number, pentLeading4: boolean, substrate = false): number => {
  let { face, coord } = fijk
  let maxDim = H3_MAX_DIM_BY_CII_RES[res] as number
  if (substrate) maxDim *= 3
  let overage = 0
  const sum = () => coord[0] + coord[1] + coord[2]
  if (substrate && sum() === maxDim) {
    overage = 1
  } else if (sum() > maxDim) {
    overage = 2
    const entry = coord[2] > 0 ? (coord[1] > 0 ? 3 : 2) : 1
    if (entry === 2 && pentLeading4) {
      // Unwarp the pentagon's missing wedge around the KI edge origin.
      const origin: IJK = [maxDim, 0, 0]
      const tmp = rotate60cw(ijkSub(coord, origin))
      coord = ijkAdd(tmp, origin)
    }
    const idx = (face * 4 + entry) * 5
    face = H3_FACE_NEIGHBORS[idx] as number
    const translate: IJK = [H3_FACE_NEIGHBORS[idx + 1] as number, H3_FACE_NEIGHBORS[idx + 2] as number, H3_FACE_NEIGHBORS[idx + 3] as number]
    let rot = H3_FACE_NEIGHBORS[idx + 4] as number
    while (rot-- > 0) coord = rotate60ccw(coord)
    const scale = (H3_UNIT_SCALE_BY_CII_RES[res] as number) * (substrate ? 3 : 1)
    coord = ijkNormalize([translate[0] * scale + coord[0], translate[1] * scale + coord[1], translate[2] * scale + coord[2]])
    if (substrate && sum() === maxDim) overage = 1
  }
  fijk.face = face
  fijk.coord = coord
  return overage
}

const MAX_FACE_COORD = 2

const faceIjkToH3 = (fijk: FaceIJK, res: number): bigint => {
  let h = (CELL_MODE << 59n) | (BigInt(res) << 52n) | H3_INIT
  if (res === 0) {
    if (fijk.coord.some((c) => c > MAX_FACE_COORD)) return 0n
    return setBaseCell(h, faceIjkBaseCell(fijk.face, fijk.coord))
  }
  // Walk from the finest resolution up, peeling one digit at a time: the
  // difference between the coordinate and the center of its parent is the digit.
  let ijk: IJK = [...fijk.coord]
  for (let r = res - 1; r >= 0; r--) {
    const last: IJK = [...ijk]
    let lastCenter: IJK
    if ((r + 1) % 2 === 1) {
      ijk = upAp7(ijk)
      lastCenter = downAp7([...ijk])
    } else {
      ijk = upAp7r(ijk)
      lastCenter = downAp7r([...ijk])
    }
    h = setDigit(h, r + 1, unitIjkToDigit(ijkNormalize(ijkSub(last, lastCenter))))
  }
  if (ijk.some((c) => c > MAX_FACE_COORD)) return 0n
  const baseCell = faceIjkBaseCell(fijk.face, ijk)
  h = setBaseCell(h, baseCell)
  const numRots = faceIjkBaseCellRot(fijk.face, ijk)
  if (isBaseCellPentagon(baseCell)) {
    // Rotate out of the missing k subsequence before applying the base cell's
    // canonical orientation.
    if (leadingNonZeroDigit(h) === 1) {
      const cwOffset = H3_BASE_CELL_DATA[baseCell * 7 + 5] === fijk.face || H3_BASE_CELL_DATA[baseCell * 7 + 6] === fijk.face
      h = cwOffset ? rotateIndex60cw(h) : rotateIndex60ccw(h)
    }
    for (let i = 0; i < numRots; i++) h = rotatePent60ccw(h)
  } else {
    for (let i = 0; i < numRots; i++) h = rotateIndex60ccw(h)
  }
  return h
}

const h3ToFaceIjkWithInitializedFijk = (h: bigint, fijk: FaceIJK): FaceIJK => {
  const ijk: IJK = [...fijk.coord]
  for (let r = 1; r <= getRes(h); r++) {
    const d = getDigit(h, r)
    const rotated = r % 2 === 1 ? downAp7(ijk.slice() as IJK) : downAp7r(ijk.slice() as IJK)
    ijk[0] = rotated[0]
    ijk[1] = rotated[1]
    ijk[2] = rotated[2]
    const n = neighbor(ijk, d)
    ijk[0] = n[0]
    ijk[1] = n[1]
    ijk[2] = n[2]
  }
  return { face: fijk.face, coord: ijk }
}

const h3ToFaceIjk = (h: bigint): FaceIJK => {
  const baseCell = getBaseCell(h)
  // A pentagon index with a leading IK digit lives in the deleted k wedge;
  // rotate it back to the side H3 uses before walking the digits.
  const hh = isBaseCellPentagon(baseCell) && leadingNonZeroDigit(h) === 5 ? rotateIndex60cw(h) : h
  const fijk: FaceIJK = { face: baseCellFace(baseCell), coord: baseCellHomeIjk(baseCell) }
  const out = h3ToFaceIjkWithInitializedFijk(hh, fijk)
  const res = getRes(h)
  // Class III resolutions are handled at res+1 (an even resolution) and scaled back after.
  const odd = res & 1
  const saved: IJK = [...out.coord]
  if (odd) out.coord = downAp7(out.coord)
  const pentLeading4 = isBaseCellPentagon(baseCell) && leadingNonZeroDigit(hh) === 4
  const overage = adjustOverageClassII(out, res + odd, pentLeading4)
  if (overage) {
    if (isBaseCellPentagon(baseCell)) {
      while (adjustOverageClassII(out, res + odd, false)) {}
    }
    if (odd) out.coord = upAp7r(out.coord)
  } else if (odd) {
    out.coord = saved
  }
  return out
}

// ---- Lat/Lng <-> FaceIJK -----------------------------------------------------

const M_PI = Math.PI
const EPSILON = 1e-16
const RES0_U_GNOMONIC = 0.381966011250105
const M_SQRT7 = Math.sqrt(7)
/** Aperture-7 rotation between class II and class III grids. */
const M_AP7_ROT_RADS = 0.3334731722518321
const posAngleRads = (a: number) => {
  let r = a % (2 * M_PI)
  if (r < 0) r += 2 * M_PI
  return r
}
const v3d = (a: number[], b: number[]) => (a[0] as number) * (b[0] as number) + (a[1] as number) * (b[1] as number) + (a[2] as number) * (b[2] as number)
const geoToVec3d = (lat: number, lng: number) => {
  const r = Math.cos(lat)
  return [Math.cos(lng) * r, Math.sin(lng) * r, Math.sin(lat)]
}
const faceCenter = (f: number) => ({ lat: H3_FACE_CENTER_GEO[f * 2] as number, lng: H3_FACE_CENTER_GEO[f * 2 + 1] as number })

const nearestFace = (p: number[]) => {
  let face = 0
  let best = Infinity
  for (let f = 0; f < 20; f++) {
    const c = faceCenter(f)
    const d = 2 - 2 * v3d(p, geoToVec3d(c.lat, c.lng))
    if (d < best) {
      best = d
      face = f
    }
  }
  return face
}

const geoAzimuthRads = (lat1: number, lng1: number, lat2: number, lng2: number) =>
  Math.atan2(Math.cos(lat2) * Math.sin(lng2 - lng1), Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1))

const geoAzDistanceRads = (lat1: number, lng1: number, az: number, distance: number): [number, number] => {
  if (distance < EPSILON) return [lat1, lng1]
  az = posAngleRads(az)
  const HALF_PI = M_PI / 2
  if (az < EPSILON || Math.abs(az - M_PI) < EPSILON) {
    const lat = az < EPSILON ? lat1 + distance : lat1 - distance
    const lng = Math.abs(lat - HALF_PI) < EPSILON || Math.abs(lat + HALF_PI) < EPSILON ? 0 : lng1
    return [lat, lng]
  }
  let sinlat = Math.sin(lat1) * Math.cos(distance) + Math.cos(lat1) * Math.sin(distance) * Math.cos(az)
  sinlat = Math.max(-1, Math.min(1, sinlat))
  const lat = Math.asin(sinlat)
  if (Math.abs(lat - HALF_PI) < EPSILON || Math.abs(lat + HALF_PI) < EPSILON) return [lat, 0]
  let sinlng = (Math.sin(az) * Math.sin(distance)) / Math.cos(lat)
  sinlng = Math.max(-1, Math.min(1, sinlng))
  let coslng = (Math.cos(distance) - Math.sin(lat1) * Math.sin(lat)) / (Math.cos(lat1) * Math.cos(lat))
  coslng = Math.max(-1, Math.min(1, coslng))
  // Longitude is kept in [-pi, pi], like H3's GeoCoord.
  let lng = lng1 + Math.atan2(sinlng, coslng)
  lng = ((((lng + M_PI) % (2 * M_PI)) + 2 * M_PI) % (2 * M_PI)) - M_PI
  return [lat, lng]
}

const geoToHex2d = (lat: number, lng: number, res: number): { face: number; v: Vec2d } => {
  const point = geoToVec3d(lat, lng)
  const face = nearestFace(point)
  const center = faceCenter(face)
  const cf = geoToVec3d(center.lat, center.lng)
  const dot = Math.max(-1, Math.min(1, v3d(point, cf)))
  const r0 = Math.acos(dot)
  if (r0 < EPSILON) return { face, v: { x: 0, y: 0 } }
  const bearing = geoAzimuthRads(center.lat, center.lng, lat, lng)
  let theta = posAngleRads((H3_FACE_AXES_AZ_RADS_CII[face * 3] as number) - bearing)
  if (res % 2 === 1) theta = posAngleRads(theta - M_AP7_ROT_RADS)
  let r = Math.tan(r0) / RES0_U_GNOMONIC
  for (let i = 0; i < res; i++) r *= M_SQRT7
  return { face, v: { x: r * Math.cos(theta), y: r * Math.sin(theta) } }
}

const hex2dToGeo = (v: Vec2d, face: number, res: number, substrate = false): [number, number] => {
  const r0 = Math.sqrt(v.x * v.x + v.y * v.y)
  const center = faceCenter(face)
  if (r0 < EPSILON) return [center.lat, center.lng]
  let theta = Math.atan2(v.y, v.x)
  if (res % 2 === 1) theta = posAngleRads(theta + M_AP7_ROT_RADS)
  let r = r0
  for (let i = 0; i < res; i++) r /= M_SQRT7
  r *= RES0_U_GNOMONIC
  if (substrate) r /= 3
  r = Math.atan(r)
  return geoAzDistanceRads(center.lat, center.lng, posAngleRads((H3_FACE_AXES_AZ_RADS_CII[face * 3] as number) - theta), r)
}

const geoToFaceIjk = (lat: number, lng: number, res: number): FaceIJK => {
  const { face, v } = geoToHex2d(lat, lng, res)
  return { face, coord: hex2dToIjk(v) }
}
const geoToH3 = (lat: number, lng: number, res: number) => faceIjkToH3(geoToFaceIjk(lat, lng, res), res)
const h3ToGeo = (h: bigint) => {
  if (!isValidCell(h)) return [0, 0] as [number, number]
  const f = h3ToFaceIjk(h)
  return hex2dToGeo(ijkToHex2d(f.coord), f.face, getRes(h))
}

// ---- Cell boundary ----------------------------------------------------------

const downAp3 = (c: IJK): IJK => ijkNormalize([2 * c[0] + c[1], 2 * c[1] + c[2], c[0] + 2 * c[2]])
const downAp3r = (c: IJK): IJK => ijkNormalize([2 * c[0] + c[2], c[0] + 2 * c[1], c[1] + 2 * c[2]])
// Hexagon corners in the substrate grid, counter-clockwise from the i axis.
const VERTS_CII = [
  [2, 1, 0],
  [1, 2, 0],
  [0, 2, 1],
  [0, 1, 2],
  [1, 0, 2],
  [2, 0, 1],
]
const VERTS_CIII = [
  [5, 4, 0],
  [1, 5, 0],
  [0, 5, 4],
  [0, 1, 5],
  [4, 0, 5],
  [5, 0, 1],
]

const faceIjkToVerts = (fijk: FaceIJK, res: number, count: number): { res: number; verts: FaceIJK[] } => {
  let c: IJK = [...fijk.coord]
  const classIII = res % 2 === 1
  c = downAp3(c)
  c = downAp3r(c)
  let adjRes = res
  if (classIII) {
    c = downAp7r(c)
    adjRes = res + 1
  }
  const table = classIII ? VERTS_CIII : VERTS_CII
  const verts = table.slice(0, count).map((o) => ({ face: fijk.face, coord: ijkNormalize(ijkAdd(c, o as IJK)) }))
  return { res: adjRes, verts }
}

/** The lat/lng corners of a cell, in H3's order (radians). */
const cellBoundary = (h: bigint): [number, number][] => {
  const fijk = h3ToFaceIjk(h)
  const pent = isPentagon(h)
  const { res, verts } = faceIjkToVerts(fijk, getRes(h), pent ? 5 : 6)
  const out: [number, number][] = []
  for (const vert of verts) {
    if (pent) {
      while (adjustOverageClassII(vert, res, false, true) === 2) {}
    } else {
      adjustOverageClassII(vert, res, false, true)
    }
    out.push(hex2dToGeo(ijkToHex2d(vert.coord), vert.face, res, true))
  }
  return out
}

// ---- Neighbors and directed edges -------------------------------------------

const INVALID_BASE_CELL = 127

/** Step to the neighboring cell; `rotations` tracks the pentagon rotation between calls. */
const h3NeighborRotations = (origin: bigint, dir0: number, rotations0: number): { out: bigint; rotations: number } => {
  let out = origin
  let dir = dir0
  let rotations = ((rotations0 % 6) + 6) % 6
  for (let i = 0; i < rotations; i++) dir = digitRotate60ccw(dir)
  let newRotations = 0
  const oldBaseCell = getBaseCell(out)
  const oldLeadingDigit = leadingNonZeroDigit(out)
  let r = getRes(out) - 1
  for (;;) {
    if (r === -1) {
      out = setBaseCell(out, H3_BASE_CELL_NEIGHBORS[oldBaseCell * 7 + dir] as number)
      newRotations = H3_BASE_CELL_NEIGHBOR_ROTS[oldBaseCell * 7 + dir] as number
      if (getBaseCell(out) === INVALID_BASE_CELL) {
        // The pentagon's deleted k vertex: this edge really borders the IK
        // neighbor, and skipping the k subsequence costs one rotation.
        out = setBaseCell(out, H3_BASE_CELL_NEIGHBORS[oldBaseCell * 7 + 5] as number)
        newRotations = H3_BASE_CELL_NEIGHBOR_ROTS[oldBaseCell * 7 + 5] as number
        out = rotateIndex60ccw(out)
        rotations = rotations + 1
      }
      break
    }
    const oldDigit = getDigit(out, r + 1)
    let nextDir: number
    if ((r + 1) % 2 === 1) {
      out = setDigit(out, r + 1, H3_NEW_DIGIT_II[oldDigit * 7 + dir] as number)
      nextDir = H3_NEW_ADJUSTMENT_II[oldDigit * 7 + dir] as number
    } else {
      out = setDigit(out, r + 1, H3_NEW_DIGIT_III[oldDigit * 7 + dir] as number)
      nextDir = H3_NEW_ADJUSTMENT_III[oldDigit * 7 + dir] as number
    }
    if (nextDir !== 0) {
      dir = nextDir
      r--
    } else break
  }
  const newBaseCell = getBaseCell(out)
  if (isBaseCellPentagon(newBaseCell)) {
    let alreadyAdjustedKSubsequence = 0
    // Force the rotation out of the pentagon's missing k subsequence.
    if (leadingNonZeroDigit(out) === 1) {
      if (oldBaseCell !== newBaseCell) {
        // We crossed into the deleted subsequence from another base cell.
        // Which way to rotate depends on which side of the pentagon we hit.
        const oldFace = baseCellFace(oldBaseCell)
        const cwOffset = H3_BASE_CELL_DATA[newBaseCell * 7 + 5] === oldFace || H3_BASE_CELL_DATA[newBaseCell * 7 + 6] === oldFace
        out = cwOffset ? rotateIndex60cw(out) : rotateIndex60ccw(out)
        alreadyAdjustedKSubsequence = 1
      } else if (oldLeadingDigit === 0) {
        // The k direction is deleted from the pentagon center.
        return { out: 0n, rotations }
      } else if (oldLeadingDigit === 3) {
        out = rotateIndex60ccw(out)
        rotations = rotations + 1
      } else if (oldLeadingDigit === 5) {
        out = rotateIndex60cw(out)
        rotations = rotations + 5
      } else {
        return { out: 0n, rotations }
      }
    }
    for (let i = 0; i < newRotations; i++) out = rotatePent60ccw(out)
    if (oldBaseCell !== newBaseCell) {
      if (isPolarPentagon(newBaseCell)) {
        // Polar pentagons have all i neighbors, so their orientation differs.
        if (oldBaseCell !== 118 && oldBaseCell !== 8 && leadingNonZeroDigit(out) !== 3) rotations = rotations + 1
      } else if (leadingNonZeroDigit(out) === 5 && !alreadyAdjustedKSubsequence) {
        // The deleted k subsequence distorts the 5 neighbor.
        rotations = rotations + 1
      }
    }
  } else {
    // Crossing an edge rotates the digits into the neighbor's orientation.
    for (let i = 0; i < newRotations; i++) out = rotateIndex60ccw(out)
  }
  rotations = (rotations + newRotations) % 6
  return { out, rotations }
}

const h3Neighbor = (origin: bigint, dir: number) => {
  // The k direction is the pentagon's deleted subsequence.
  if (dir === 1 && isPentagon(origin) && leadingNonZeroDigit(origin) === 0) return 0n
  return h3NeighborRotations(origin, dir, 0).out
}

const areNeighbors = (origin: bigint, destination: bigint) => {
  if (origin === destination) return 0
  for (let d = 1; d <= 6; d++) if (h3Neighbor(destination, d) === origin) return 1
  return 0
}

const edgeIndex = (origin: bigint, dir: number) => (origin & ~MODE_MASK & ~RESERVED_MASK) | (EDGE_MODE << 59n) | (BigInt(dir) << 56n)
const edgeDir = (edge: bigint) => Number((edge >> 56n) & 7n)
const edgeOriginBits = (edge: bigint) => (edge & ~MODE_MASK & ~RESERVED_MASK) | (CELL_MODE << 59n)
const isEdgeValid = (edge: bigint) => {
  if (getMode(edge) !== 2) return false
  const dir = edgeDir(edge)
  if (dir < 1 || dir > 6) return false
  const origin = edgeOriginBits(edge)
  if (!isValidCell(origin)) return false
  return isValidCell(h3Neighbor(origin, dir))
}
const edgeOrigin = (edge: bigint) => (getMode(edge) === 2 && edgeDir(edge) >= 1 && edgeDir(edge) <= 6 ? edgeOriginBits(edge) : 0n)
const edgeDestination = (edge: bigint) => (edgeOrigin(edge) === 0n ? 0n : h3Neighbor(edgeOrigin(edge), edgeDir(edge)))
const h3UnidirectionalEdge = (origin: bigint, destination: bigint) => {
  if (origin === destination) return 0n
  for (let d = 1; d <= 6; d++) if (h3Neighbor(origin, d) === destination) return edgeIndex(origin, d)
  return 0n
}
const edgesFromHexagon = (h: bigint) => {
  const base = h & ~MODE_MASK & ~RESERVED_MASK
  const pent = isPentagon(h)
  const out: bigint[] = []
  for (let d = 1; d <= 6; d++) {
    if (pent && d === 1) continue
    out.push(base | (EDGE_MODE << 59n) | (BigInt(d) << 56n))
  }
  return out
}

// ---- Edge boundary, lengths and areas ---------------------------------------

// Which boundary vertex starts each directed edge, indexed by direction.
const DIR_TO_VERTEX_HEX = [7, 3, 1, 2, 5, 4, 0]
const DIR_TO_VERTEX_PENT = [7, 7, 1, 2, 4, 3, 0]
const EARTH_RADIUS_KM = 6371.007180918475

const edgeBoundary = (edge: bigint): [number, number][] => {
  const origin = edgeOrigin(edge)
  if (origin === 0n) return []
  const dir = edgeDir(edge)
  const verts = cellBoundary(origin)
  const pent = isPentagon(origin)
  const v = ((pent ? DIR_TO_VERTEX_PENT[dir] : DIR_TO_VERTEX_HEX[dir]) ?? 0) % verts.length
  return [verts[v] as [number, number], verts[(v + 1) % verts.length] as [number, number]]
}

/** Great-circle distance in radians (H3's haversine form). */
const geoDistRads = (a: [number, number], b: [number, number]) => {
  const sinlat = Math.sin((b[0] - a[0]) / 2)
  const sinlng = Math.sin((b[1] - a[1]) / 2)
  const A = sinlat * sinlat + Math.cos(a[0]) * Math.cos(b[0]) * sinlng * sinlng
  return 2 * Math.atan2(Math.sqrt(A), Math.sqrt(1 - A))
}

const exactEdgeLengthRads = (edge: bigint) => {
  const [a, b] = edgeBoundary(edge)
  return a && b ? geoDistRads(a, b) : 0
}
const exactEdgeLengthKm = (edge: bigint) => exactEdgeLengthRads(edge) * EARTH_RADIUS_KM
const exactEdgeLengthM = (edge: bigint) => exactEdgeLengthKm(edge) * 1000

/** Area of a spherical triangle from its three great-circle edge lengths (l'Huilier). */
const triangleEdgeArea = (a: number, b: number, c: number) => {
  let s = (a + b + c) * 0.5
  const ta = (s - a) * 0.5
  const tb = (s - b) * 0.5
  const tc = (s - c) * 0.5
  s *= 0.5
  return 4 * Math.atan(Math.sqrt(Math.tan(s) * Math.tan(ta) * Math.tan(tb) * Math.tan(tc)))
}

/** Area of the spherical polygon in steradians, as a fan of triangles around the center. */
const cellAreaRads2 = (h: bigint) => {
  if (!isValidCell(h)) throw new CHError(117, `Invalid H3 cell index: ${h}`)
  const center = h3ToGeo(h)
  const verts = cellBoundary(h)
  let area = 0
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i] as [number, number]
    const b = verts[(i + 1) % verts.length] as [number, number]
    area += triangleEdgeArea(geoDistRads(a, b), geoDistRads(b, center), geoDistRads(center, a))
  }
  return area
}
const cellAreaM2 = (h: bigint) => cellAreaRads2(h) * (EARTH_RADIUS_KM * 1000) ** 2

// ---- Faces ------------------------------------------------------------------

const isPentagonCenter = (h: bigint) => {
  if (!isBaseCellPentagon(getBaseCell(h))) return false
  for (let r = 1; r <= getRes(h); r++) if (getDigit(h, r) !== 0) return false
  return true
}
const getFaces = (h0: bigint): number[] => {
  const pent = isPentagonCenter(h0)
  let h = h0
  // A pentagon's corners are easiest to place at an even resolution.
  if (pent && getRes(h) % 2 === 1 && getRes(h) < 15) h = setDigit(setRes(h, getRes(h) + 1), getRes(h) + 1, 0)
  const res = getRes(h)
  const fijk = h3ToFaceIjk(h)
  let verts: FaceIJK[]
  let adjRes = res
  if (pent) {
    let c: IJK = [...fijk.coord]
    c = downAp3r(downAp3(c))
    // The pentagon has five corners: skip the vertex inside the deleted k wedge.
    verts = [0, 1, 2, 4, 5].map((i) => ({ face: fijk.face, coord: ijkNormalize(ijkAdd(c, VERTS_CII[i] as IJK)) }))
  } else {
    const v = faceIjkToVerts(fijk, res, 6)
    adjRes = v.res
    verts = v.verts
  }
  const out: number[] = Array(pent ? 5 : 2).fill(-1)
  for (const vert of verts) {
    if (pent) {
      while (adjustOverageClassII(vert, adjRes, false, true) === 2) {}
    } else {
      adjustOverageClassII(vert, adjRes, false, true)
    }
    const face = vert.face
    let pos = 0
    while (out[pos] !== -1 && out[pos] !== face) pos++
    out[pos] = face
  }
  const faces = out.filter((x) => x >= 0)
  return faces.length ? faces : [0]
}

// ---- Local IJ, distance and line --------------------------------------------

const ijkDistance = (a: IJK, b: IJK) => {
  const d = ijkNormalize(ijkSub(a, b))
  return Math.max(Math.abs(d[0]), Math.abs(d[1]), Math.abs(d[2]))
}
const toLocalIjk = (_origin: bigint, h: bigint): IJK => {
  let ijk: IJK = [0, 0, 0]
  for (let r = 1; r <= getRes(h); r++) {
    ijk = r % 2 === 1 ? downAp7(ijk) : downAp7r(ijk)
    ijk = neighbor(ijk, getDigit(h, r))
  }
  return ijk
}
const fromLocalIjk = (origin: bigint, ijk: IJK): bigint => {
  const res = getRes(origin)
  let out = makeCell(getBaseCell(origin), res, Array(15).fill(7))
  let c: IJK = [...ijk]
  for (let r = res - 1; r >= 0; r--) {
    const last: IJK = [...c]
    let lastCenter: IJK
    if ((r + 1) % 2 === 1) {
      c = upAp7(c)
      lastCenter = downAp7([...c])
    } else {
      c = upAp7r(c)
      lastCenter = downAp7r([...c])
    }
    out = setDigit(out, r + 1, unitIjkToDigit(ijkNormalize(ijkSub(last, lastCenter))))
  }
  return out
}
const ijkToCube = (c: IJK): IJK => {
  const i = -c[0] + c[2]
  const j = c[1] - c[2]
  return [i, j, -i - j]
}
const cubeToIjk = (c: IJK): IJK => ijkNormalize([-c[0], c[1], 0])
const cubeRound = (i: number, j: number, k: number): IJK => {
  let ri = Math.round(i)
  let rj = Math.round(j)
  let rk = Math.round(k)
  const di = Math.abs(ri - i)
  const dj = Math.abs(rj - j)
  const dk = Math.abs(rk - k)
  if (di > dj && di > dk) ri = -rj - rk
  else if (dj > dk) rj = -ri - rk
  else rk = -ri - rj
  return [ri, rj, rk]
}
const h3Distance = (origin: bigint, h: bigint) => {
  if (getRes(origin) !== getRes(h) || getBaseCell(origin) !== getBaseCell(h)) return -1
  return ijkDistance(toLocalIjk(origin, origin), toLocalIjk(origin, h))
}
const h3Line = (start: bigint, end: bigint) => {
  const distance = h3Distance(start, end)
  if (distance < 0) return []
  const s = ijkToCube(toLocalIjk(start, start))
  const e = ijkToCube(toLocalIjk(start, end))
  const out: bigint[] = []
  const step = (a: number, b: number) => (distance ? (b - a) / distance : 0)
  const [si, sj, sk] = s
  const [ei, ej, ek] = e
  for (let n = 0; n <= distance; n++) {
    out.push(fromLocalIjk(start, cubeToIjk(cubeRound(si + step(si, ei) * n, sj + step(sj, ej) * n, sk + step(sk, ek) * n))))
  }
  return out
}

// ---- Rings ------------------------------------------------------------------

const MAX_K = 10000

const gridDiskDistancesUnsafe = (origin: bigint, k: number): { out: bigint[]; err: number } => {
  const n = 3 * k * (k + 1) + 1
  const out: bigint[] = Array(n).fill(0n)
  out[0] = origin
  if (k <= 0) return { out, err: 0 }
  let index = origin
  let ring = 1
  let dir = 0
  let pos = 0
  let i = 1
  let rot = 0
  for (;;) {
    if (pos === 0 && dir === 0) {
      const step = h3NeighborRotations(index, 4, rot)
      rot = step.rotations
      index = step.out
      if (index === 0n) return { out, err: 2 }
      if (isPentagon(index)) return { out, err: 1 }
    }
    const step = h3NeighborRotations(index, H3_DIRECTIONS[dir] as number, rot)
    rot = step.rotations
    index = step.out
    if (index === 0n) return { out, err: 2 }
    out[i++] = index
    pos++
    if (pos === ring) {
      pos = 0
      dir++
      if (dir === 6) {
        dir = 0
        ring++
      }
    }
    if (isPentagon(index)) return { out, err: 1 }
    if (ring > k) return { out, err: 0 }
  }
}

/** Open-addressed hash fallback, used when the ring walk meets a pentagon. */
const gridDiskHash = (origin: bigint, k: number, n: number) => {
  const out: bigint[] = Array(n).fill(0n)
  const distances: number[] = Array(n).fill(0)
  const rec = (start: bigint, curK0: number) => {
    if (start === 0n) return
    const maxK = Math.max(k, curK0)
    let index = start
    let curK = curK0
    let rot = 0
    for (;;) {
      let slot = Number(index % BigInt(n))
      while (out[slot] !== 0n && out[slot] !== index) slot = (slot + 1) % n
      if (out[slot] === index && (distances[slot] as number) <= curK) return
      out[slot] = index
      distances[slot] = curK
      if (curK === maxK) return
      curK++
      for (const d of [2, 3, 1, 5, 4]) rec(h3NeighborRotations(index, d, 0).out, curK)
      const step = h3NeighborRotations(index, 6, rot)
      rot = step.rotations
      index = step.out
      if (index === 0n) return
    }
  }
  rec(origin, 0)
  return out
}

const kRing = (origin: bigint, k: number) => {
  if (k > MAX_K) throw new CHError(12, `Too large 'k' argument for h3kRing function, maximum ${MAX_K}`)
  const n = 3 * k * (k + 1) + 1
  const walk = gridDiskDistancesUnsafe(origin, k)
  const out = walk.err === 0 ? walk.out : gridDiskHash(origin, k, n)
  return out.filter((x) => x !== 0n)
}

const gridRingUnsafe = (origin: bigint, k: number): { out: bigint[]; err: number } => {
  if (k === 0) return { out: [origin], err: 0 }
  if (isPentagon(origin)) return { out: [], err: 1 }
  let index = origin
  let rot = 0
  for (let i = 0; i < k; i++) {
    const step = h3NeighborRotations(index, 4, rot)
    rot = step.rotations
    index = step.out
    if (index === 0n) return { out: [], err: 2 }
    if (isPentagon(index)) return { out: [], err: 1 }
  }
  const lastIndex = index
  const out: bigint[] = [index]
  for (let direction = 0; direction < 6; direction++) {
    for (let pos = 0; pos < k; pos++) {
      const step = h3NeighborRotations(index, H3_DIRECTIONS[direction] as number, rot)
      rot = step.rotations
      index = step.out
      if (index === 0n) return { out, err: 2 }
      // The last index closes the ring and was already added first.
      if (pos !== k - 1 || direction !== 5) {
        out.push(index)
        if (isPentagon(index)) return { out, err: 1 }
      }
    }
  }
  // Coming back to the start proves no pentagon distortion was crossed.
  if (lastIndex !== index) return { out, err: 1 }
  return { out, err: 0 }
}

const hexRing = (origin: bigint, k: number) => {
  if (k > MAX_K) throw new CHError(12, `Too large 'k' argument for h3HexRing function, maximum ${MAX_K}`)
  const { out, err } = gridRingUnsafe(origin, k)
  if (err !== 0) throw new CHError(117, `Incorrect arguments h3Index: ${origin}, k: ${k}, error: ${err}`)
  return out
}

// ---- Simple H3 functions ----------------------------------------------------

const h3ToString = (h: bigint) => h.toString(16)
const stringToH3 = (s: string) => {
  const m = /^\s*(?:0[xX])?([0-9a-fA-F]+)/.exec(s)
  if (!m) return 0n
  return BigInt(`0x${m[1]}`)
}

const h3ToParent = (h: bigint, parentRes: number) => {
  const childRes = getRes(h)
  if (parentRes < 0 || parentRes > 15 || parentRes > childRes) {
    if (parentRes < 0 || parentRes > 15) throw new CHError(69, `Argument \`parent\` of function h3ToParent must be in the range [0, 15]`)
    return 0n
  }
  let parent = setRes(h, parentRes)
  for (let r = parentRes + 1; r <= childRes; r++) parent = setDigit(parent, r, 7)
  return parent
}

const h3ToChildren = (h: bigint, childRes: number) => {
  const res = getRes(h)
  if (childRes < 0 || childRes > 15) throw new CHError(69, `Argument \`child\` of function h3ToChildren must be in the range [0, 15]`)
  if (childRes < res) return []
  const out: bigint[] = [h]
  for (let r = res + 1; r <= childRes; r++) {
    const next: bigint[] = []
    for (const c of out) {
      const pent = isPentagon(c)
      for (let d = 0; d <= 6; d++) {
        if (pent && d === 1) continue
        next.push(setDigit(setRes(c, r), r, d))
      }
    }
    out.length = 0
    out.push(...next)
  }
  return out
}

const h3ToCenterChild = (h: bigint, childRes: number) => {
  const res = getRes(h)
  if (childRes < 0 || childRes > 15) throw new CHError(69, `Argument \`child\` of function h3ToCenterChild must be in the range [0, 15]`)
  if (childRes < res) return 0n
  let out = setRes(h, childRes)
  for (let r = res + 1; r <= childRes; r++) out = setDigit(out, r, 0)
  return out
}

const res0Indexes = () => Array.from({ length: 122 }, (_, b) => makeCell(b, 0, []))
const pentagonIndexes = (res: number) => {
  if (res < 0 || res > 15) throw new CHError(69, `Argument \`resolution\` of function h3GetPentagonIndexes must be in the range [0, 15]`)
  const out: bigint[] = []
  for (let b = 0; b < 122; b++) if (isBaseCellPentagon(b)) out.push(makeCell(b, res, Array(res).fill(0)))
  return out
}

export const H3_CORE = {
  getMode,
  getRes,
  getBaseCell,
  getDigit,
  setDigit,
  setRes,
  makeCell,
  isBaseCellPentagon,
  isPentagon,
  leadingNonZeroDigit,
  isValidCell,
  ijkNormalize,
  ijkAdd,
  ijkSub,
  unitVec,
  neighbor,
  unitIjkToDigit,
  rotate60ccw,
  rotate60cw,
  downAp7,
  downAp7r,
  upAp7,
  upAp7r,
  digitRotate60ccw,
  digitRotate60cw,
  rotateIndex60ccw,
  rotateIndex60cw,
  rotatePent60ccw,
  rotatePent60cw,
  ijkToHex2d,
  hex2dToIjk,
  faceIjkBaseCell,
  adjustOverageClassII,
  faceIjkToH3,
  h3ToFaceIjk,
  h3ToFaceIjkWithInitializedFijk,
  geoToH3,
  h3ToGeo,
  hex2dToGeo,
  geoToHex2d,
  h3Neighbor,
  h3NeighborRotations,
  areNeighbors,
  edgeIndex,
  isEdgeValid,
  edgeOrigin,
  edgeDestination,
  h3UnidirectionalEdge,
  edgesFromHexagon,
  cellBoundary,
  faceIjkToVerts,
  downAp3,
  downAp3r,
  edgeBoundary,
  exactEdgeLengthRads,
  exactEdgeLengthKm,
  exactEdgeLengthM,
  cellAreaRads2,
  cellAreaM2,
  getFaces,
  h3Distance,
  h3Line,
  kRing,
  hexRing,
  h3ToString,
  stringToH3,
  h3ToParent,
  h3ToChildren,
  h3ToCenterChild,
  res0Indexes,
  pentagonIndexes,
}
