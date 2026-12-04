import { describe, expect, it, vi } from 'vitest'
import { PlayerGameplayGateway } from './PlayerGameplayGateway.js'

const secret = 'api-service-test-secret-at-least-32-characters'

describe('PlayerGameplayGateway', () => {
  it('uses authenticated narrow boundaries and preserves exact stake strings', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetcher = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} })
      if (String(input).includes('player-gameplay-state')) {
        return Response.json({ schemaVersion: 'nines-player-gameplay-state.v1',
          playerId: '6e91af93-fdef-42ec-bc45-b252e7352879',
          balance: { currency: 'NINES', scale: 6, availableMinor: '9000000',
            lockedMinor: '1000000', displayMinor: '10000000', effectiveStatus: 'active',
            asOf: '2026-10-01T00:00:00.000Z' }, wagers: [] })
      }
      return Response.json({ schemaVersion: 'nines-place-bet-result.v1', result: 'accepted',
        betId: '77764bad-e5a7-5b66-a91e-65e1602f8bf6', raceRef: 'N9-ABCDE-FGHJK',
        selectionId: 'horse-1', stake: { currency: 'NINES', scale: 6,
          minorUnits: '1000001' }, rejectionCode: null,
        effectiveAt: '2026-10-01T00:00:00.000Z' }, { status: 201 })
    })
    const gateway = new PlayerGameplayGateway({ environment: 'test',
      financial: { baseUrl: 'http://financial.test', keyId: 'api-financial-v1', secret },
      backend: { baseUrl: 'http://backend.test', keyId: 'api-backend-v1', secret },
      fetcher: fetcher as typeof fetch,
      clock: () => new Date('2026-10-01T00:00:00.000Z') })

    const state = await gateway.getState('6e91af93-fdef-42ec-bc45-b252e7352879', 'N9-ABCDE-FGHJK')
    expect(state.balance.availableMinor).toBe('9000000')
    expect(state.playerId).toBe('6e91af93-fdef-42ec-bc45-b252e7352879')
    const wager = await gateway.placeWager({ playerId: '6e91af93-fdef-42ec-bc45-b252e7352879',
      raceRef: 'N9-ABCDE-FGHJK', selectionId: 'horse-1', stakeMinor: '1000001',
      idempotencyKey: 'player-wager-1', authenticatedAt: '2026-10-01T00:00:00.000Z',
      correlationId: 'correlation-1' }) as { stake: { minorUnits: string } }
    expect(wager.stake.minorUnits).toBe('1000001')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      const headers = new Headers(request.init.headers)
      expect(headers.get('x-nines-service-id')).toBe('nines-api')
      expect(headers.get('x-nines-signature')).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(JSON.parse(String(requests[1]!.init.body))).toMatchObject({
      stake: { currency: 'NINES', scale: 6, minorUnits: '1000001' },
      idempotencyKey: 'player-wager-1',
    })
  })

  it('rejects a Financial balance response bound to a different player', async () => {
    const fetcher = vi.fn(async () => Response.json({
      schemaVersion: 'nines-player-gameplay-state.v1',
      playerId: '77764bad-e5a7-5b66-a91e-65e1602f8bf6',
      balance: { currency: 'NINES', scale: 6, availableMinor: '1',
        lockedMinor: '0', displayMinor: '1', effectiveStatus: 'active',
        asOf: '2026-10-01T00:00:00.000Z' },
      wagers: [],
    }))
    const gateway = new PlayerGameplayGateway({ environment: 'test',
      financial: { baseUrl: 'http://financial.test', keyId: 'api-financial-v1', secret },
      backend: { baseUrl: 'http://backend.test', keyId: 'api-backend-v1', secret },
      fetcher: fetcher as typeof fetch })

    await expect(gateway.getState('6e91af93-fdef-42ec-bc45-b252e7352879', null))
      .rejects.toMatchObject({ code: 'FINANCIAL_GAMEPLAY_RESPONSE_INVALID', status: 503 })
  })
})
