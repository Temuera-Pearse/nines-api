import { describe, expect, it } from 'vitest'
import {
  applyNzdValuationToNinesParV1,
  buildNinesIssuanceAuthorization,
  ninesIssuanceAuthorizationIdentity,
} from './NinesIssuanceAuthorization.js'

describe('nzd-valuation-to-nines-par-v1', () => {
  it.each([
    ['1', '10000', '0.010000'],
    ['100', '1000000', '1.000000'],
    ['12345', '123450000', '123.450000'],
    ['9999999999999999', '99999999999999990000', '99999999999999.990000'],
  ])('converts NZD minor units %s exactly', (nzdMinor, ninesMinor, display) => {
    expect(applyNzdValuationToNinesParV1(nzdMinor)).toEqual({
      policyVersion: 'nzd-valuation-to-nines-par-v1',
      currency: 'NINES', scale: 6, minorUnits: ninesMinor, displayAmount: display,
    })
  })

  it('rejects zero, malformed, and out-of-range issuance', () => {
    expect(() => applyNzdValuationToNinesParV1('0'))
      .toThrow(expect.objectContaining({ code: 'ISSUANCE_ZERO_VALUE' }))
    expect(() => applyNzdValuationToNinesParV1('01'))
      .toThrow(expect.objectContaining({ code: 'ISSUANCE_AMOUNT_INVALID' }))
    expect(() => applyNzdValuationToNinesParV1('10000000000000000'))
      .toThrow(expect.objectContaining({ code: 'ISSUANCE_AMOUNT_OUT_OF_RANGE' }))
  })

  it('uses a stable UUIDv5 and economic fingerprint across retries', () => {
    const fundingIntentId = '11111111-1111-4111-8111-111111111111'
    const identity = ninesIssuanceAuthorizationIdentity('test', fundingIntentId)
    expect(identity).toEqual({
      id: '6c1315fa-7af2-5e3c-832c-91f7cd8c53a5',
      identity: `nines-issuance-authorization:v1:test:${fundingIntentId}`,
    })
    const base = {
      environment: 'test' as const,
      workflowId: '22222222-2222-4222-8222-222222222222', fundingIntentId,
      playerId: '33333333-3333-4333-8333-333333333333',
      confirmationEventId: '44444444-4444-4444-8444-444444444444',
      fundingRequestHash: 'a'.repeat(64), confirmationEventPayloadHash: 'b'.repeat(64),
      fundingProvider: 'fake', fundingProviderReference: 'payment-1',
      completedValuationId: '55555555-5555-4555-8555-555555555555',
      valuationCompletionKey: `funding-nzd-valuation:v1:test:${fundingIntentId}`,
      valuationEvidenceFingerprint: 'c'.repeat(64),
      valuedAt: '2026-09-01T12:00:00.000Z', finalNzdAmount: '123.45',
      finalNzdMinorUnits: '12345',
      valuationProfileVersion: 'funding-nzd-valuation-profile-v1',
      calculationPolicyVersion: 'nzd-valuation-calculation-v1',
      roundingPolicyVersion: 'nzd-valuation-rounding-v1',
      issuancePolicyVersion: 'nzd-valuation-to-nines-par-v1',
    }
    const first = buildNinesIssuanceAuthorization({ ...base,
      authorizedAt: '2026-09-01T13:00:00.000Z', correlationId: 'attempt-one' })
    const retry = buildNinesIssuanceAuthorization({ ...base,
      authorizedAt: '2026-09-01T13:01:00.000Z', correlationId: 'attempt-two' })
    expect(first.id).toBe(identity.id)
    expect(retry.id).toBe(first.id)
    expect(retry.evidenceFingerprint).toBe(first.evidenceFingerprint)
    expect(retry.payloadHash).not.toBe(first.payloadHash)
    expect(first.payload.issuance).toEqual({ policyVersion: 'nzd-valuation-to-nines-par-v1',
      currency: 'NINES', scale: 6, minorUnits: '123450000' })
  })
})
