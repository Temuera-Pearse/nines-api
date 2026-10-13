import { describe, expect, it } from 'vitest'
import type { ValuationRateObservation } from '../domain/ValuationRateObservation.js'
import { buildCompletedNzdValuation } from './CompleteNzdValuationService.js'

function observation(overrides: Partial<ValuationRateObservation> = {}): ValuationRateObservation {
  return Object.freeze({
    id: '11111111-1111-4111-8111-111111111111',
    provider: 'historical-rates',
    baseAsset: 'USDC',
    quoteCurrency: 'NZD',
    rateDecimal: '1.625',
    observedAt: '2026-09-01T11:59:00.000Z',
    receivedAt: '2026-09-01T11:59:00.000Z',
    maximumAgeSeconds: 900,
    providerValidUntil: null,
    internalValidUntil: '2026-09-01T12:14:00.000Z',
    validUntil: '2026-09-01T12:14:00.000Z',
    providerReference: 'rate-1',
    policyVersion: 'nzd-valuation-rate-validity-v1',
    metadata: Object.freeze({ source: 'unit' }),
    fingerprint: 'a'.repeat(64),
    createdAt: '2026-09-01T11:59:00.000Z',
    ...overrides,
  })
}

describe('completed NZD valuation evidence builder', () => {
  const input = {
    completionKey: 'funding-nzd-valuation:v1:test:funding-1',
    sourceAsset: 'USDC',
    sourceAmount: '12.345678',
    valuedAt: '2026-09-01T12:00:00.000Z',
    provider: 'historical-rates',
    validityPolicyVersion: 'nzd-valuation-rate-validity-v1',
    rateObservations: [observation()],
  } as const

  it('builds exact evidence with a deterministic business fingerprint', () => {
    const first = buildCompletedNzdValuation(input, {
      id: '22222222-2222-4222-8222-222222222222',
      completedAt: '2026-09-01T13:00:00.000Z',
    })
    const replay = buildCompletedNzdValuation(input, {
      id: '33333333-3333-4333-8333-333333333333',
      completedAt: '2026-09-02T13:00:00.000Z',
    })
    expect(first).toMatchObject({ grossNzdAmount: '20.06172675',
      finalNzdAmount: '20.06', finalNzdMinorUnits: '2006' })
    expect(replay.evidenceFingerprint).toBe(first.evidenceFingerprint)
  })

  it('rejects observations that were observed, received, or expired at valuedAt', () => {
    expect(() => buildCompletedNzdValuation({ ...input,
      rateObservations: [observation({ receivedAt: '2026-09-01T12:00:00.001Z' })] },
    { id: '22222222-2222-4222-8222-222222222222',
      completedAt: '2026-09-01T13:00:00.000Z' })).toThrow(/not valid/)
    expect(() => buildCompletedNzdValuation({ ...input,
      rateObservations: [observation({ observedAt: '2026-09-01T12:00:00.001Z',
        receivedAt: '2026-09-01T12:00:00.001Z' })] },
    { id: '22222222-2222-4222-8222-222222222222',
      completedAt: '2026-09-01T13:00:00.000Z' })).toThrow(/not valid/)
    expect(() => buildCompletedNzdValuation({ ...input,
      rateObservations: [observation({ validUntil: '2026-09-01T12:00:00.000Z' })] },
    { id: '22222222-2222-4222-8222-222222222222',
      completedAt: '2026-09-01T13:00:00.000Z' })).toThrow(/not valid/)
  })
})
