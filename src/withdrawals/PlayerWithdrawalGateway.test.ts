import { describe, expect, it, vi } from 'vitest'

import { PlayerWithdrawalGateway } from './PlayerWithdrawalGateway.js'

const secret = 'p15-api-financial-hmac-secret-at-least-32-chars'
const playerId = '6e91af93-fdef-42ec-bc45-b252e7352879'

function state(owner = playerId) {
  return { schemaVersion: 'nines-player-withdrawals.v1', playerId: owner,
    balance: { currency: 'NINES', scale: 6, availableMinor: '80000000',
      lockedMinor: '20000000', displayMinor: '100000000', effectiveStatus: 'active',
      asOf: '2026-11-10T00:00:00.000Z' }, withdrawals: [{
        withdrawalRequestId: 'wd_req_test', playerId: owner, currency: 'NINES',
        amountMinorUnits: '20000000', status: 'provider_pending', reviewReasonCode: null,
        failureReasonCode: null, createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z', reservedAt: '2026-11-10T00:00:00.000Z',
        cancelledAt: null, providerSubmission: null,
      }] }
}

describe('PlayerWithdrawalGateway', () => {
  it('signs requests and validates player-bound exact balance state', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('x-nines-service-id')).toBe('nines-api')
      expect(new Headers(init?.headers).get('x-nines-signature')).toMatch(/^[0-9a-f]{64}$/)
      return Response.json(state())
    })
    const gateway = new PlayerWithdrawalGateway({ environment: 'test',
      baseUrl: 'http://financial.test', keyId: 'p15-key', secret, fetcher: fetcher as typeof fetch })
    const result = await gateway.request({ playerId, amountMinor: '20000000',
      idempotencyKey: 'withdrawal-1' })
    expect(result.balance.lockedMinor).toBe('20000000')
    expect(result.withdrawals[0]?.playerId).toBe(playerId)
  })

  it('rejects responses belonging to another player and production construction', async () => {
    const gateway = new PlayerWithdrawalGateway({ environment: 'test',
      baseUrl: 'http://financial.test', keyId: 'p15-key', secret,
      fetcher: async () => Response.json(state('77764bad-e5a7-5b66-a91e-65e1602f8bf6')) })
    await expect(gateway.history(playerId)).rejects.toMatchObject({
      code: 'FINANCIAL_WITHDRAWAL_RESPONSE_INVALID', status: 503,
    })
    expect(() => new PlayerWithdrawalGateway({ environment: 'production',
      baseUrl: 'https://financial.test', keyId: 'p15-key', secret }))
      .toThrow(/cannot be enabled in production/)
  })
})
