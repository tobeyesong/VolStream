import type { CurvePoint, HeatmapMatrix, SurfacePoint, SurfaceSnapshot, SurfaceSummary } from './types'
import { pointIdentity } from './replay.ts'

const DEFAULT_BUCKET_COUNT = 10
const MAX_SCENE_POINTS = 240

function getFrontExpiry(points: SurfacePoint[]): string {
  return [...new Set(points.map((point) => point.expirationDate))].sort()[0] ?? ''
}

function expiryRows(points: SurfacePoint[]) {
  const rows = new Map<string, SurfacePoint[]>()
  for (const point of points) {
    const row = rows.get(point.expirationDate)
    if (row) row.push(point)
    else rows.set(point.expirationDate, [point])
  }
  return [...rows.entries()].sort(([left], [right]) => left.localeCompare(right))
}

function average(values: number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const midpoint = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[midpoint - 1]! + sorted[midpoint]!) / 2
    : sorted[midpoint]!
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function bucketCurvePoints(points: CurvePoint[], minBuckets = 10, maxBuckets = 18): CurvePoint[] {
  if (points.length <= maxBuckets) {
    return points
  }

  const xMin = Math.min(...points.map((point) => point.x))
  const xMax = Math.max(...points.map((point) => point.x))
  const span = Math.max(xMax - xMin, 0.0001)
  const bucketCount = clamp(Math.round(Math.sqrt(points.length) * 1.5), minBuckets, maxBuckets)
  const buckets: CurvePoint[][] = Array.from({ length: bucketCount }, () => [])

  for (const point of points) {
    const ratio = (point.x - xMin) / span
    const bucketIndex = clamp(Math.floor(ratio * bucketCount), 0, bucketCount - 1)
    buckets[bucketIndex]!.push(point)
  }

  return buckets
    .filter((bucket) => bucket.length > 0)
    .map((bucket) => {
      const x = median(bucket.map((point) => point.x))
      const y = median(bucket.map((point) => point.y))
      return {
        label: bucket[Math.floor(bucket.length / 2)]!.label,
        x,
        y,
      }
    })
}

function buildSkewCurve(points: SurfacePoint[]): CurvePoint[] {
  const rawCurve = [...points]
    .sort((left, right) => left.moneyness - right.moneyness)
    .map((point) => ({
      label: `${(point.moneyness * 100).toFixed(0)}%`,
      x: point.moneyness,
      y: point.impliedVol,
    }))

  return bucketCurvePoints(rawCurve)
}

function getNearestByMoneyness(points: SurfacePoint[], targetMoneyness: number, tolerance = 0.045): SurfacePoint | null {
  if (points.length === 0) {
    return null
  }

  const nearest = points.reduce((best, point) =>
    Math.abs(point.moneyness - targetMoneyness) < Math.abs(best.moneyness - targetMoneyness) ? point : best,
  )

  if (!nearest || Math.abs(nearest.moneyness - targetMoneyness) > tolerance) {
    return null
  }

  return nearest
}

export function buildSurfaceSummary(snapshot: SurfaceSnapshot): SurfaceSummary {
  const frontExpiry = getFrontExpiry(snapshot.points)
  const frontPoints = snapshot.points.filter((point) => point.expirationDate === frontExpiry)
  const frontAtmPoint = getNearestByMoneyness(frontPoints, 1, Infinity)
  const termStructure = buildTermStructure(snapshot)
  const termSlope = termStructure.length > 1 ? termStructure.at(-1)!.y - termStructure[0].y : 0

  let narrative = 'The nearest strikes at the first and last expiries differ by at most four IV points.'
  if (termStructure.length < 2) {
    narrative = 'At least two expiries are needed to compare the term structure.'
  } else if (!frontAtmPoint || Math.abs(frontAtmPoint.moneyness - 1) > 0.045) {
    narrative = 'The closest front strike is more than 4.5% from spot. ATM comparisons may be unreliable.'
  } else if (termSlope > 0.04) {
    narrative = 'Implied volatility is higher at the last expiry than at the first.'
  } else if (termSlope < -0.04) {
    narrative = 'Implied volatility is higher at the first expiry than at the last.'
  }

  return {
    frontExpiry,
    frontAtmIv: frontAtmPoint?.impliedVol ?? 0,
    pointCount: snapshot.points.length,
    expiryCount: termStructure.length,
    narrative,
  }
}

