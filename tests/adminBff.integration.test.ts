import type { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import type { VerifyBearerToken } from '../src/auth/auth0Jwt.js'
import { loadConfig } from '../src/config/config.js'
import { createSilentLogger } from '../src/shared/observability/logger.js'
import { createTestPool, resetAndMigrateTestDatabase, truncatePhase1Tables } from './support/database.js'

let pool: Pool
const config = loadConfig({ NODE_ENV: 'test', AUTH0_ISSUER: 'https://issuer.example/',
  AUTH0_AUDIENCE: 'https://nines-api.example', NINES_ADMIN_BFF_ENABLED: 'true',
  NINES_ADMIN_PRINCIPALS: JSON.stringify({ 'auth0|p21-admin': {
    role: 'operations_admin', displayName: 'P2.1 Admin' } }),
  FINANCIAL_SERVICE_BASE_URL: 'http://financial.test',
  NINES_BACKEND_SERVICE_BASE_URL: 'http://backend.test',
  FINANCIAL_AUTH_KEY_ID: 'api-financial-v1', FINANCIAL_AUTH_HMAC_SECRET: 'f'.repeat(32),
  NINES_BACKEND_AUTH_KEY_ID: 'api-backend-v1', NINES_BACKEND_AUTH_HMAC_SECRET: 'b'.repeat(32),
}, { requireDatabase: false })
const verifier: VerifyBearerToken = async () => ({ provider: 'auth0', issuer: config.auth0.issuer,
  subject: 'auth0|p21-admin', email: 'admin@nines.local', emailVerified: true,
  displayName: 'Ignored JWT Name', tokenType: 'human' })

beforeAll(async () => { pool = createTestPool(); await resetAndMigrateTestDatabase(pool) })
beforeEach(async () => { await truncatePhase1Tables(pool) })
afterAll(async () => { await pool.end() })

describe('Admin BFF durable audit integration', () => {
  it('commits actor, action, target, outcome, correlation, and database timestamp before success', async () => {
    const gateway = { get: vi.fn(async () => ({ status: 'ok' })) }
    const app = createApp({ config, pool, logger: createSilentLogger(), verifyBearerToken: verifier,
      adminGateway: gateway })
    const response = await request(app)
      .get('/v1/admin/mission-control/financial/admin/health')
      .set('Authorization', 'Bearer valid-admin-token')
      .set('X-Correlation-Id', 'p21-audit-integration')
    expect(response.status).toBe(200)
    const audit = await pool.query<{ actor_type: string; actor_id: string; action: string;
      outcome: string; correlation_id: string; metadata: Record<string, unknown>; created_at: Date }>(
      `SELECT actor_type,actor_id,action,outcome,correlation_id,metadata,created_at
       FROM audit_events WHERE correlation_id=$1`, ['p21-audit-integration'])
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({ actor_type: 'administrator', actor_id: 'auth0|p21-admin',
      action: 'admin.mission_control.financial.health.read', outcome: 'success',
      correlation_id: 'p21-audit-integration', metadata: { targetService: 'financial',
        targetPath: '/internal/v1/admin/health', adminRole: 'operations_admin' } })
    expect(audit.rows[0]!.created_at).toBeInstanceOf(Date)
  })
})
