import type { NextFunction, Request, Response } from 'express'
import { describe, expect, it } from 'vitest'
import { createCorsMiddleware, isMockHostedKycEnabled } from './app.js'
import { loadConfig } from './config/config.js'
import { renderMockKycPage } from './routes/dev/mockKycRoutes.js'

function runCors(method: string, origin: string, allowedOrigins: readonly string[]) {
  const headers = new Map<string, string>()
  let status = 200
  let nextCalled = false
  const request = {
    method,
    header: (name: string) => (name.toLowerCase() === 'origin' ? origin : undefined),
  } as Request
  const response = {
    setHeader: (name: string, value: string) => headers.set(name.toLowerCase(), value),
    status(code: number) {
      status = code
      return this
    },
    send() {
      return this
    },
  } as unknown as Response
  const next: NextFunction = () => {
    nextCalled = true
  }
  createCorsMiddleware(allowedOrigins)(request, response, next)
  return { headers, status, nextCalled }
}

describe('CORS middleware', () => {
  it('allows an explicitly configured origin', () => {
    const result = runCors('GET', 'https://app.example', ['https://app.example'])
    expect(result.nextCalled).toBe(true)
    expect(result.headers.get('access-control-allow-origin')).toBe('https://app.example')
  })

  it('does not grant an unlisted origin', () => {
    const result = runCors('GET', 'https://evil.example', ['https://app.example'])
    expect(result.nextCalled).toBe(true)
    expect(result.headers.has('access-control-allow-origin')).toBe(false)
  })

  it('answers preflight and exposes the correlation header', () => {
    const result = runCors('OPTIONS', 'https://app.example', ['https://app.example'])
    expect(result.status).toBe(204)
    expect(result.nextCalled).toBe(false)
    expect(result.headers.get('access-control-expose-headers')).toContain('X-Correlation-Id')
  })
})

const baseEnvironment = {
  AUTH0_ISSUER: 'https://tenant.example.auth0.com/',
  AUTH0_AUDIENCE: 'https://nines-api.example',
  DATABASE_URL: 'postgresql://localhost/nines_api',
  CORS_ORIGIN: 'http://localhost:5173',
  PUBLIC_API_BASE_URL: 'http://localhost:3002',
}

describe('development-only mock hosted KYC page', () => {
  it('renders the standalone provider page content', () => {
    const html = renderMockKycPage(
      '11111111-1111-4111-8111-111111111111',
    )
    expect(html).toContain('Mock KYC Provider')
    expect(html).toContain('This is a mock KYC page.')
    expect(html).toContain(
      'For now, would you like to pass or fail verification?',
    )
    expect(html).toContain('Pass verification')
    expect(html).toContain('Fail verification')
    expect(html).toContain('Cancel')
  })

  it('can be enabled in development but is always absent in production', () => {
    const development = loadConfig({
      ...baseEnvironment,
      NODE_ENV: 'development',
      ENABLE_FAKE_KYC_TEST_ROUTES: 'true',
    })
    const production = loadConfig({
      ...baseEnvironment,
      NODE_ENV: 'production',
      PUBLIC_API_BASE_URL: 'https://api.example',
      ENABLE_FAKE_KYC_TEST_ROUTES: 'false',
    })
    expect(isMockHostedKycEnabled(development)).toBe(true)
    expect(isMockHostedKycEnabled(production)).toBe(false)
  })
})

