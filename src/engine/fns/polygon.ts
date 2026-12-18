// Polygon geometry functions: the same Boost.Geometry areal operations
// ClickHouse uses, over arrays of rings. Cartesian coordinates are planar
// points; spherical ones are (lon, lat) degrees with great-circle edges.
import { CHError } from '../../errors'
import { bare, type CHType, inner, isArray, isNumber, isTuple, T, tupleElements, typeToString } from '../../types'
import type { Arg, ScalarDef } from '../functions'
import { F64 } from './util'

// ---- Geometry model --------------------------------------------------------

type Pt = [number, number]
type Ring = Pt[]
/** Outer ring first, then holes. */
type Poly = Ring[]
type MPoly = Poly[]

const U8 = T('UInt8')
const POLYGON_TYPE: CHType = { ...T('Array(Array(Tuple(Float64, Float64)))'), name: 'Polygon' }
const MULTIPOLYGON_TYPE: CHType = { ...T('Array(Array(Array(Tuple(Float64, Float64))))'), name: 'MultiPolygon' }

const illegal = (name: string, t: CHType, n = 1) => new CHError(43, `Illegal type ${typeToString(t)} of argument #${n} of function ${name}`)

/** Nesting depth of a geometry argument: 1 ring, 2 polygon, 3 multipolygon; a tuple is a point (0). */
function geomDepth(name: string, t: CHType, pointError = 43): number {
  const b = bare(t)
  if (isTuple(b)) {
    const els = tupleElements(b)
    if (pointError === 36) throw new CHError(36, `The argument of function ${name} must not be a Point`)
    if (els.length !== 2 || !els.every((e) => isNumber(e.type))) throw illegal(name, t)
    return 0
  }
  let d = 0
  let u: CHType = b
  while (isArray(u)) {
    d++
    u = inner(u)
  }
  if (d > 3 || !isTuple(u) || tupleElements(u).length !== 2 || !tupleElements(u).every((e) => isNumber(e.type)))
    throw new CHError(36, `Unknown geometry type ${typeToString(t)}`)
  return d
}

const num = (x: unknown): number => (typeof x === 'bigint' ? Number(x) : (x as number))

/** A point pair, rejecting NaN and infinite components like the server. */
function point(p: unknown): Pt {
  const x = num((p as unknown[])[0])
  const y = num((p as unknown[])[1])
  if (Number.isNaN(x) || Number.isNaN(y)) throw new CHError(43, "Point's component must not be NaN")
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new CHError(43, "Point's component must not be infinite")
  return [x, y]
}

const ring = (r: unknown): Ring => (r as unknown[]).map(point)

/** Convert an argument value of nesting depth d to a multipolygon. */
function toMPoly(v: unknown, d: number): MPoly {
  if (d <= 1) return [[ring(v)]]
  if (d === 2) return [(v as unknown[]).map(ring)]
  return (v as unknown[]).map((p) => (p as unknown[]).map(ring))
}

/** Signed shoelace area of a ring; positive when clockwise, like Boost. */
function ringArea(r: Ring): number {
  let sum = 0
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const a = r[j] as Pt
    const b = r[i] as Pt
    sum += (b[0] - a[0]) * (b[1] + a[1])
  }
  return sum / 2
}

const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1])

/** Ring perimeter: consecutive segments only, the ring is not closed implicitly. */
function ringPerimeter(r: Ring): number {
  let sum = 0
  for (let i = 1; i < r.length; i++) sum += dist(r[i - 1] as Pt, r[i] as Pt)
  return sum
}

/** 0 outside, 1 inside, 2 on the edge. */
function locate(x: number, y: number, r: Ring): number {
  let inside = false
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i] as Pt
    const [xj, yj] = r[j] as Pt
    if ((xj - xi) * (y - yi) === (yj - yi) * (x - xi) && x >= Math.min(xi, xj) && x <= Math.max(xi, xj) && y >= Math.min(yi, yj) && y <= Math.max(yi, yj))
      return 2
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside ? 1 : 0
}

