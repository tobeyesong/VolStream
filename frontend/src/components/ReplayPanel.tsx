import { useEffect, useMemo, useState } from 'react'
import { frameCsv, frameIndex, frontIv, type Session, type SessionAction } from '../replay'
import './replay.css'

type Props = {
  session: Session
  dispatch: (action: SessionAction) => void
  simulated: boolean
  onSwitch: () => void
}

const clock = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function download(session: Session, simulated: boolean) {
  const index = frameIndex(session)
  const frame = session.frames[index]
  const csv = frameCsv(frame, session.frames[index - 1] ?? null, simulated)
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = frame.ticker.replace(/[^a-z0-9.-]/gi, '_') + '-' + frame.timestampMs + '.csv'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function ReplayPanel({ session, dispatch, simulated, onSwitch }: Props) {
  const [playing, setPlaying] = useState(false)
  const { frames, cursor } = session
  const index = frameIndex(session)
  const frame = frames[index]
  const last = frames.length - 1
  const series = useMemo(() => frames.map(frontIv), [frames])
  const min = Math.min(...series)
  const span = Math.max(Math.max(...series) - min, 0.0001)
  const x = (i: number) => 5 + (i / Math.max(1, last)) * 390
  const y = (v: number) => 81 - (v - min) * 70 / span
  const path = series.map((value, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(value)).join(' ')
  const change = index > 0 ? (series[index] - series[index - 1]) * 100 : null
  const time = frame ? clock.format(frame.timestampMs) : 'Waiting for data'

  useEffect(() => {
    if (!playing) return
    const id = window.setTimeout(() => {
      if (index < last) dispatch({ type: 'seek', index: index + 1 })
      if (index + 1 >= last) setPlaying(false)
    }, 850)
    return () => window.clearTimeout(id)
  }, [playing, index, last, dispatch])

  function seek(position: number) {
    setPlaying(false)
    dispatch({ type: 'seek', index: position })
  }

  function togglePlayback() {
    if (!playing && index === last) dispatch({ type: 'seek', index: 0 })
    setPlaying(!playing)
  }

  return (
    <aside className="hero-aside replay" aria-label="Surface replay">
      <div className="replay-row">
        <span className="eyebrow">{simulated ? 'Synthetic session' : 'Session replay'}</span>
        <button className="switch-source" onClick={onSwitch}>{import.meta.env.MODE === 'sample' ? 'Open live app' : simulated ? 'Return to live' : 'Try sample replay'}</button>
      </div>
      <div className="replay-row">
        <div>
          <span>Front ATM IV</span>
          <strong>{frame ? (series[index] * 100).toFixed(2) + '%' : '—'}</strong>
        </div>
        <div>
          <span>Since prior frame</span>
          <strong className="change">{change === null ? '—' : (change > 0 ? '+' : '') + change.toFixed(2) + ' pts'}</strong>
        </div>
      </div>
      <div className="replay-plot">
        {last > 0 ? <>
          <svg viewBox="0 0 400 92" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id="replay-fill" x2="0" y2="1">
                <stop stopColor="currentColor" stopOpacity=".42"/>
                <stop offset="1" stopColor="currentColor" stopOpacity="0"/>
              </linearGradient>
            </defs>
            <path d={path + ' L395 92 H5Z'} fill="url(#replay-fill)"/>
            <path d={path} stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" fill="none"/>
            <path d={'M' + x(index) + ' 0v92'} stroke="white" strokeDasharray="3 3" opacity=".7"/>
            <circle cx={x(index)} cy={y(series[index])} r="4" fill="white" stroke="currentColor" strokeWidth="2"/>
          </svg>
          <input type="range" aria-label="Replay frame" aria-valuetext={time + ', front ATM IV ' + (series[index]*100).toFixed(2) + '%'}
            min={0} max={last} value={index} onChange={e => seek(e.currentTarget.valueAsNumber)}/>
        </> : <p>Replay unlocks after two snapshots. Try a 24-frame sample now.</p>}
      </div>
      <div className="replay-row">
        <span>{time}</span>
        <span>{frame ? 'Frame ' + (index + 1) + ' / ' + frames.length : '0 frames'}</span>
      </div>
      <div className="replay-transport">
        <button aria-label="Previous frame" disabled={index <= 0} onClick={() => seek(index - 1)}>‹</button>
        <button disabled={last < 1} onClick={togglePlayback}>{playing ? 'Pause' : index === last ? 'Replay' : 'Play'}</button>
        <button aria-label="Next frame" disabled={index >= last} onClick={() => seek(index + 1)}>›</button>
        <button disabled={cursor === null} onClick={() => { setPlaying(false); dispatch({ type: 'latest' }) }}>Latest</button>
        <button disabled={!frame} onClick={() => download(session, simulated)} aria-label="Download current snapshot as CSV">CSV ↓</button>
      </div>
      <p>{simulated ? 'Simulated prices and volatility. Drag across the chart to trace the spike through all views.'
        : cursor === null ? 'Collecting up to 60 snapshots for this ticker in this tab. Drag the chart to rewind.'
        : 'Viewing a recorded frame. Choose Latest to follow incoming data.'}</p>
    </aside>
  )
}