describe('service delivery authentication configuration', () => {
  const productionBase = { ...baseEnvironment, NODE_ENV: 'production',
    PUBLIC_API_BASE_URL: 'https://api.example' }

  it('accepts isolated production HMAC credentials for both outbound relationships', () => {
    const config = loadConfig({ ...productionBase,
      FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED: 'true',
      FINANCIAL_SERVICE_BASE_URL: 'https://financial.example',
      FINANCIAL_AUTH_HMAC_SECRET: 'f'.repeat(32), FINANCIAL_AUTH_KEY_ID: 'api-financial-v1',
      SECURITY_EVIDENCE_DELIVERY_ENABLED: 'true',
      SECURITY_SERVICE_BASE_URL: 'https://security.example',
      SECURITY_AUTH_HMAC_SECRET: 's'.repeat(32), SECURITY_AUTH_KEY_ID: 'api-security-v1' },
    { requireDatabase: false })
    expect(config.serviceDelivery).toMatchObject({
      financialHmacSecret: 'f'.repeat(32), financialKeyId: 'api-financial-v1',
      securityHmacSecret: 's'.repeat(32), securityKeyId: 'api-security-v1' })
    expect(() => loadConfig({ ...productionBase,
      FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED: 'true',
      FINANCIAL_SERVICE_BASE_URL: 'https://financial.example',
      FINANCIAL_AUTH_HMAC_SECRET: 'x'.repeat(32), FINANCIAL_AUTH_KEY_ID: 'api-financial-v1',
      SECURITY_EVIDENCE_DELIVERY_ENABLED: 'true',
      SECURITY_SERVICE_BASE_URL: 'https://security.example',
      SECURITY_AUTH_HMAC_SECRET: 'x'.repeat(32), SECURITY_AUTH_KEY_ID: 'api-security-v1' },
    { requireDatabase: false })).toThrow('different HMAC secrets')
  })

  it('fails closed for missing production relationship credentials and ignores the legacy shared secret', () => {
    const enabled = { ...productionBase,
      FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED: 'true',
      FINANCIAL_SERVICE_BASE_URL: 'https://financial.example' }
    expect(() => loadConfig({ ...enabled, FINANCIAL_AUTH_KEY_ID: 'missing-secret' },
      { requireDatabase: false })).toThrow('configured together')
    expect(() => loadConfig({ ...enabled, FINANCIAL_AUTH_HMAC_SECRET: 'f'.repeat(32) },
      { requireDatabase: false })).toThrow('configured together')
    expect(() => loadConfig({ ...enabled, SERVICE_AUTH_HMAC_SECRET: 'x'.repeat(32),
      SERVICE_AUTH_KEY_ID: 'legacy-universal' }, { requireDatabase: false }))
      .toThrow('FINANCIAL_AUTH_HMAC_SECRET')
    const securityEnabled = { ...productionBase, SECURITY_EVIDENCE_DELIVERY_ENABLED: 'true',
      SECURITY_SERVICE_BASE_URL: 'https://security.example' }
    expect(() => loadConfig({ ...securityEnabled, SECURITY_AUTH_KEY_ID: 'missing-secret' },
      { requireDatabase: false })).toThrow('configured together')
    expect(() => loadConfig({ ...securityEnabled, SECURITY_AUTH_HMAC_SECRET: 's'.repeat(32) },
      { requireDatabase: false })).toThrow('configured together')
    expect(() => loadConfig({ ...securityEnabled, SERVICE_AUTH_HMAC_SECRET: 'x'.repeat(32),
      SERVICE_AUTH_KEY_ID: 'legacy-universal' }, { requireDatabase: false }))
      .toThrow('SECURITY_AUTH_HMAC_SECRET')
  })

  it('requires HTTPS production receiver origins for both relationships', () => {
    expect(() => loadConfig({ ...productionBase,
      FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED: 'true',
      FINANCIAL_SERVICE_BASE_URL: 'http://financial.example',
      FINANCIAL_AUTH_HMAC_SECRET: 'f'.repeat(32), FINANCIAL_AUTH_KEY_ID: 'api-financial-v1' },
    { requireDatabase: false })).toThrow('FINANCIAL_SERVICE_BASE_URL must use HTTPS')
    expect(() => loadConfig({ ...productionBase,
      SECURITY_EVIDENCE_DELIVERY_ENABLED: 'true',
      SECURITY_SERVICE_BASE_URL: 'http://security.example',
      SECURITY_AUTH_HMAC_SECRET: 's'.repeat(32), SECURITY_AUTH_KEY_ID: 'api-security-v1' },
    { requireDatabase: false })).toThrow('SECURITY_SERVICE_BASE_URL must use HTTPS')
  })

  it('keeps the legacy shared credential as development-only compatibility', () => {
    const config = loadConfig({ ...baseEnvironment, NODE_ENV: 'development',
      FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED: 'true',
      FINANCIAL_SERVICE_BASE_URL: 'http://financial.test',
      SERVICE_AUTH_HMAC_SECRET: 'x'.repeat(32), SERVICE_AUTH_KEY_ID: 'development-v1' },
    { requireDatabase: false })
    expect(config.serviceDelivery).toMatchObject({
      financialHmacSecret: 'x'.repeat(32), financialKeyId: 'development-v1' })
  })

  it('requires authenticated Security state when operational controls are enabled', () => {
    const enabled = { ...productionBase, SECURITY_OPERATIONAL_CONTROLS_ENABLED: 'true',
      SECURITY_SERVICE_BASE_URL: 'https://security.example' }
    expect(() => loadConfig(enabled, { requireDatabase: false })).toThrow('SECURITY_AUTH_HMAC_SECRET')
    const config = loadConfig({ ...enabled, SECURITY_AUTH_HMAC_SECRET: 's'.repeat(32),
      SECURITY_AUTH_KEY_ID: 'api-security-v1' }, { requireDatabase: false })
    expect(config.serviceDelivery.operationalSecurityEnabled).toBe(true)
  })

  it('rejects production economic operations without operational Security controls', () => {
    expect(() => loadConfig({ ...productionBase, PLAYER_GAMEPLAY_ENABLED: 'true',
      FINANCIAL_SERVICE_BASE_URL: 'https://financial.example',
      NINES_BACKEND_SERVICE_BASE_URL: 'https://backend.example',
      FINANCIAL_AUTH_HMAC_SECRET: 'f'.repeat(32), FINANCIAL_AUTH_KEY_ID: 'api-financial-v1',
      NINES_BACKEND_AUTH_HMAC_SECRET: 'b'.repeat(32), NINES_BACKEND_AUTH_KEY_ID: 'api-backend-v1',
    }, { requireDatabase: false })).toThrow('SECURITY_OPERATIONAL_CONTROLS_ENABLED')
  })
})