/** 0 outside, 1 inside, 2 on the boundary, for one polygon with holes. */
function locatePoly(x: number, y: number, p: Poly): number {
  const outer = p[0]
  if (!outer || !outer.length) return 0
  const o = locate(x, y, outer)
  if (o !== 1) return o
  let onHole = false
  for (const h of p.slice(1)) {
    const l = locate(x, y, h)
    if (l === 1) return 0
    if (l === 2) onHole = true
  }
  return onHole ? 2 : 1
}

function locateMPoly(x: number, y: number, m: MPoly): number {
  let boundary = false
  for (const p of m) {
    const l = locatePoly(x, y, p)
    if (l === 1) return 1
    if (l === 2) boundary = true
  }
  return boundary ? 2 : 0
}

// ---- correct(): outer rings clockwise, holes counterclockwise, rings closed

function correctRing(r: Ring): Ring {
  let out = r
  // model::ring<Point, true, true> is closed: close before reversing so the
  // first point stays first, as boost::reverse of a closed ring does.
  if (out.length > 1) {
    const first = out[0] as Pt
    const last = out[out.length - 1] as Pt
    if (first[0] !== last[0] || first[1] !== last[1]) out = [...out, first]
  }
  if (out.length > 1 && ringArea(out) < 0) out = [...out].reverse()
  return out
}

function correctPoly(p: Poly): Poly {
  if (!p.length) return p
  const outer = correctRing(p[0] as Ring)
  const holes = p.slice(1).map((h) => {
    const c = correctRing(h)
    return ringArea(c) > 0 ? [...c].reverse() : c
  })
  return [outer, ...holes]
}

const correctMPoly = (m: MPoly): MPoly => m.map(correctPoly)

// ---- predicates ------------------------------------------------------------

/** All boundary segments of a multipolygon. */
function* segments(m: MPoly): Generator<[Pt, Pt]> {
  for (const p of m) for (const r of p) for (let i = 1; i < r.length; i++) yield [r[i - 1] as Pt, r[i] as Pt]
}

function orient(a: Pt, b: Pt, c: Pt): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}
const onSeg = (p: Pt, a: Pt, b: Pt) =>
  Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]) && orient(a, b, p) === 0

function properCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a, b, c)
  const o2 = orient(a, b, d)
  const o3 = orient(c, d, a)
  const o4 = orient(c, d, b)
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
}

function segIntersects(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a, b, c)
  const o2 = orient(a, b, d)
  const o3 = orient(c, d, a)
  const o4 = orient(c, d, b)
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true
  return (o1 === 0 && onSeg(c, a, b)) || (o2 === 0 && onSeg(d, a, b)) || (o3 === 0 && onSeg(a, c, d)) || (o4 === 0 && onSeg(b, c, d))
}

function boundariesIntersect(A: MPoly, B: MPoly): boolean {
  for (const [a, b] of segments(A)) for (const [c, d] of segments(B)) if (segIntersects(a, b, c, d)) return true
  return false
}

const ringPoints = (m: MPoly): Pt[] => {
  const out: Pt[] = []
  for (const p of m) for (const r of p) for (const q of r) out.push(q)
  return out
}

/** Boost within: every point of A in the interior of B, boundaries do not touch. */
function within(A: MPoly, B: MPoly): boolean {
  const ptsA = ringPoints(A)
  if (!ptsA.length) return false
  if (ptsA.some((q) => locateMPoly(q[0], q[1], B) !== 1)) return false
  if (boundariesIntersect(A, B)) return false
  // B's boundary must not lie inside A (a hole of B inside A makes A not within B).
  if (ringPoints(B).some((q) => locateMPoly(q[0], q[1], A) === 1)) return false
  return true
}

/** Boost equals: same point set, boundaries may touch. */
function equals(A: MPoly, B: MPoly): boolean {
  const ptsA = ringPoints(A)
  const ptsB = ringPoints(B)
  if (!ptsA.length || !ptsB.length) return ptsA.length === ptsB.length
  if (ptsA.some((q) => locateMPoly(q[0], q[1], B) === 0)) return false
  if (ptsB.some((q) => locateMPoly(q[0], q[1], A) === 0)) return false
  for (const [a, b] of segments(A)) for (const [c, d] of segments(B)) if (properCross(a, b, c, d)) return false
  return true
}

