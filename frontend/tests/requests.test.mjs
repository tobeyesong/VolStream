import test from 'node:test'
import assert from 'node:assert/strict'
import { matchInstrument, withDeadline } from '../src/requests.ts'

const items = [
  { ticker: 'SPY', name: 'SPDR Trust' },
  { ticker: 'AAPL', name: 'Apple Inc.' },
  { ticker: 'QQQ', name: 'Invesco QQQ Trust' },
  { ticker: 'TSLA', name: 'Tesla Inc.' },
]

test('short and newly typed symbols never select unrelated company substrings', () => {
  for (const symbol of ['T', 'A', 'V', 'META', 'BRK-B', '^GSPC']) {
    assert.equal(matchInstrument(' ' + symbol.toLowerCase(), items), symbol)
  }
  assert.equal(matchInstrument('T', [...items, {ticker:'T', name:'AT&T'}]), 'T')
  assert.equal(matchInstrument('Tesla', items), 'TSLA')
  assert.equal(matchInstrument('Apple', items), 'AAPL')
  assert.equal(matchInstrument('TSL', [...items,{ticker:'TSL',name:'Else'}]), 'TSL')
  assert.equal(matchInstrument('invalid/path', items), null)
})

const stalled = signal => new Promise((_, reject) => {
  signal.throwIfAborted()
  signal.addEventListener('abort', () => reject(signal.reason), {once:true})
})

test('a stalled response times out without disabling the next poll', async () => {
  const parent = new AbortController()
  await assert.rejects(withDeadline(stalled, parent.signal, 5), /timed out/)
  assert.equal(await withDeadline(async signal => signal.aborted, parent.signal), false)
})

test('unmount and ticker changes cancel active or queued requests quietly', async () => {
  const parent = new AbortController()
  const pending = withDeadline(stalled, parent.signal)
  parent.abort()
  await assert.rejects(pending, {name:'AbortError'})
  await assert.rejects(withDeadline(stalled, parent.signal), {name:'AbortError'})
})
