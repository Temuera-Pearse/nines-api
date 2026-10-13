import type { Pool, PoolClient, QueryResult } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { createSilentLogger } from '../../shared/observability/logger.js'
import type { ValuationRateObservation } from '../domain/ValuationRateObservation.js'
import { VALUATION_RATE_POLICY_VERSION,
  type ValuationRateSelection } from '../domain/ValuationRateObservation.js'
import type { ValuationRateObservationRepository } from '../infrastructure/ValuationRateObservationRepository.js'
import { FakeNzdValuationProvider } from '../providers/FakeNzdValuationProvider.js'
import { ValuationRateLookupService } from './ValuationRateLookupService.js'
import { ValuationRateRefreshService } from './ValuationRateRefreshService.js'

class MemoryRepository implements ValuationRateObservationRepository {
  readonly observations: ValuationRateObservation[] = []
  async store(observation: ValuationRateObservation) {
    const existing = this.observations.find(({ fingerprint }) => fingerprint === observation.fingerprint)
    if (existing) return { observation: existing, inserted: false }
    this.observations.push(observation)
    return { observation, inserted: true }
  }
  async findLatestValid(selection: ValuationRateSelection, base: string, quote: string, at: string,
    _executor?: unknown, maximumAgeSeconds?: number) {
    return this.matching(selection, base, quote)
      .find((item) => item.observedAt <= at && item.receivedAt <= at && item.validUntil > at &&
        (maximumAgeSeconds === undefined ||
          new Date(item.observedAt).getTime() + maximumAgeSeconds * 1_000 > new Date(at).getTime())) ?? null
  }
  async findLatest(selection: ValuationRateSelection, base: string, quote: string, at: string,
    _executor?: unknown, maximumAgeSeconds?: number) {
    return this.matching(selection, base, quote)
      .find((item) => item.observedAt <= at && item.receivedAt <= at &&
        (maximumAgeSeconds === undefined ||
          new Date(item.observedAt).getTime() + maximumAgeSeconds * 1_000 > new Date(at).getTime())) ?? null
  }
  async findById(id: string) { return this.observations.find((item) => item.id === id) ?? null }
  private matching(selection: ValuationRateSelection, base: string, quote: string) {
    return this.observations.filter((item) => item.provider === selection.provider &&
      item.policyVersion === selection.policyVersion && item.baseAsset === base &&
      item.quoteCurrency === quote)
      .sort((left, right) => right.observedAt.localeCompare(left.observedAt))
  }
}

function transactionPool(onConnect?: () => void): Pool {
  const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 } as unknown as QueryResult)),
    release: vi.fn() } as unknown as PoolClient
  return { connect: vi.fn(async () => { onConnect?.(); return client }) } as unknown as Pool
}

