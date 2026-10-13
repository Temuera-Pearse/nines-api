import { describe, expect, it } from 'vitest'
import {
  createFundingValuationProfileSnapshot,
  FUNDING_NZD_VALUATION_PROFILE_VERSION,
  FUTURE_NZD_ISSUANCE_POLICY_VERSION,
} from './FundingValuationWorkflow.js'

describe('funding valuation profile snapshot', () => {
  it('resolves and freezes the complete approved profile', () => {
    const snapshot = createFundingValuationProfileSnapshot({ provider: ' provider-one ',
      route: [{ baseAsset: 'usdc', quoteCurrency: 'usd' },
        { baseAsset: 'usd', quoteCurrency: 'nzd' }], maximumRateAgeSeconds: 900 })
    expect(snapshot).toEqual({
      profileVersion: FUNDING_NZD_VALUATION_PROFILE_VERSION,
      valuationProvider: 'provider-one',
      route: [
        { position: 0, baseAsset: 'USDC', quoteCurrency: 'USD' },
        { position: 1, baseAsset: 'USD', quoteCurrency: 'NZD' },
      ],
      rateSelectionPolicyVersion: 'nzd-rate-selection-v1',
      validityPolicyVersion: 'nzd-valuation-rate-validity-v1',
      maximumRateAgeSeconds: 900,
      calculationPolicyVersion: 'nzd-valuation-calculation-v1',
      roundingPolicyVersion: 'nzd-valuation-rounding-v1',
      outputCurrency: 'NZD',
      outputScale: 2,
      futureIssuancePolicyVersion: FUTURE_NZD_ISSUANCE_POLICY_VERSION,
    })
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.route)).toBe(true)
  })

  it('rejects discontinuous, non-NZD, and invalid-age profiles', () => {
    expect(() => createFundingValuationProfileSnapshot({ provider: 'provider',
      route: [{ baseAsset: 'USDC', quoteCurrency: 'USD' },
        { baseAsset: 'EUR', quoteCurrency: 'NZD' }], maximumRateAgeSeconds: 900 }))
      .toThrow(/contiguous/)
    expect(() => createFundingValuationProfileSnapshot({ provider: 'provider',
      route: [{ baseAsset: 'USDC', quoteCurrency: 'USD' }], maximumRateAgeSeconds: 900 }))
      .toThrow(/terminate in NZD/)
    expect(() => createFundingValuationProfileSnapshot({ provider: 'provider',
      route: [{ baseAsset: 'USDC', quoteCurrency: 'NZD' }], maximumRateAgeSeconds: 0 }))
      .toThrow(/positive safe integer/)
  })
})
