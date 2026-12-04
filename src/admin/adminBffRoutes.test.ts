import express, { type RequestHandler } from 'express'
import type { Pool } from 'pg'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { AuthenticatedRequest } from '../auth/auth0Jwt.js'
import type { AppConfig } from '../config/config.js'
import { errorHandler } from '../shared/http/errorHandler.js'
import { createRequestContextMiddleware } from '../shared/http/requestContext.js'
import { createSilentLogger } from '../shared/observability/logger.js'
import { AppError } from '../shared/http/AppError.js'
import { createAdminBffRouter } from './adminBffRoutes.js'
import type { AdminServiceGatewayContract } from './AdminServiceGateway.js'

const principals: AppConfig['adminBff']['principals'] = {
  'auth0|viewer': { role: 'viewer', displayName: 'Read Only' },
  'auth0|treasury': { role: 'treasury_admin', displayName: 'Treasury Admin' },
}

function makeApp(input: { subject?: string; gateway?: AdminServiceGatewayContract;
  auditFails?: boolean } = {}) {
  const auditQueries: Array<{ text: string; params?: readonly unknown[] }> = []
  const pool = { query: vi.fn(async (text: string, params?: readonly unknown[]) => {
    if (input.auditFails) throw new Error('postgres unavailable')
    auditQueries.push({ text, params })
    return { rows: [], rowCount: 1 }
  }) } as unknown as Pool
  const requireIdentity: RequestHandler = (req, res, next) => {
    if (!input.subject) { res.status(401).json({ error: { code: 'AUTH_HEADER_MISSING' } }); return }
    ;(req as AuthenticatedRequest).identity = { provider: 'auth0', issuer: 'https://issuer/',
      subject: input.subject, email: `${input.subject}@example.test`, emailVerified: true,
      displayName: 'JWT Display', tokenType: 'human' }
    next()
  }
  const gateway = input.gateway ?? { get: vi.fn(async () => ({ status: 'ok' })) }
  const app = express()
  app.use(createRequestContextMiddleware(createSilentLogger()))
  app.use('/v1/admin', createAdminBffRouter({ config: { enabled: true, principals },
    requireIdentity, pool, gateway }))
  app.use(errorHandler)
  return { app, auditQueries, gateway }
}

describe('trusted Admin BFF', () => {
  it('rejects unauthenticated and ordinary player identities', async () => {
    expect((await request(makeApp().app).get('/v1/admin/session')).status).toBe(401)
    expect((await request(makeApp({ subject: 'auth0|ordinary-player' }).app)
      .get('/v1/admin/session')).status).toBe(403)
  })

  it('ignores forged role headers and JWT role claims not represented in verified identity', async () => {
    const response = await request(makeApp({ subject: 'auth0|ordinary-player' }).app)
      .get('/v1/admin/session')
      .set('x-nines-admin-role', 'treasury_admin')
      .set('x-nines-operator-role', 'super_admin')
    expect(response.status).toBe(403)
  })

  it('enforces least-privilege permissions and durably audits denial', async () => {
    const harness = makeApp({ subject: 'auth0|viewer' })
    const response = await request(harness.app).get('/v1/admin/treasury/summary')
    expect(response.status).toBe(403)
    expect(harness.auditQueries).toHaveLength(1)
    expect(harness.auditQueries[0]?.params).toContain('denied')
    expect(harness.auditQueries[0]?.params).toContain('INSUFFICIENT_PERMISSION')
  })

  it('allows an authorized admin through the fixed service route and audits success', async () => {
    const gateway = { get: vi.fn(async () => ({ currency: 'NINES', availableMinor: '10' })) }
    const harness = makeApp({ subject: 'auth0|treasury', gateway })
    const response = await request(harness.app).get('/v1/admin/treasury/summary')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ currency: 'NINES', availableMinor: '10' })
    expect(gateway.get).toHaveBeenCalledWith('financial', '/internal/v1/admin/treasury/summary')
    expect(harness.auditQueries[0]?.params).toContain('success')
    expect(harness.auditQueries[0]?.params).toContain('auth0|treasury')
  })

  it('exposes durable security events only through an authorized read-only BFF permission', async () => {
    const gateway = { get: vi.fn(async () => ({ items: [{ eventId: 'security-event-1' }] })) }
    const authorized = makeApp({ subject: 'auth0|treasury', gateway })
    const response = await request(authorized.app).get('/v1/admin/security/events')
    expect(response.status).toBe(200)
    expect(gateway.get).toHaveBeenCalledWith('security', '/internal/v1/admin/security-events')
    const denied = makeApp({ subject: 'auth0|viewer', gateway })
    expect((await request(denied.app).get('/v1/admin/security/events')).status).toBe(403)
  })

  it('fails closed on downstream outage and records the failed outcome', async () => {
    const gateway = { get: vi.fn(async () => { throw new AppError({ status: 503,
      code: 'ADMIN_SERVICE_UNAVAILABLE', message: 'down' }) }) }
    const harness = makeApp({ subject: 'auth0|viewer', gateway })
    const response = await request(harness.app)
      .get('/v1/admin/mission-control/backend/admin/race/overview')
    expect(response.status).toBe(503)
    expect(harness.auditQueries[0]?.params).toContain('failure')
  })

  it('does not return privileged data when the durable audit write fails', async () => {
    const response = await request(makeApp({ subject: 'auth0|viewer', auditFails: true }).app)
      .get('/v1/admin/mission-control/financial/admin/health')
    expect(response.status).toBe(503)
    expect(response.body.error.code).toBe('ADMIN_AUDIT_UNAVAILABLE')
  })
})