describe('valuation refresh and cached lookup services', () => {
  const scope = { provider: 'fake', policyVersion: VALUATION_RATE_POLICY_VERSION }
  it('calls the external provider before opening a transaction and deduplicates identical refreshes', async () => {
    const now = new Date('2026-03-01T12:00:00.000Z')
    let connected = false
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.68473829', observedAt: now, providerReference: 'fixed-ref' }], () => now)
    const original = provider.getRateObservation.bind(provider)
    provider.getRateObservation = vi.fn(async (input) => {
      expect(connected).toBe(false)
      return original(input)
    })
    const repository = new MemoryRepository()
    const service = new ValuationRateRefreshService(transactionPool(() => { connected = true }),
      repository, provider, 3600, createSilentLogger(), () => now, () => `id-${repository.observations.length + 1}`)

    expect(await service.refresh('USD', 'NZD', 'corr-1')).toMatchObject({ status: 'refreshed', inserted: true })
    connected = false
    expect(await service.refresh('USD', 'NZD', 'corr-2')).toMatchObject({ status: 'refreshed', inserted: false })
    expect(repository.observations).toHaveLength(1)
    expect(repository.observations[0].rateDecimal).toBe('1.68473829')
  })

  it('reuses a valid observation, rejects it at expiry, and distinguishes no observation', async () => {
    const observedAt = new Date('2026-03-01T12:00:00.000Z')
    const repository = new MemoryRepository()
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.6842', observedAt }])
    const refresh = new ValuationRateRefreshService(transactionPool(), repository, provider, 3600,
      createSilentLogger(), () => observedAt, () => 'observation-1')
    await refresh.refresh('USD', 'NZD', 'corr')
    const lookup = new ValuationRateLookupService(transactionPool(), repository, createSilentLogger())
    const first = await lookup.find({ ...scope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: new Date('2026-03-01T12:05:00.000Z') })
    const second = await lookup.find({ ...scope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: new Date('2026-03-01T12:51:00.000Z') })
    expect(first.status).toBe('valid')
    expect(second.status).toBe('valid')
    if (first.status === 'valid' && second.status === 'valid') expect(first.observation.id).toBe(second.observation.id)
    expect(await lookup.find({ ...scope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: new Date('2026-03-01T13:00:00.000Z') }))
      .toMatchObject({ status: 'stale', observation: { id: 'observation-1' } })
    expect(await lookup.find({ ...scope, baseAsset: 'BTC', quoteCurrency: 'NZD',
      at: new Date('2026-03-01T12:05:00.000Z') }))
      .toEqual({ status: 'unavailable' })
  })

  it('does not extend or remove historical observations on provider failure', async () => {
    const observedAt = new Date('2026-03-01T12:00:00.000Z')
    const repository = new MemoryRepository()
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.5', observedAt }])
    const refresh = new ValuationRateRefreshService(transactionPool(), repository, provider, 60,
      createSilentLogger(), () => observedAt, () => 'historical')
    await refresh.refresh('USD', 'NZD', 'corr-1')
    const originalValidUntil = repository.observations[0].validUntil
    provider.failWith()
    expect(await refresh.refresh('USD', 'NZD', 'corr-2')).toEqual({ status: 'provider_failure', retryable: true })
    expect(repository.observations).toHaveLength(1)
    expect(repository.observations[0].validUntil).toBe(originalValidUntil)
  })

  it('applies a frozen lookup maximum age without extending stored validity', async () => {
    const observedAt = new Date('2026-03-01T12:00:00.000Z')
    const repository = new MemoryRepository()
    const refresh = new ValuationRateRefreshService(transactionPool(), repository,
      new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
        rateDecimal: '1.5', observedAt }]), 3600, createSilentLogger(),
      () => observedAt, () => 'snapshot-age')
    await refresh.refresh('USD', 'NZD', 'corr')
    const lookup = new ValuationRateLookupService(transactionPool(), repository,
      createSilentLogger())
    expect(await lookup.find({ ...scope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: '2026-03-01T12:10:01.000Z', maximumAgeSeconds: 600 }))
      .toEqual({ status: 'unavailable' })
    expect(await lookup.find({ ...scope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: '2026-03-01T12:10:01.000Z', maximumAgeSeconds: 900 }))
      .toMatchObject({ status: 'valid', observation: { id: 'snapshot-age' } })
  })

  it('appends a later observation without replacing historical evidence', async () => {
    const repository = new MemoryRepository()
    const firstAt = new Date('2026-03-01T12:00:00.000Z')
    const secondAt = new Date('2026-03-01T12:30:00.000Z')
    const first = new ValuationRateRefreshService(transactionPool(), repository,
      new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '1.5',
        observedAt: firstAt, providerReference: 'first' }]), 3600, createSilentLogger(),
      () => firstAt, () => 'first-id')
    const second = new ValuationRateRefreshService(transactionPool(), repository,
      new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '1.6',
        observedAt: secondAt, providerReference: 'second' }]), 3600, createSilentLogger(),
      () => secondAt, () => 'second-id')
    await first.refresh('USD', 'NZD', 'corr-1')
    await second.refresh('USD', 'NZD', 'corr-2')
    expect(repository.observations.map(({ id }) => id)).toEqual(['first-id', 'second-id'])
    expect(await repository.findById('first-id')).toMatchObject({ rateDecimal: '1.5' })
  })

  it('persists but explicitly rejects a stale provider observation', async () => {
    const observedAt = new Date('2026-03-01T12:00:00.000Z')
    const receivedAt = new Date('2026-03-01T13:00:01.000Z')
    const repository = new MemoryRepository()
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.5', observedAt }])
    const refresh = new ValuationRateRefreshService(transactionPool(), repository, provider, 3600,
      createSilentLogger(), () => receivedAt, () => 'stale-evidence')
    expect(await refresh.refresh('USD', 'NZD', 'corr')).toMatchObject({ status: 'stale',
      observation: { id: 'stale-evidence' } })
    expect(repository.observations).toHaveLength(1)
  })

  it('fails closed for unavailable pairs and malformed provider rates', async () => {
    const now = new Date('2026-03-01T12:00:00.000Z')
    const repository = new MemoryRepository()
    const unavailable = new ValuationRateRefreshService(transactionPool(), repository,
      new FakeNzdValuationProvider([]), 60, createSilentLogger(), () => now)
    expect(await unavailable.refresh('USD', 'NZD', 'corr')).toEqual({ status: 'unavailable' })

    const malformedProvider = { providerName: 'neutral-adapter', async getRateObservation() {
      return { provider: 'neutral-adapter', baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '0',
        observedAt: now, providerReference: null, metadata: {} }
    } }
    const malformed = new ValuationRateRefreshService(transactionPool(), repository,
      malformedProvider, 60, createSilentLogger(), () => now)
    expect(await malformed.refresh('USD', 'NZD', 'corr')).toEqual({ status: 'provider_failure', retryable: false })
    expect(repository.observations).toHaveLength(0)
  })
})