function intersects(A: MPoly, B: MPoly): boolean {
  if (ringPoints(A).some((q) => locateMPoly(q[0], q[1], B) !== 0)) return true
  if (ringPoints(B).some((q) => locateMPoly(q[0], q[1], A) !== 0)) return true
  return boundariesIntersect(A, B)
}

/** Andrew's monotone chain; clockwise from the lexicographically smallest point, closed. */
function convexHull(pts: Pt[]): Ring {
  const uniq = [...new Map(pts.map((p) => [`${p[0]},${p[1]}`, p])).values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (uniq.length <= 1) {
    const p = uniq[0] ?? [0, 0]
    return [p, p, p, p] as Ring
  }
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: Pt[] = []
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2] as Pt, lower[lower.length - 1] as Pt, p) <= 0) lower.pop()
    lower.push(p)
  }
  const upper: Pt[] = []
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i] as Pt
    while (upper.length >= 2 && cross(upper[upper.length - 2] as Pt, upper[upper.length - 1] as Pt, p) <= 0) upper.pop()
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  const ccw = [...lower, ...upper]
  // Boost outputs a clockwise, closed ring starting at the smallest point.
  const cw = [ccw[0] as Pt, ...ccw.slice(1).reverse()]
  cw.push(cw[0] as Pt)
  return cw as Ring
}

// ---- spherical area --------------------------------------------------------

const RAD = Math.PI / 180
const DEGREES = 180 / Math.PI

/** Boost's spherical area: the trapezoidal excess of every segment, summed. */
function sphericalRingArea(r: Ring): number {
  let sum = 0
  for (let i = 1; i < r.length; i++) {
    const p1 = r[i - 1] as Pt
    const p2 = r[i] as Pt
    if (p1[0] === p2[0]) continue
    const lat1 = p1[1] * RAD
    const lat2 = p2[1] * RAD
    const lon12 = (p2[0] - p1[0]) * RAD
    const tan1 = Math.tan(lat1 / 2)
    const tan2 = Math.tan(lat2 / 2)
    sum += 2 * Math.atan(((tan1 + tan2) / (1 + tan1 * tan2)) * Math.tan(lon12 / 2))
  }
  return sum
}

// ---- overlay ---------------------------------------------------------------

type Op = 'intersection' | 'union' | 'symdiff'
type N3 = [number, number, number]