export function buildHeatmap(snapshot: SurfaceSnapshot, bucketCount = DEFAULT_BUCKET_COUNT): HeatmapMatrix {
  if (snapshot.points.length === 0) {
    return {
      expiries: [],
      moneynessLabels: [],
      cells: [],
      minIv: 0,
      maxIv: 0,
    }
  }

  const expiries = [...new Set(snapshot.points.map(point => point.expirationDate))].sort().slice(0, 6)
  const selectedPoints = snapshot.points.filter((point) => expiries.includes(point.expirationDate))
  const moneynessValues = selectedPoints.map((point) => point.moneyness)
  const ivValues = selectedPoints.map((point) => point.impliedVol)
  const minMoneyness = Math.min(...moneynessValues)
  const maxMoneyness = Math.max(...moneynessValues)
  const minIv = Math.min(...ivValues)
  const maxIv = Math.max(...ivValues)
  // Preserve the observed strikes on sparse chains instead of repeating labels.
  const levels = [...new Set(moneynessValues)].sort((a, b) => a - b)
  const count = Math.max(1, Math.min(levels.length, Math.floor(bucketCount)))
  const step = count > 1 ? (maxMoneyness - minMoneyness) / (count - 1) : 0
  const centers = count === levels.length ? levels :
    Array.from({ length: count }, (_, i) => minMoneyness + i * step)
  const labels = (digits: number) => centers.map(value => (value * 100).toFixed(digits) + '%')
  let bucketLabels = labels(0)
  for (let digits = 1; digits <= 6 && new Set(bucketLabels).size < count; digits++) {
    bucketLabels = labels(digits)
  }

  const buckets: number[][][] = Array.from({ length: count }, () =>
    Array.from({ length: expiries.length }, () => [] as number[]),
  )

  for (const point of selectedPoints) {
    const expiryIndex = expiries.indexOf(point.expirationDate)
    if (expiryIndex === -1) {
      continue
    }
    const bucketIndex = count === levels.length
      ? levels.indexOf(point.moneyness)
      : step <= 0 ? 0 : clamp(Math.round((point.moneyness - minMoneyness) / step), 0, count - 1)
    buckets[bucketIndex][expiryIndex].push(point.impliedVol)
  }

  return {
    expiries,
    moneynessLabels: bucketLabels,
    cells: buckets.map((row) => row.map((cell) => (cell.length ? average(cell) : null))),
    minIv,
    maxIv,
  }
}

export function buildTermStructure(snapshot: SurfaceSnapshot): CurvePoint[] {
  return buildTermStructureForMoneyness(snapshot, 1, Infinity)
}

export function buildFrontExpirySkew(snapshot: SurfaceSnapshot): CurvePoint[] {
  const frontExpiry = getFrontExpiry(snapshot.points)
  return buildSkewForExpiry(snapshot, frontExpiry)
}

export function buildSkewForExpiry(snapshot: SurfaceSnapshot, expirationDate: string): CurvePoint[] {
  return buildSkewCurve(snapshot.points.filter((point) => point.expirationDate === expirationDate))
}

export function buildTermStructureForMoneyness(
  snapshot: SurfaceSnapshot,
  targetMoneyness: number,
  tolerance = 0.045,
): CurvePoint[] {
  return expiryRows(snapshot.points)
    .map(([expirationDate, points]) => {
      const nearestPoint = getNearestByMoneyness(points, targetMoneyness, tolerance)
      return nearestPoint
        ? {
            label: expirationDate.slice(5),
            x: nearestPoint.timeToExpiry,
            y: nearestPoint.impliedVol,
          }
        : null
    })
    .filter((point): point is CurvePoint => point !== null)
}

export function buildNotableContracts(snapshot: SurfaceSnapshot): SurfacePoint[] {
  return [...snapshot.points]
    .sort((left, right) => right.impliedVol - left.impliedVol)
    .slice(0, 6)
}

export function sampleScenePoints(points: SurfacePoint[], pinned?: SurfacePoint | null): SurfacePoint[] {
  if (points.length <= MAX_SCENE_POINTS) {
    return points
  }

  // Allocate a point per expiry before assigning another to any dense chain.
  // Reserve the pin explicitly so the scene cannot lose the current contract.
  const key = pinned && pointIdentity(pinned)
  const selected = key ? points.find(point => pointIdentity(point) === key) : null
  const sampled = selected ? [selected] : []
  const rows = expiryRows(points).map(([, row]) => ({
    points: row.filter(point => point !== selected).sort((a, b) => a.strike - b.strike),
    count: 0,
  }))
  let remaining = MAX_SCENE_POINTS - sampled.length
  while (remaining > 0 && rows.some(row => row.count < row.points.length)) {
    for (const row of rows) {
      if (row.count < row.points.length) {
        row.count++
        if (--remaining === 0) break
      }
    }
  }
  for (const row of rows) {
    for (let i = 0; i < row.count; i++) {
      const fraction = row.count === 1 ? 0.5 : i / (row.count - 1)
      sampled.push(row.points[Math.round(fraction * (row.points.length - 1))])
    }
  }
  return sampled
}

// Three r162 requires comma-separated HSL components.
export function colorByIvChange(change: number | null, maxAbs: number): string {
  if (change === null) {
    return '#c8d6da'
  }

  const ratio = Math.min(Math.abs(change) / Math.max(maxAbs, 0.01), 1)
  if (change > 0) {
    return `hsl(${10 - ratio * 8},78%,${62 - ratio * 18}%)`
  }
  if (change < 0) {
    return `hsl(${154 - ratio * 12},46%,${54 - ratio * 14}%)`
  }
  return '#dbe7ea'
}

export function colorByMidPrice(optionPrice: number, minPrice: number, maxPrice: number): string {
  const span = Math.max(maxPrice - minPrice, 0.001)
  const ratio = (optionPrice - minPrice) / span
  const hue = 198 - ratio * 152
  return `hsl(${hue},70%,${58 - ratio * 12}%)`
}
