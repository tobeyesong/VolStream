import type { SurfacePoint, SurfaceSnapshot } from './types.ts'

export const HISTORY_LIMIT = 60

// A null cursor follows the feed. A time cursor stays on the original frame
// while other frames arrive and the front of the window rolls off.
export type Session = { frames: SurfaceSnapshot[]; cursor: number | null }

export type SessionAction =
  | { type: 'receive'; frame: SurfaceSnapshot }
  | { type: 'seek'; index: number }
  | { type: 'latest' }

export function frameIndex({ frames, cursor }: Session): number {
  return cursor === null ? frames.length - 1 : frames.findIndex(frame => frame.timestampMs === cursor)
}

export function updateSession(state: Session, action: SessionAction): Session {
  switch (action.type) {
    case 'latest':
      return { ...state, cursor: null }
    case 'seek': {
      const frame = state.frames[action.index]
      return frame ? { ...state, cursor: frame.timestampMs } : state
    }
    case 'receive': {
      const last = state.frames.at(-1)
      const frame = action.frame
      if (!frame.points.length || !Number.isFinite(frame.timestampMs)) return state
      if (!last || last.ticker !== frame.ticker) return { frames: [frame], cursor: null }
      if (last.timestampMs >= frame.timestampMs) return state
      const frames = [...state.frames, frame].slice(-HISTORY_LIMIT)
      const cursor = state.cursor === null ? null : Math.max(frames[0].timestampMs, state.cursor)
      return { frames, cursor }
    }
  }
}

export function pointIdentity(point: Pick<SurfacePoint, 'expirationDate' | 'strike' | 'contractSymbol'>): string {
  // Adjusted and standard contracts can share a strike and expiration date.
  const symbol = point.contractSymbol?.trim().toUpperCase()
  return symbol ? 'symbol:' + symbol : point.expirationDate + ':' + point.strike
}

export function frontIv(frame: SurfaceSnapshot): number {
  const nearest = frame.points.reduce((best, point) => {
    if (point.expirationDate !== best.expirationDate) {
      return point.expirationDate < best.expirationDate ? point : best
    }
    return Math.abs(point.moneyness - 1) < Math.abs(best.moneyness - 1) ? point : best
  })
  return nearest.impliedVol
}

// A fictional instrument with a short-lived front-expiry spike. Never use
// a real ticker or real timestamps for the simulated quote series.
export function sampleSession(): Session {
  const start = Date.UTC(2025, 0, 6, 15, 0)
  const days = [4, 11, 18, 32, 60, 95]
  const expirations = days.map(d => new Date(start + d * 86400000).toISOString().slice(0, 10))
  const frames = Array.from({ length: 24 }, (_, frame) => {
    const shock = Math.exp(-(((frame - 10) / 3.7) ** 2))
    const spotPrice = 100 + Math.sin(frame / 3) - 2.4 * shock
    const points = days.flatMap((d, row) => Array.from({ length: 21 }, (_, i) => {
      const strike = 80 + 2 * i
      const moneyness = strike / spotPrice
      const timeToExpiry = (d - frame / 2880) / 365
      const x = moneyness - 1
      const impliedVol = 0.21 + x * x * 1.9 - x * 0.22 + d * 0.0004 +
        0.18 * shock * Math.exp(-row / 1.45) * (1 - x) + 0.006 * Math.sin(i + frame / 2)
      // Illustrative premiums only. No fabricated trading activity or Greeks.
      const optionPrice = Math.max(spotPrice - strike, 0) +
        0.4 * spotPrice * impliedVol * Math.sqrt(timeToExpiry) * Math.exp(-Math.abs(x) * 14)
      return {
        strike, moneyness, timeToExpiry, impliedVol, optionPrice,
        expirationDate: expirations[row], contractSymbol: null,
        bid: null, ask: null, lastPrice: null, volume: null, openInterest: null,
        lastTradeTime: null, delta: null, gamma: null,
      }
    }))
    return { ticker: 'DEMO', spotPrice, timestampMs: start + frame * 30000, expirations, points }
  })
  return { frames, cursor: frames[10].timestampMs }
}

function csvField(value: string | number | null): string {
  if (value === null) return ''
  if (typeof value === 'number') return String(value)
  const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"', '""') + '"'
}

export function frameCsv(frame: SurfaceSnapshot, previous: SurfaceSnapshot | null, simulated: boolean) {
  const prior = new Map(previous?.ticker === frame.ticker
    ? previous.points.map(point => [pointIdentity(point), point.impliedVol]) : [])
  const headers = 'source,ticker,as_of_utc,spot,expiry,strike,moneyness,iv_percent,prior_utc,iv_change_pts,mark,bid,ask,volume,open_interest,delta,gamma,contract_symbol'
  const rows = frame.points.map(point => {
    const old = prior.get(pointIdentity(point))
    return [
      simulated ? 'Synthetic' : 'Yahoo Finance', frame.ticker, new Date(frame.timestampMs).toISOString(),
      frame.spotPrice, point.expirationDate, point.strike, point.moneyness, Number((point.impliedVol * 100).toFixed(4)),
      old === undefined || !previous ? null : new Date(previous.timestampMs).toISOString(),
      old === undefined ? null : Number(((point.impliedVol - old) * 100).toFixed(4)),
      point.optionPrice, point.bid, point.ask, point.volume, point.openInterest, point.delta, point.gamma,
      point.contractSymbol ?? null,
    ].map(csvField).join(',')
  })
  return [headers, ...rows].join('\r\n')
}