const v3 = (p: Pt): N3 => {
  const lon = p[0] * RAD
  const lat = p[1] * RAD
  const cl = Math.cos(lat)
  return [cl * Math.cos(lon), cl * Math.sin(lon), Math.sin(lat)]
}
const cross3 = (a: N3, b: N3): N3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const dot3 = (a: N3, b: N3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len3 = (a: N3) => Math.sqrt(dot3(a, a))
const angle3 = (a: N3, b: N3) => Math.atan2(len3(cross3(a, b)), dot3(a, b))
const llOf = (v: N3): Pt => [Math.atan2(v[1], v[0]) * DEGREES, Math.atan2(v[2], Math.hypot(v[0], v[1])) * DEGREES]

interface Seg {
  a: Pt
  b: Pt
  src: number
  splits: { t: number; p: Pt }[]
}
interface Frag {
  p: Pt
  q: Pt
  /** Direction of the owning ring relative to p -> q. */
  dir: (boolean | undefined)[]
}

const pointKey = (p: Pt) => `${p[0]},${p[1]}`

function addSplit(s: Seg, t: number, p: Pt): void {
  if (!(t >= 0 && t <= 1)) return
  s.splits.push({ t, p })
}

/** Split parameters of two segments in the plane. */
function planarPair(s1: Seg, s2: Seg): void {
  const a = s1.a
  const b = s1.b
  const c = s2.a
  const d = s2.b
  const rx = b[0] - a[0]
  const ry = b[1] - a[1]
  const sx = d[0] - c[0]
  const sy = d[1] - c[1]
  const den = rx * sy - ry * sx
  const qx = c[0] - a[0]
  const qy = c[1] - a[1]
  if (den !== 0) {
    const t = (qx * sy - qy * sx) / den
    const u = (qx * ry - qy * rx) / den
    if (t < 0 || t > 1 || u < 0 || u > 1) return
    const p: Pt = t === 0 ? a : t === 1 ? b : u === 0 ? c : u === 1 ? d : [a[0] + t * rx, a[1] + t * ry]
    addSplit(s1, t, p)
    addSplit(s2, u, p)
    return
  }
  // Parallel: only collinear segments can share points.
  if (qx * ry - qy * rx !== 0) return
  const rr = rx * rx + ry * ry
  const ss = sx * sx + sy * sy
  if (rr === 0 || ss === 0) return
  const t0 = (qx * rx + qy * ry) / rr
  const t1 = ((d[0] - a[0]) * rx + (d[1] - a[1]) * ry) / rr
  const lo = Math.max(0, Math.min(t0, t1))
  const hi = Math.min(1, Math.max(t0, t1))
  if (lo > hi) return
  for (const t of lo === hi ? [lo] : [lo, hi]) {
    const p: Pt = t === 0 ? a : t === 1 ? b : [a[0] + t * rx, a[1] + t * ry]
    addSplit(s1, t, p)
    addSplit(s2, ((p[0] - c[0]) * sx + (p[1] - c[1]) * sy) / ss, p)
  }
}

/** Split parameters of two great-circle segments. */
function sphericalPair(s1: Seg, s2: Seg): void {
  const a = v3(s1.a)
  const b = v3(s1.b)
  const c = v3(s2.a)
  const d = v3(s2.b)
  const angAB = angle3(a, b)
  const angCD = angle3(c, d)
  if (angAB === 0 || angCD === 0) return
  const n1 = cross3(a, b)
  const n2 = cross3(c, d)
  const line = cross3(n1, n2)
  const ll = len3(line)
  if (ll <= 1e-15 * len3(n1) * len3(n2)) {
    // Same great circle: overlap along the arc.
    const nn = len3(n1)
    if (nn === 0) return
    const axis: N3 = [n1[0] / nn, n1[1] / nn, n1[2] / nn]
    const signed = (x: N3) => Math.atan2(dot3(cross3(a, x), axis), dot3(a, x))
    const total = signed(b)
    if (total === 0) return
    const tc = signed(c) / total
    const td = signed(d) / total
    const lo = Math.max(0, Math.min(tc, td))
    const hi = Math.min(1, Math.max(tc, td))
    if (lo > hi) return
    for (const t of lo === hi ? [lo] : [lo, hi]) {
      const p = norm3([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])])
      const llp = llOf(p)
      addSplit(s1, t, llp)
      addSplit(s2, angle3(c, p) / angCD, llp)
    }
    return
  }
  let p: N3 = [line[0] / ll, line[1] / ll, line[2] / ll]
  const inArc = (x: N3, u: N3, w: N3) => Math.abs(angle3(u, x) + angle3(x, w) - angle3(u, w)) < 1e-9
  if (!(inArc(p, a, b) && inArc(p, c, d))) {
    p = [-p[0], -p[1], -p[2]]
    if (!(inArc(p, a, b) && inArc(p, c, d))) return
  }
  const llp = llOf(p)
  addSplit(s1, angle3(a, p) / angAB, llp)
  addSplit(s2, angle3(c, p) / angCD, llp)
}

function norm3(a: N3): N3 {
  const n = len3(a)
  return n === 0 ? a : [a[0] / n, a[1] / n, a[2] / n]
}

const pred = (op: Op, a: boolean, b: boolean): boolean => (op === 'intersection' ? a && b : op === 'union' ? a || b : a !== b)

