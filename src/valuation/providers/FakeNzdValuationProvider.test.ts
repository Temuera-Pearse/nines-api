import { describe, expect, it } from 'vitest'
import { FakeNzdValuationProvider } from './FakeNzdValuationProvider.js'

const now = new Date('2026-02-03T04:05:06.000Z')

describe('FakeNzdValuationProvider', () => {
  it('implements the vendor-neutral interface deterministically with allowlisted metadata', async () => {
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'usd', quoteCurrency: 'nzd',
      rateDecimal: '1.6847382900', metadata: { source: 'fixture', secret: 'discard-me', count: 4 } }],
    () => now)
    const input = { baseAsset: 'USD', quoteCurrency: 'NZD', correlationId: 'corr-1' }
    const first = await provider.getRateObservation(input)
    const second = await provider.getRateObservation(input)
    expect(first).toEqual(second)
    expect(first).toMatchObject({ provider: 'fake', baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.68473829', providerReference: 'fake-usd-nzd-2026-02-03T04:05:06.000Z',
      metadata: { source: 'fixture' } })
  })

  it('supports unavailable pairs and deterministic provider failure/recovery', async () => {
    const provider = new FakeNzdValuationProvider([], () => now)
    await expect(provider.getRateObservation({ baseAsset: 'BTC', quoteCurrency: 'NZD',
      correlationId: 'corr' })).rejects.toThrow(/unavailable/)
    provider.failWith(new Error('configured outage'))
    await expect(provider.getRateObservation({ baseAsset: 'USD', quoteCurrency: 'NZD',
      correlationId: 'corr' })).rejects.toThrow('configured outage')
    provider.recover()
    await expect(provider.getRateObservation({ baseAsset: 'USD', quoteCurrency: 'NZD',
      correlationId: 'corr' })).rejects.toThrow(/unavailable/)
  })

  it('preserves an explicit null when no globally unique provider reference exists', async () => {
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.6', observedAt: now, providerReference: null }])
    await expect(provider.getRateObservation({ baseAsset: 'USD', quoteCurrency: 'NZD',
      correlationId: 'corr' })).resolves.toMatchObject({ providerReference: null })
  })
})
