import { timingSafeEqual } from 'node:crypto'
import { Router, type RequestHandler } from 'express'

import type { AuthenticatedRequest } from '../../auth/auth0Jwt.js'
import type { GetCurrentPlayerService } from '../../players/application/GetCurrentPlayerService.js'
import type { ChangeAccountStatusService } from '../../players/application/ChangeAccountStatusService.js'
import { AppError } from '../../shared/http/AppError.js'
import { requireRequestContext } from '../../shared/http/requestContext.js'

export const LOCAL_PLAYER_FIXTURE_AUTH_HEADER = 'x-nines-local-fixture-secret'

function authorizedSecret(provided: string | undefined, configured: string): boolean {
  if (!provided) return false
  const actual = Buffer.from(provided.trim())
  const expected = Buffer.from(configured)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function createLocalPlayerFixtureRouter(dependencies: {
  requireIdentity: RequestHandler
  getCurrentPlayer: GetCurrentPlayerService
  changeAccountStatus: ChangeAccountStatusService
  secret: string
}): Router {
  const router = Router()
  router.post('/activate', dependencies.requireIdentity,
    (request: AuthenticatedRequest, response, next) => {
      if (!authorizedSecret(request.header(LOCAL_PLAYER_FIXTURE_AUTH_HEADER), dependencies.secret)) {
        next(new AppError({ status: 403, code: 'LOCAL_PLAYER_FIXTURE_AUTH_FAILED',
          message: 'Local player fixture authentication failed' }))
        return
      }
      if (!request.identity) {
        next(new AppError({ status: 500, code: 'AUTH_CONTEXT_MISSING',
          message: 'Authenticated identity was not attached',
          publicMessage: 'An unexpected error occurred' }))
        return
      }
      const context = requireRequestContext(request)
      const identity = request.identity
      void dependencies.getCurrentPlayer.execute(identity, context.correlationId)
        .then(async (current) => {
          if (current.kycStatus !== 'verified') {
            throw new AppError({ status: 409, code: 'LOCAL_PLAYER_FIXTURE_KYC_REQUIRED',
              message: 'Local player activation requires verified KYC' })
          }
          if (current.accountStatus !== 'active') {
            await dependencies.changeAccountStatus.execute({ playerId: current.playerId,
              toStatus: 'active', reasonCode: 'LOCAL_PLAYER_FIXTURE_ACTIVATION' }, {
              actorType: 'local_fixture', actorId: identity.subject,
              correlationId: context.correlationId,
            })
          }
          return dependencies.getCurrentPlayer.execute(identity, context.correlationId)
        })
        .then((current) => response.status(200).json(current))
        .catch(next)
    })
  return router
}
