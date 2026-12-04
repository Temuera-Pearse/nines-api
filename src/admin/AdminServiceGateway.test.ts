import { describe, expect, it, vi } from 'vitest'
import { hashCanonicalJson } from '../shared/contracts/canonicalJson.js'
import { verifyHmacSignature } from '../shared/security/ServiceMessageAuthentication.js'
import { AdminServiceGateway } from './AdminServiceGateway.js'

const secret = 'api-to-financial-admin-secret-1234567890'
const now = new Date('2026-11-10T00:00:00.000Z')

describe('Admin service gateway', () => {
  it('sends a complete HMAC-authenticated service tuple and no browser authority headers', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const path = '/internal/v1/admin/health'
      expect(String(input)).toBe(`http://financial.test${path}`)
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('x-nines-admin-role')).toBe(false)
      expect(headers.get('x-nines-content-sha256')).toBe(hashCanonicalJson(null))
      expect(verifyHmacSignature({ method: 'GET', path, environment: 'test',
        serviceId: headers.get('x-nines-service-id')!, keyId: headers.get('x-nines-key-id')!,
        requestId: headers.get('x-nines-request-id')!, sentAt: headers.get('x-nines-sent-at')!,
        contentHash: headers.get('x-nines-content-sha256')!,
        signature: headers.get('x-nines-signature')!, secret })).toBe(true)
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    })
    const gateway = new AdminServiceGateway({ environment: 'test',
      financial: { baseUrl: 'http://financial.test', keyId: 'api-financial-v1', secret },
      backend: { baseUrl: 'http://backend.test', keyId: 'api-backend-v1', secret: 'b'.repeat(32) },
      fetchImpl: fetchImpl as typeof fetch, clock: () => now })
    await expect(gateway.get('financial', '/internal/v1/admin/health'))
      .resolves.toEqual({ status: 'ok' })
  })

  it('fails closed when the downstream rejects service authentication', async () => {
    const gateway = new AdminServiceGateway({ environment: 'test',
      financial: { baseUrl: 'http://financial.test', keyId: 'wrong-key', secret },
      backend: { baseUrl: 'http://backend.test', keyId: 'api-backend-v1', secret: 'b'.repeat(32) },
      fetchImpl: vi.fn(async () => new Response('{}', { status: 403,
        headers: { 'content-type': 'application/json' } })) as typeof fetch, clock: () => now })
    await expect(gateway.get('financial', '/internal/v1/admin/health'))
      .rejects.toMatchObject({ code: 'ADMIN_SERVICE_REJECTED', status: 503 })
  })
})
