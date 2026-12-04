import { describe, expect, it, vi } from 'vitest'
import { verifyHmacSignature } from '../shared/security/ServiceMessageAuthentication.js'
import { anonymousConnectionActor, OperationalSecurityGateway } from './OperationalSecurityGateway.js'

const now = new Date('2026-11-11T00:00:00.000Z')
const secret = 'api-security-operational-secret-at-least-32'

function request(headers: Record<string,string> = {}) {
  return { socket: { remoteAddress: '10.0.0.7' }, headers,
    context: { correlationId: 'corr-security', logger: {} },
  } as any
}

function response() {
  return { setHeader: vi.fn() } as any
}

describe('OperationalSecurityGateway', () => {
  it('uses the observed peer rather than forged forwarding headers and signs the control call', async () => {
    const bodies: any[] = []
    const fetchImpl = vi.fn(async (input: string|URL|Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)); bodies.push(body)
      const headers = new Headers(init?.headers); const path = '/internal/v1/controls/check'
      expect(String(input)).toBe(`http://security.test${path}`)
      expect(verifyHmacSignature({ method: 'POST', path, environment: 'test',
        serviceId: headers.get('x-nines-service-id')!, keyId: headers.get('x-nines-key-id')!,
        requestId: headers.get('x-nines-request-id')!, sentAt: headers.get('x-nines-sent-at')!,
        contentHash: headers.get('x-nines-content-sha256')!, signature: headers.get('x-nines-signature')!,
        secret })).toBe(true)
      return new Response(JSON.stringify({ allowed: true, remaining: 1 }), { status: 200,
        headers: { 'content-type': 'application/json' } })
    })
    const gateway = new OperationalSecurityGateway({ environment: 'test',
      baseUrl: 'http://security.test', keyId: 'api-security-v1', secret,
      fetchImpl: fetchImpl as typeof fetch, clock: () => now })
    const guard = gateway.guard('authentication', anonymousConnectionActor)
    for (const forged of ['203.0.113.1','198.51.100.9']) {
      await new Promise<void>((resolve, reject) => guard(request({ 'x-forwarded-for': forged }), response(),
        (error?: unknown) => error ? reject(error) : resolve()))
    }
    expect(bodies[0].actor).toEqual({ type: 'anonymous', id: '10.0.0.7' })
    expect(bodies[0].actorKey).toBe(bodies[1].actorKey)
  })

  it('fails closed before the protected handler when Security is unavailable', async () => {
    const gateway = new OperationalSecurityGateway({ environment: 'test',
      baseUrl: 'http://security.test', keyId: 'api-security-v1', secret,
      fetchImpl: vi.fn(async () => { throw new Error('offline') }) as typeof fetch, clock: () => now })
    const error = await new Promise<unknown>((resolve) => gateway.guard('wager', () => ({
      type: 'player', id: 'player-1' }))(request(), response(), resolve))
    expect(error).toMatchObject({ status: 503, code: 'SECURITY_CONTROL_UNAVAILABLE' })
  })

  it('propagates central rate denial without invoking the protected handler', async () => {
    const gateway = new OperationalSecurityGateway({ environment: 'test',
      baseUrl: 'http://security.test', keyId: 'api-security-v1', secret,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ allowed: false, retryAfterSeconds: 12 }),
        { status: 429, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      clock: () => now })
    const output = response()
    const error = await new Promise<unknown>((resolve) => gateway.guard('withdrawal', () => ({
      type: 'player', id: 'player-1' }))(request(), output, resolve))
    expect(error).toMatchObject({ status: 429, code: 'RATE_LIMIT_EXCEEDED' })
    expect(output.setHeader).toHaveBeenCalledWith('Retry-After', '12')
  })
})
