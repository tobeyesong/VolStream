import assert from 'node:assert/strict'
import test from 'node:test'
import { Color } from 'three'
import {
  buildHeatmap, buildSurfaceSummary, buildTermStructure, colorByIvChange, colorByMidPrice, sampleScenePoints,
} from '../src/surface.ts'
import {
  HISTORY_LIMIT, frameCsv, frameIndex, frontIv, pointIdentity, sampleSession, updateSession,
} from '../src/replay.ts'

const front = '2025-01-10'
const back = '2025-01-17'
const empty = { frames: [], cursor: null }

function point(strike, impliedVol, expirationDate = front) {
  return {
    strike, impliedVol, expirationDate, moneyness: strike / 100, timeToExpiry: 0.01,
    optionPrice: 2.5, contractSymbol: null, bid: null, ask: null, lastPrice: null,
    volume: 0, openInterest: null, delta: null, gamma: null, lastTradeTime: null,
  }
}

function frame(timestampMs, points = [point(100, 0.25)], ticker = 'TEST') {
  return {
    ticker, timestampMs, points, spotPrice: 100,
    expirations: [...new Set(points.map(p => p.expirationDate))],
  }
}

const receive = (state, frame) => updateSession(state, { type: 'receive', frame })
const seek = (state, index) => updateSession(state, { type: 'seek', index })

test('history admits only nonempty, finite, strictly newer snapshots', () => {
  assert.equal(frameIndex(empty), -1)
  const initial = receive(empty, frame(1000))
  for (const rejected of [frame(1001, []), frame(NaN), frame(Infinity), frame(1000), frame(999)]) {
    assert.equal(receive(initial, rejected), initial)
  }
  const next = receive(initial, frame(1001))
  assert.equal(frameIndex(next), 1)
  assert.equal(initial.frames.length, 1)
  assert.equal(seek(next, -1), next)
  assert.equal(seek(next, 2), next)
})

test('a new ticker starts fresh even if its clock precedes the prior ticker', () => {
  const paused = seek(receive(empty, frame(50)), 0)
  const next = frame(10, [point(100, 0.30)], 'OTHER')
  assert.deepEqual(receive(paused, next), { frames: [next], cursor: null })
})

test('a paused timestamp stays pinned until eviction, then clamps to the oldest frame', () => {
  let session = empty
  for (let i = 0; i < HISTORY_LIMIT; i++) session = receive(session, frame(i))
  const paused = seek(session, 1)
  const rolled = receive(paused, frame(HISTORY_LIMIT))
  assert.equal(rolled.frames.length, HISTORY_LIMIT)
  assert.equal(rolled.cursor, 1)
  assert.equal(frameIndex(rolled), 0)
  const clamped = receive(rolled, frame(HISTORY_LIMIT + 1))
  assert.equal(clamped.cursor, 2)
  assert.equal(frameIndex(clamped), 0)
  const live = receive(updateSession(clamped, { type: 'latest' }), frame(HISTORY_LIMIT + 2))
  assert.equal(live.cursor, null)
  assert.equal(frameIndex(live), HISTORY_LIMIT - 1)
})

test('front IV selects the closest strike only within the earliest expiry', () => {
  const points = [point(100, 0.1, back), point(90, 0.2), point(102, 0.3)]
  assert.equal(frontIv(frame(1, points)), 0.3)
  assert.equal(frontIv(frame(1, points.reverse())), 0.3)
})

test('the sample is reproducible, clearly synthetic, and contains a temporary IV spike', () => {
  const sample = sampleSession()
  assert.deepEqual(sample, sampleSession())
  const { frames } = sample
  assert.equal(frames.length, 24)
  const peak = frontIv(frames[frameIndex(sample)])
  assert.ok(peak > frontIv(frames[0]) + 0.1)
  assert.ok(peak > frontIv(frames.at(-1)) + 0.1)
  for (const [index, snapshot] of frames.entries()) {
    assert.equal(snapshot.ticker, 'DEMO')
    assert.equal(snapshot.timestampMs, frames[0].timestampMs + index * 30_000)
    assert.equal(snapshot.points.length, 126)
    assert.equal(new Set(snapshot.points.map(pointIdentity)).size, 126)
    for (const p of snapshot.points) {
      assert.ok(p.impliedVol > 0 && Number.isFinite(p.impliedVol))
      assert.ok(p.optionPrice >= 0 && Number.isFinite(p.optionPrice))
      assert.equal(p.volume, null)
      assert.equal(p.delta, null)
    }
  }
  const csv = frameCsv(frames[0], null, true)
  assert.equal(csv.split('\r\n').length, 127)
  assert.match(csv, /\r\n"Synthetic","DEMO",/)
})

// These fixtures use simple text values. Quoted fields with special characters
// are checked against the raw output separately.
function rows(current, previous) {
  const [header, ...lines] = frameCsv(current, previous, false).split('\r\n')
  const fields = header.split(',')
  return lines.map(line => {
    const values = line.split(',').map(value => value.replace(/^"|"$/g, ''))
    assert.equal(values.length, fields.length)
    return Object.fromEntries(fields.map((name, index) => [name, values[index]]))
  })
}

