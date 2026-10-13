import { describe, expect, it } from 'vitest'
import type { ValuationRateObservation } from './ValuationRateObservation.js'
import { calculateNzdValuation, NZD_VALUATION_ROUNDING_POLICY } from './NzdValuation.js'

function observation(id: string, baseAsset: string, quoteCurrency: string,
  rateDecimal: string): ValuationRateObservation {
  const at = new Date('2026-01-01T00:00:00.000Z')
  return Object.freeze({ id, provider: 'provider-neutral-test', baseAsset, quoteCurrency,
    rateDecimal, observedAt: at.toISOString(), receivedAt: at.toISOString(),
    maximumAgeSeconds: 3600, providerValidUntil: null,
    internalValidUntil: '2026-01-01T01:00:00.000Z',
    validUntil: '2026-01-01T01:00:00.000Z', providerReference: `ref-${id}`,
    policyVersion: 'nzd-valuation-rate-validity-v1', metadata: Object.freeze({}),
    fingerprint: id.padEnd(64, '0').slice(0, 64), createdAt: at.toISOString() })
}

describe('deterministic NZD valuation', () => {
  it('calculates an exact ordered multi-leg route and references its evidence', () => {
    const result = calculateNzdValuation({ sourceAsset: 'USDC', externalAmount: '100.000000',
      rateObservations: [
        observation('rate-usdc-usd', 'USDC', 'USD', '1.00000000'),
        observation('rate-usd-nzd', 'USD', 'NZD', '1.68473829'),
      ] })
    expect(result).toEqual({ sourceAsset: 'USDC', externalAmount: '100',
      rateObservationIds: ['rate-usdc-usd', 'rate-usd-nzd'], grossNzdAmount: '168.473829',
      finalNzdAmount: '168.47', finalNzdMinorUnits: '16847',
      roundingPolicy: NZD_VALUATION_ROUNDING_POLICY })
    expect(calculateNzdValuation({ sourceAsset: 'USDC', externalAmount: '100.000000',
      rateObservations: [observation('rate-usdc-usd', 'USDC', 'USD', '1'),
        observation('rate-usd-nzd', 'USD', 'NZD', '1.68473829')] })).toEqual(result)
  })

  it.each([
    ['168.474', '168.47'],
    ['168.475', '168.48'],
    ['168.485', '168.48'],
    ['168.470', '168.47'],
  ])('applies HALF_EVEN at the single NZ-cent boundary for %s', (rate, expected) => {
    const result = calculateNzdValuation({ sourceAsset: 'USD', externalAmount: '1',
      rateObservations: [observation(`rate-${rate}`, 'USD', 'NZD', rate)] })
    expect(result.finalNzdAmount).toBe(expected)
  })

  it('does not exhibit binary floating-point drift', () => {
    const result = calculateNzdValuation({ sourceAsset: 'USD', externalAmount: '0.1',
      rateObservations: [observation('rate-exact', 'USD', 'NZD', '0.2')] })
    expect(result.grossNzdAmount).toBe('0.02')
    expect(result.finalNzdAmount).toBe('0.02')
  })

  it('rejects malformed, non-positive, discontinuous, unfinished, and absurd rates', () => {
    const value = (rateDecimal: string) => calculateNzdValuation({ sourceAsset: 'USD',
      externalAmount: '1', rateObservations: [observation('bad', 'USD', 'NZD', rateDecimal)] })
    expect(() => value('0')).toThrow(/greater than zero/)
    expect(() => value('-1')).toThrow(/positive decimal/)
    expect(() => value('NaN')).toThrow(/positive decimal/)
    expect(() => value('1000000000000000000')).toThrow(/bounds/)
    expect(() => calculateNzdValuation({ sourceAsset: 'USD', externalAmount: '1'.repeat(67),
      rateObservations: [observation('amount-bound', 'USD', 'NZD', '1')] })).toThrow(/bounds/)
    expect(() => calculateNzdValuation({ sourceAsset: 'BTC', externalAmount: '1',
      rateObservations: [observation('wrong', 'USD', 'NZD', '1')] })).toThrow(/discontinuous/)
    expect(() => calculateNzdValuation({ sourceAsset: 'USD', externalAmount: '1',
      rateObservations: [observation('unfinished', 'USD', 'EUR', '1')] })).toThrow(/terminate in NZD/)
  })
})