function overlay(mode: 'planar' | 'spherical', op: Op, A: MPoly, B: MPoly): MPoly {
  const segs: Seg[] = []
  const turns: Pt[] = []
  const collect = (m: MPoly, src: number) => {
    for (const p of m)
      for (const r of p)
        for (let i = 1; i < r.length; i++) {
          const a = r[i - 1] as Pt
          const b = r[i] as Pt
          if (a[0] === b[0] && a[1] === b[1]) continue
          segs.push({
            a,
            b,
            src,
            splits: [
              { t: 0, p: a },
              { t: 1, p: b },
            ],
          })
        }
  }
  collect(A, 0)
  collect(B, 1)
  const na = segs.filter((s) => s.src === 0).length
  for (let i = 0; i < na; i++)
    for (let j = na; j < segs.length; j++) {
      const before = (segs[i] as Seg).splits.length + (segs[j] as Seg).splits.length
      if (mode === 'planar') planarPair(segs[i] as Seg, segs[j] as Seg)
      else sphericalPair(segs[i] as Seg, segs[j] as Seg)
      if ((segs[i] as Seg).splits.length + (segs[j] as Seg).splits.length > before) {
        // Record the turn in generation order for the ring start rule.
        const last = (segs[i] as Seg).splits[(segs[i] as Seg).splits.length - 1] as { p: Pt }
        turns.push(last.p)
      }
    }

  // Fragments, deduplicated by their undirected endpoint pair.
  const frags = new Map<string, Frag>()
  for (const s of segs) {
    const sp = [...s.splits].sort((x, y) => x.t - y.t)
    for (let i = 1; i < sp.length; i++) {
      const x = (sp[i - 1] as { p: Pt }).p
      const y = (sp[i] as { p: Pt }).p
      if (pointKey(x) === pointKey(y)) continue
      const kx = pointKey(x)
      const ky = pointKey(y)
      const key = kx < ky ? `${kx}|${ky}` : `${ky}|${kx}`
      let f = frags.get(key)
      if (!f) {
        f = { p: kx < ky ? x : y, q: kx < ky ? y : x, dir: [undefined, undefined] }
        frags.set(key, f)
      }
      f.dir[s.src] = kx < ky
    }
  }

  const edges: { p: Pt; q: Pt }[] = []
  const seen = new Set<string>()
  for (const [key, f] of frags) {
    const len = Math.hypot(f.q[0] - f.p[0], f.q[1] - f.p[1])
    const mid: Pt = [(f.p[0] + f.q[0]) / 2, (f.p[1] + f.q[1]) / 2]
    const nrm: Pt = [-(f.q[1] - f.p[1]) / len, (f.q[0] - f.p[0]) / len]
    const side = (m: MPoly, sign: number): boolean => {
      for (const scale of [1e-6, 1e-7, 1e-8, 1e-9, 1e-10, 1e-11]) {
        const d = Math.max(len * scale, Math.abs(mid[0]) * 1e-15, 1e-300)
        const x = mid[0] + sign * nrm[0] * d
        const y = mid[1] + sign * nrm[1] * d
        const l = locateMPoly(x, y, m)
        if (l !== 2) return l === 1
      }
      return false
    }
    const sideOf = (src: number, m: MPoly, sign: number): boolean => {
      const d = f.dir[src]
      if (d === undefined) return side(m, sign)
      // The owner's interior is on the right of its ring direction.
      const right = sign < 0
      return d ? right : !right
    }
    const leftA = sideOf(0, A, 1)
    const rightA = sideOf(0, A, -1)
    const leftB = sideOf(1, B, 1)
    const rightB = sideOf(1, B, -1)
    if (pred(op, leftA, leftB) === pred(op, rightA, rightB)) continue
    const forward = pred(op, rightA, rightB)
    const finalKey = forward ? key : key.split('|').reverse().join('|')
    if (seen.has(finalKey)) continue
    seen.add(finalKey)
    edges.push(forward ? { p: f.p, q: f.q } : { p: f.q, q: f.p })
  }

  // Stitch the selected edges into rings.
  const outgoing = new Map<string, number[]>()
  edges.forEach((e, i) => {
    const k = pointKey(e.p)
    const list = outgoing.get(k)
    if (list) list.push(i)
    else outgoing.set(k, [i])
  })
  const used = new Array<boolean>(edges.length).fill(false)
  const rings: Ring[] = []
  for (let i = 0; i < edges.length; i++) {
    if (used[i]) continue
    const start = (edges[i] as { p: Pt }).p
    const r: Pt[] = [start]
    let e = i
    for (let guard = 0; guard <= edges.length; guard++) {
      used[e] = true
      const edge = edges[e] as { p: Pt; q: Pt }
      r.push(edge.q)
      if (pointKey(edge.q) === pointKey(start)) break
      const cands = (outgoing.get(pointKey(edge.q)) ?? []).filter((j) => !used[j])
      if (!cands.length) break
      if (cands.length === 1) {
        e = cands[0] as number
        continue
      }
      const din: Pt = [edge.q[0] - edge.p[0], edge.q[1] - edge.p[1]]
      let best = -1
      let bestCw = Number.POSITIVE_INFINITY
      for (const j of cands) {
        const e2 = edges[j] as { p: Pt; q: Pt }
        const dout: Pt = [e2.q[0] - e2.p[0], e2.q[1] - e2.p[1]]
        const ccw = Math.atan2(din[0] * dout[1] - din[1] * dout[0], din[0] * dout[0] + din[1] * dout[1])
        const cw = ccw <= 0 ? -ccw : 2 * Math.PI - ccw
        if (cw < bestCw) {
          bestCw = cw
          best = j
        }
      }
      e = best
    }
    rings.push(r)
  }

  // Outer rings clockwise; holes counterclockwise, assigned to their outer.
  const outers: { ring: Ring; holes: Ring[] }[] = []
  const holes: Ring[] = []
  for (const r of rings) {
    if (r.length < 4) continue
    const ar = ringArea(r)
    if (ar === 0) continue
    if (ar > 0) outers.push({ ring: r, holes: [] })
    else holes.push(r)
  }
  for (const h of holes) {
    const hp = h[0] as Pt
    let best: { ring: Ring; holes: Ring[] } | undefined
    for (const o of outers) {
      if (locate(hp[0], hp[1], o.ring) === 0) continue
      if (!best || Math.abs(ringArea(o.ring)) < Math.abs(ringArea(best.ring))) best = o
    }
    best?.holes.push(h)
  }

  // Start each ring at the first turn (in generation order) it contains.
  const rotate = (r: Ring): Ring => {
    const n = r.length - 1
    for (const t of turns) {
      const k = pointKey(t)
      for (let i = 0; i < n; i++) if (pointKey(r[i] as Pt) === k) return [...r.slice(i, n), ...r.slice(0, i), r[i] as Pt]
    }
    return r
  }
  return outers.map((o) => [rotate(o.ring), ...o.holes.map(rotate)])
}

