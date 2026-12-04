import { HmacServiceAuthenticator } from '../shared/security/ServiceMessageAuthentication.js'
import { AppError } from '../shared/http/AppError.js'

export type AdminService = 'financial' | 'backend' | 'security'

interface ServiceTarget {
  baseUrl: string
  keyId: string
  secret: string
}

export interface AdminServiceGatewayContract {
  get(service: AdminService, path: string): Promise<unknown>
}

export class AdminServiceGateway implements AdminServiceGatewayContract {
  private readonly authenticators: Record<AdminService, HmacServiceAuthenticator>

  constructor(private readonly options: {
    environment: string
    financial: ServiceTarget
    backend: ServiceTarget
    security?: ServiceTarget
    fetchImpl?: typeof fetch
    clock?: () => Date
  }) {
    this.authenticators = {
      financial: new HmacServiceAuthenticator({ serviceId: 'nines-api',
        keyId: options.financial.keyId, secret: options.financial.secret,
        environment: options.environment, clock: options.clock }),
      backend: new HmacServiceAuthenticator({ serviceId: 'nines-api',
        keyId: options.backend.keyId, secret: options.backend.secret,
        environment: options.environment, clock: options.clock }),
      ...(options.security ? { security: new HmacServiceAuthenticator({ serviceId: 'nines-api',
        keyId: options.security.keyId, secret: options.security.secret,
        environment: options.environment, clock: options.clock }) } : {}),
    } as Record<AdminService, HmacServiceAuthenticator>
  }

  async get(service: AdminService, path: string): Promise<unknown> {
    if (!path.startsWith('/internal/v1/admin/') || path.includes('?')) {
      throw new Error('Admin service gateway only accepts allowlisted internal paths')
    }
    const target = this.options[service]
    if (!target || !this.authenticators[service]) {
      throw new AppError({ status: 503, code: 'ADMIN_SERVICE_UNAVAILABLE',
        message: `${service} admin service is not configured`,
        publicMessage: 'Administrative data is temporarily unavailable' })
    }
    const fetchImpl = this.options.fetchImpl ?? fetch
    let response: Response
    try {
      response = await fetchImpl(`${target.baseUrl}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json', ...this.authenticators[service].sign('GET', path, null) },
        signal: AbortSignal.timeout(5_000),
      })
    } catch (error) {
      throw new AppError({ status: 503, code: 'ADMIN_SERVICE_UNAVAILABLE',
        message: `${service} admin service is unavailable`,
        publicMessage: 'Administrative data is temporarily unavailable', cause: error })
    }
    if (!response.ok) {
      throw new AppError({ status: 503, code: 'ADMIN_SERVICE_REJECTED',
        message: `${service} rejected the authenticated admin request with ${response.status}`,
        publicMessage: 'Administrative data is temporarily unavailable' })
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().includes('application/json')) {
      throw new AppError({ status: 503, code: 'ADMIN_SERVICE_INVALID_RESPONSE',
        message: `${service} returned a non-JSON admin response`,
        publicMessage: 'Administrative data is temporarily unavailable' })
    }
    try { return await response.json() }
    catch (error) {
      throw new AppError({ status: 503, code: 'ADMIN_SERVICE_INVALID_RESPONSE',
        message: `${service} returned invalid JSON`,
        publicMessage: 'Administrative data is temporarily unavailable', cause: error })
    }
  }
}
