import type { Instrument } from './types.ts'

// Only exact symbols or a deliberate choice should override a typed symbol.
// A one-letter ticker like T must not resolve to the first matching fund name.
export function matchInstrument(query: string, choices: Instrument[]): string | null {
  const symbol = query.trim().toUpperCase()
  if (!symbol) return null
  const exact = choices.find(item => item.ticker.toUpperCase() === symbol) ??
    choices.find(item => item.name.toUpperCase() === symbol)
  if (exact) return exact.ticker
  if (symbol.length >= 3) {
    const company = choices.find(item => item.name.toUpperCase().startsWith(symbol))
    if (company) return company.ticker
  }
  return /^\^?[A-Z0-9][A-Z0-9.-]{0,14}$/.test(symbol) ? symbol : null
}

// Cover both connection time and reading the body. A stalled poll must release
// the busy flag before the next 30 s tick, without aborting subsequent polls.
export async function withDeadline<T>(
  load: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
  milliseconds = 28_000,
): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (parent?.aborted) cancel()
  else parent?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, milliseconds)
  try {
    return await load(controller.signal)
  } catch (error) {
    if (controller.signal.aborted && !parent?.aborted) {
      throw new Error('The market data request timed out. Please try again.')
    }
    throw error
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', cancel)
  }
}