/** Argument depth, checked in ret and re-read in run from the argument type. */
const depth = (name: string, a: Arg[], pointError = 43) => geomDepth(name, a[0]!.type, pointError)

function oneArg(name: string, ret: CHType, run: (v: unknown, d: number) => unknown, pointError = 43): ScalarDef {
  return {
    args: [1, 1],
    ret: (a) => {
      if (a.length !== 1) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      depth(name, a, pointError)
      return ret
    },
    run: (v, a) => run(v[0], depth(name, a, pointError)),
  }
}

function twoArgs(name: string, ret: CHType, run: (v: unknown[], a: Arg[]) => unknown): ScalarDef {
  return {
    args: [2, 2],
    ret: (a) => {
      if (a.length !== 2) throw new CHError(42, `Number of arguments for function ${name} doesn't match: passed ${a.length}`)
      for (const x of a) geomDepth(name, x.type)
      return ret
    },
    run: (v, a) => run(v, a),
  }
}

const sumRings = (m: MPoly, f: (r: Ring) => number) => m.reduce((s, p) => s + p.reduce((t, r) => t + f(r), 0), 0)

// ---- functions -------------------------------------------------------------

export const POLYGON_FUNCTIONS: Record<string, ScalarDef> = {
  polygonAreaCartesian: oneArg('polygonAreaCartesian', F64, (v, d) => sumRings(toMPoly(v, d), ringArea)),
  polygonAreaSpherical: oneArg('polygonAreaSpherical', F64, (v, d) => sumRings(toMPoly(v, d), sphericalRingArea)),
  polygonPerimeterCartesian: oneArg('polygonPerimeterCartesian', F64, (v, d) => sumRings(toMPoly(v, d), ringPerimeter)),
  polygonConvexHullCartesian: oneArg(
    'polygonConvexHullCartesian',
    POLYGON_TYPE,
    (v, d) => {
      const pts: Pt[] = []
      for (const p of toMPoly(v, d)) for (const r of p) for (const q of r) pts.push(q)
      return [convexHull(pts)]
    },
    36
  ),
  polygonsWithinCartesian: twoArgs('polygonsWithinCartesian', U8, (v, a) => {
    const A = correctMPoly(toMPoly(v[0], geomDepth('polygonsWithinCartesian', (a[0] as Arg).type)))
    const B = correctMPoly(toMPoly(v[1], geomDepth('polygonsWithinCartesian', (a[1] as Arg).type)))
    return within(A, B) ? 1 : 0
  }),
  polygonsWithinSpherical: twoArgs('polygonsWithinSpherical', U8, (v, a) => {
    const A = correctMPoly(toMPoly(v[0], geomDepth('polygonsWithinSpherical', (a[0] as Arg).type)))
    const B = correctMPoly(toMPoly(v[1], geomDepth('polygonsWithinSpherical', (a[1] as Arg).type)))
    return within(A, B) ? 1 : 0
  }),
  polygonsEqualsCartesian: twoArgs('polygonsEqualsCartesian', U8, (v, a) => {
    const A = correctMPoly(toMPoly(v[0], geomDepth('polygonsEqualsCartesian', (a[0] as Arg).type)))
    const B = correctMPoly(toMPoly(v[1], geomDepth('polygonsEqualsCartesian', (a[1] as Arg).type)))
    return equals(A, B) ? 1 : 0
  }),
  polygonsIntersectCartesian: twoArgs('polygonsIntersectCartesian', U8, (v, a) => {
    const A = correctMPoly(toMPoly(v[0], geomDepth('polygonsIntersectCartesian', (a[0] as Arg).type)))
    const B = correctMPoly(toMPoly(v[1], geomDepth('polygonsIntersectCartesian', (a[1] as Arg).type)))
    return intersects(A, B) ? 1 : 0
  }),
  polygonsIntersectSpherical: twoArgs('polygonsIntersectSpherical', U8, (v, a) => {
    const A = correctMPoly(toMPoly(v[0], geomDepth('polygonsIntersectSpherical', (a[0] as Arg).type)))
    const B = correctMPoly(toMPoly(v[1], geomDepth('polygonsIntersectSpherical', (a[1] as Arg).type)))
    return intersects(A, B) ? 1 : 0
  }),
  polygonsIntersectionCartesian: overlayFn('polygonsIntersectionCartesian', 'planar', 'intersection'),
  polygonsIntersectionSpherical: overlayFn('polygonsIntersectionSpherical', 'spherical', 'intersection'),
  polygonsUnionCartesian: overlayFn('polygonsUnionCartesian', 'planar', 'union'),
  polygonsUnionSpherical: overlayFn('polygonsUnionSpherical', 'spherical', 'union'),
  polygonsSymDifferenceCartesian: overlayFn('polygonsSymDifferenceCartesian', 'planar', 'symdiff'),
  polygonsSymDifferenceSpherical: overlayFn('polygonsSymDifferenceSpherical', 'spherical', 'symdiff'),
}

/** Overlay of two areal arguments; the result is a MultiPolygon. */
function overlayFn(name: string, mode: 'planar' | 'spherical', op: Op): ScalarDef {
  return twoArgs(name, MULTIPOLYGON_TYPE, (v, a) => {
    const A = correctMPoly(toMPoly(v[0], geomDepth(name, (a[0] as Arg).type)))
    const B = correctMPoly(toMPoly(v[1], geomDepth(name, (a[1] as Arg).type)))
    return overlay(mode, op, A, B)
  })
}
