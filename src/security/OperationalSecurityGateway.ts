import { createHash } from 'node:crypto'
import type { RequestHandler } from 'express'
import type { AuthenticatedRequest } from '../auth/auth0Jwt.js'
import { AppError } from '../shared/http/AppError.js'
import { requireRequestContext } from '../shared/http/requestContext.js'
import { HmacServiceAuthenticator } from '../shared/security/ServiceMessageAuthentication.js'
import type { CanonicalJson } from '../shared/contracts/canonicalJson.js'

export type SecurityScope = 'authentication'|'wager'|'withdrawal'|'funding'|'administration'
export type SecurityEventType = 'authentication_failure'|'authorization_failure'|'repeated_economic_request'|
  'account_restriction_violation'|'administrative_access_violation'|'security_dependency_failure'
export interface SecurityActor { type: 'anonymous'|'player'|'administrator'|'service'|'system'; id: string|null }

export interface OperationalSecurityGatewayContract {
  guard(scope: SecurityScope, actor: (request: AuthenticatedRequest) => SecurityActor): RequestHandler
  record(input: { actor: SecurityActor; eventType: SecurityEventType;
    outcome: 'denied'|'failure'|'observed'; correlationId: string|null;
    metadata?: Record<string,string|number|boolean|null> }): Promise<void>
}

export class OperationalSecurityGateway implements OperationalSecurityGatewayContract {
  private readonly authenticator: HmacServiceAuthenticator
  constructor(private readonly options: { environment: string; baseUrl: string; keyId: string;
    secret: string; fetchImpl?: typeof fetch; clock?: () => Date }) {
    this.authenticator = new HmacServiceAuthenticator({ serviceId: 'nines-api', keyId: options.keyId,
      secret: options.secret, environment: options.environment, clock: options.clock })
  }

  guard(scope: SecurityScope, actorResolver: (request: AuthenticatedRequest) => SecurityActor): RequestHandler {
    return (request: AuthenticatedRequest, response, next) => {
      let actor: SecurityActor
      try { actor = actorResolver(request) } catch (error) { next(error); return }
      const correlationId = requireRequestContext(request).correlationId
      const actorKey = createHash('sha256').update(['NINES-RATE-LIMIT-V1', this.options.environment,
        scope, actor.type, actor.id ?? 'unknown'].join('\n')).digest('hex')
      void this.post('/internal/v1/controls/check', { scope, actorKey, actor, correlationId })
        .then((result) => {
          const decision = result as { allowed?: unknown; retryAfterSeconds?: unknown }
          if (decision.allowed !== true) {
            const retryAfter = Number(decision.retryAfterSeconds)
            if (Number.isFinite(retryAfter) && retryAfter > 0) response.setHeader('Retry-After', String(retryAfter))
            throw new AppError({ status: 429, code: 'RATE_LIMIT_EXCEEDED',
              message: `Security rate limit exceeded for ${scope}`,
              publicMessage: 'Too many requests. Please try again later.' })
          }
          next()
        }).catch((error) => next(error instanceof AppError ? error : new AppError({ status: 503,
          code: 'SECURITY_CONTROL_UNAVAILABLE', message: 'Security control state could not be verified',
          publicMessage: 'This operation is temporarily unavailable', cause: error })))
    }
  }

  async record(input: { actor: SecurityActor; eventType: SecurityEventType;
    outcome: 'denied'|'failure'|'observed'; correlationId: string|null;
    metadata?: Record<string,string|number|boolean|null> }): Promise<void> {
    await this.post('/internal/v1/security-events', { ...input,
      occurredAt: (this.options.clock ?? (() => new Date()))().toISOString() })
  }

  private async post(path: string, body: Record<string, unknown>): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch
    let response: Response
    try {
      response = await fetchImpl(`${this.options.baseUrl}${path}`, { method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json',
          ...this.authenticator.sign('POST', path, body as CanonicalJson) }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(3_000) })
    } catch (error) { throw new Error('Security service unavailable', { cause: error }) }
    const payload = await response.json().catch(() => null)
    if (response.status === 429) return payload
    if (!response.ok) throw new Error(`Security service rejected request with ${response.status}`)
    return payload
  }
}

export function anonymousConnectionActor(request: AuthenticatedRequest): SecurityActor {
  // Forwarding headers are deliberately ignored: only the server-observed peer is trusted.
  return { type: 'anonymous', id: request.socket.remoteAddress ?? 'unknown-peer' }
}

export function authenticatedPlayerActor(request: AuthenticatedRequest): SecurityActor {
  if (!request.identity) throw new AppError({ status: 500, code: 'AUTH_CONTEXT_MISSING',
    message: 'Authenticated identity was not attached' })
  return { type: 'player', id: request.identity.subject }
}