test('CSV matches by expiry and strike despite reordering and retains signed IV points', () => {
  const prior = frame(1000, [point(100, 0.2), point(100, 0.5, back), point(90, 0.4)])
  const current = frame(2000, [point(100, 0.47, back), point(100, 0.25), point(90, 0.4)])
  const [down, up, flat] = rows(current, prior)
  assert.equal(down.source, 'Yahoo Finance')
  assert.equal(down.as_of_utc, '1970-01-01T00:00:02.000Z')
  assert.equal(down.prior_utc, '1970-01-01T00:00:01.000Z')
  assert.equal(Number(down.iv_percent), 47)
  assert.equal(Number(down.iv_change_pts), -3)
  assert.equal(Number(up.iv_change_pts), 5)
  assert.notEqual(flat.iv_change_pts, '')
  assert.equal(Number(flat.iv_change_pts), 0)
  assert.equal(up.bid, '')
  assert.equal(up.volume, '0')
})

test('CSV never compares unrelated strikes, expiries, tickers or missing history', () => {
  const current = frame(2000)
  for (const prior of [null, frame(1000, [point(99, 0.2)]), frame(1000, [point(100, 0.2, back)]),
    frame(1000, [point(100, 0.2)], 'OTHER')]) {
    const [row] = rows(current, prior)
    assert.equal(row.prior_utc, '')
    assert.equal(row.iv_change_pts, '')
  }
})

test('CSV escapes quotes and commas and neutralizes formula-like ticker text', () => {
  const csv = frameCsv(frame(0, [point(100, 0.2)], ' =SUM("x",1)'), null, false)
  assert.ok(csv.includes(`"' =SUM(""x"",1)"`))
})

test('standard and adjusted contracts at the same strike keep distinct histories', () => {
  const standard = { ...point(100, 0.20), contractSymbol: 'ABC250110C00100000' }
  const adjusted = { ...point(100, 0.70), contractSymbol: 'ABC1250110C00100000' }
  const prior = frame(1, [standard, adjusted])
  const current = frame(2, [{ ...adjusted, impliedVol: 0.68 }, { ...standard, impliedVol: 0.25 }])
  const [a, b] = rows(current, prior)
  assert.equal(a.contract_symbol, adjusted.contractSymbol)
  assert.equal(b.contract_symbol, standard.contractSymbol)
  assert.equal(a.iv_change_pts, '-2')
  assert.equal(b.iv_change_pts, '5')
  assert.equal(rows(frame(3), current)[0].iv_change_pts, '')
  assert.equal(pointIdentity({ ...standard, contractSymbol: '  abc250110c00100000 ' }), pointIdentity(standard))
})

test('three.js parses the scene colors for changing IV and premium', () => {
  const hex = color => new Color(color).getHexString()
  assert.equal(hex(colorByIvChange(0.5, 1)), 'e53c2a')
  assert.equal(hex(colorByIvChange(-0.5, 1)), '41af74')
  assert.equal(hex(colorByIvChange(null, 1)), 'c8d6da')
  assert.equal(hex(colorByMidPrice(0.3, 0, 1)), '39dc91')
})

test('sparse surfaces retain only populated expiry and strike labels', () => {
  const snapshot = { ...frame(1, [point(120, 0.3)]), expirations: [front, back] }
  const map = buildHeatmap(snapshot)
  assert.deepEqual(map.expiries, [front])
  assert.deepEqual(map.moneynessLabels, ['120%'])
  assert.deepEqual(map.cells, [[0.3]])
  const summary = buildSurfaceSummary(snapshot)
  assert.equal(summary.expiryCount, 1)
  assert.match(summary.narrative, /two expiries/)
  const thin = frame(1, [point(100, 0.2), point(100.04, 0.3), point(101, 0.28)])
  assert.equal(new Set(buildHeatmap(thin).moneynessLabels).size, 3)
  assert.equal(buildHeatmap(thin, 1).cells.length, 1)
})

test('term structure and front IV agree across unsorted expiry rows', () => {
  const snapshot = frame(1, [point(110, 0.9, back), point(100, 0.25, back), point(99, 0.22)])
  const term = buildTermStructure(snapshot)
  assert.deepEqual(term.map(p => p.y), [0.22, 0.25])
  assert.equal(term[0].y, frontIv(snapshot))
  assert.equal(term[0].y, buildSurfaceSummary(snapshot).frontAtmIv)
})

test('scene sample reserves a pin and sparse expiries without exceeding the point budget', () => {
  const dense = Array.from({ length: 479 }, (_, i) => point(80 + i / 12, 0.2))
  const sparse = point(100, 0.8, back)
  const points = [...dense, sparse]
  const sample = sampleScenePoints(points, { ...points[1] })
  assert.equal(sample.length, 240)
  assert.equal(new Set(sample).size, 240)
  assert.ok(sample.includes(sparse))
  assert.ok(sample.includes(points[1]))
  assert.ok(sample.includes(dense[0]) && sample.includes(dense.at(-1)))
  const missing = point(149, 0.6)
  assert.equal(sampleScenePoints(points, missing).includes(missing), false)
})