describe('Admin BFF configuration', () => {
  it('requires explicit server-side principals and both authenticated service targets', () => {
    expect(() => loadConfig({ ...baseEnvironment, NODE_ENV: 'development',
      NINES_ADMIN_BFF_ENABLED: 'true' }, { requireDatabase: false }))
      .toThrow('NINES_ADMIN_PRINCIPALS')
    const config = loadConfig({ ...baseEnvironment, NODE_ENV: 'development',
      NINES_ADMIN_BFF_ENABLED: 'true',
      NINES_ADMIN_PRINCIPALS: JSON.stringify({ 'auth0|ops': {
        role: 'operations_admin', displayName: 'Local Operations' } }),
      FINANCIAL_SERVICE_BASE_URL: 'http://financial.test',
      NINES_BACKEND_SERVICE_BASE_URL: 'http://backend.test',
      FINANCIAL_AUTH_HMAC_SECRET: 'f'.repeat(32), FINANCIAL_AUTH_KEY_ID: 'api-financial-v1',
      NINES_BACKEND_AUTH_HMAC_SECRET: 'b'.repeat(32), NINES_BACKEND_AUTH_KEY_ID: 'api-backend-v1',
    }, { requireDatabase: false })
    expect(config.adminBff.principals['auth0|ops']).toEqual({
      role: 'operations_admin', displayName: 'Local Operations' })
  })

  it('rejects superuser mappings and development authentication fixtures', () => {
    expect(() => loadConfig({ ...baseEnvironment, NODE_ENV: 'development',
      NINES_ADMIN_PRINCIPALS: JSON.stringify({ 'auth0|root': { role: 'super_admin' } }),
    }, { requireDatabase: false })).toThrow('invalid role')
    expect(() => loadConfig({ ...baseEnvironment, NODE_ENV: 'production',
      PUBLIC_API_BASE_URL: 'https://api.example', NINES_ADMIN_DEV_AUTH_BYPASS: 'true',
    }, { requireDatabase: false })).toThrow('forbidden in production')
    expect(() => loadConfig({ ...baseEnvironment, NODE_ENV: 'production',
      PUBLIC_API_BASE_URL: 'https://api.example',
      NINES_ADMIN_PRINCIPALS: JSON.stringify({ 'local|fixture-admin': { role: 'viewer' } }),
    }, { requireDatabase: false })).toThrow('subjects are forbidden in production')
  })
})
