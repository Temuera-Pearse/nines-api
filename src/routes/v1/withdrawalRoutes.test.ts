import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import { createWithdrawalRouter } from './withdrawalRoutes.js'
import { AppError } from '../../shared/http/AppError.js'

const playerId = '6e91af93-fdef-42ec-bc45-b252e7352879'
const state = { schemaVersion: 'nines-player-withdrawals.v1' as const, playerId,
  balance: { currency: 'NINES' as const, scale: 6 as const, availableMinor: '10',
    lockedMinor: '0', displayMinor: '10', effectiveStatus: 'active',
    asOf: '2026-11-10T00:00:00.000Z' }, withdrawals: [] }

function app(permitted: boolean, options: { guard?: express.RequestHandler;
  record?: (input: unknown) => Promise<void> } = {}) {
  const gateway = { request: vi.fn(async () => state), history: vi.fn(async () => state),
    get: vi.fn(async () => state), cancel: vi.fn(async () => state) }
  const router = createWithdrawalRouter({
    requireIdentity: (req, res, next) => {
      if (!req.header('authorization')) { res.status(401).json({ error: { code: 'UNAUTHENTICATED' } }); return }
      ;(req as any).identity = { subject: 'auth0|p15' }; next()
    },
    getCurrentPlayer: { execute: async () => ({ playerId, permissions: { withdraw: permitted } }) } as any,
    withdrawalGateway: gateway as any,
    withdrawalSecurityGuard: options.guard,
    operationalSecurity: options.record ? { record: options.record } as any : undefined,
  })
  const application = express()
  application.use(express.json())
  application.use((req, _res, next) => { (req as any).context = { correlationId: 'corr-p15',
    logger: { info() {}, warn() {}, error() {}, debug() {}, fatal() {}, child() { return this } } };
    next() })
  application.use('/v1', router)
  application.use((error: unknown, _req: express.Request, res: express.Response,
    _next: express.NextFunction) => {
    if (error instanceof AppError) res.status(error.status).json({ error: { code: error.code } })
    else res.status(500).json({ error: { code: 'INTERNAL' } })
  })
  return { application, gateway }
}

describe('player withdrawal routes', () => {
  it('requires authenticated identity and eligibility', async () => {
    const record = vi.fn(async () => undefined)
    const denied = app(false, { record })
    expect((await request(denied.application).get('/v1/withdrawals')).status).toBe(401)
    const forbidden = await request(denied.application).post('/v1/withdrawals')
      .set({ authorization: 'Bearer token', 'idempotency-key': 'p15-request' })
      .send({ amountMinor: '1' })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error.code).toBe('WITHDRAWAL_NOT_PERMITTED')
    expect(denied.gateway.request).not.toHaveBeenCalled()
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'account_restriction_violation', outcome: 'denied',
      metadata: { operation: 'withdrawal' },
    }))
  })

  it('derives player identity server-side and forwards idempotency', async () => {
    const allowed = app(true)
    const response = await request(allowed.application).post('/v1/withdrawals')
      .set({ authorization: 'Bearer token', 'idempotency-key': 'p15-request' })
      .send({ amountMinor: '2', playerId: 'forged-player' })
    expect(response.status).toBe(201)
    expect(allowed.gateway.request).toHaveBeenCalledWith({ playerId, amountMinor: '2',
      idempotencyKey: 'p15-request' })
  })

  it('does not mutate Financial when shared rate-limit state denies the request', async () => {
    const denied = app(true, { guard: (_request, _response, next) => next(new AppError({
      status: 503, code: 'SECURITY_CONTROL_UNAVAILABLE', message: 'security unavailable' })) })
    const response = await request(denied.application).post('/v1/withdrawals')
      .set({ authorization: 'Bearer token', 'idempotency-key': 'p15-security-denied' })
      .send({ amountMinor: '2' })
    expect(response.status).toBe(503)
    expect(denied.gateway.request).not.toHaveBeenCalled()
  })
})
