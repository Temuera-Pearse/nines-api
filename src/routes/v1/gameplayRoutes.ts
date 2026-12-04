import { Router, type RequestHandler } from 'express'
import type { AuthenticatedRequest } from '../../auth/auth0Jwt.js'
import type { ResolveOrCreatePlayerService } from '../../players/application/ResolveOrCreatePlayerService.js'
import type { GetCurrentPlayerService } from '../../players/application/GetCurrentPlayerService.js'
import type { PlayerGameplayGateway } from '../../gameplay/PlayerGameplayGateway.js'
import { AppError, isAppError } from '../../shared/http/AppError.js'
import { requireRequestContext } from '../../shared/http/requestContext.js'
import type { OperationalSecurityGatewayContract } from '../../security/OperationalSecurityGateway.js'

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
const RACE_REF = /^N9-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/
const SELECTION = /^[A-Za-z0-9:_-]{1,200}$/
const MINOR = /^[1-9][0-9]{0,19}$/

export interface GameplayRouteDependencies {
  requireIdentity: RequestHandler
  resolvePlayer: ResolveOrCreatePlayerService
  getCurrentPlayer: GetCurrentPlayerService
  gameplayGateway?: PlayerGameplayGateway
  wagerSecurityGuard?: RequestHandler
  operationalSecurity?: OperationalSecurityGatewayContract
  clock?: () => Date
}

function identity(request: AuthenticatedRequest) {
  if (!request.identity) throw new AppError({ status: 500, code: 'AUTH_CONTEXT_MISSING',
    message: 'Authenticated identity was not attached', publicMessage: 'An unexpected error occurred' })
  return request.identity
}

export function createGameplayRouter(dependencies: GameplayRouteDependencies): Router {
  const router = Router()
  if (!dependencies.gameplayGateway) return router
  const clock = dependencies.clock ?? (() => new Date())

  router.get('/gameplay', dependencies.requireIdentity,
    (request: AuthenticatedRequest, response, next) => {
      const raceRefValue = typeof request.query.raceRef === 'string' ? request.query.raceRef : null
      if (raceRefValue !== null && !RACE_REF.test(raceRefValue)) {
        next(new AppError({ status: 400, code: 'INVALID_RACE_REF', message: 'raceRef is invalid' })); return
      }
      const context = requireRequestContext(request)
      void dependencies.resolvePlayer.execute(identity(request), { correlationId: context.correlationId })
        .then(({ player }) => dependencies.gameplayGateway!.getState(player.id, raceRefValue))
        .then((state) => response.status(200).json(state)).catch(next)
    })

  router.post('/wagers', dependencies.requireIdentity, ...(dependencies.wagerSecurityGuard ? [dependencies.wagerSecurityGuard] : []),
    (request: AuthenticatedRequest, response, next) => {
      const context = requireRequestContext(request)
      const idempotencyKey = request.header('idempotency-key')?.trim() ?? ''
      const body = request.body as { raceRef?: unknown; selectionId?: unknown; stakeMinor?: unknown }
      if (!SAFE_KEY.test(idempotencyKey)) {
        next(new AppError({ status: 400, code: 'IDEMPOTENCY_KEY_INVALID',
          message: 'A valid Idempotency-Key is required' })); return
      }
      if (typeof body.raceRef !== 'string' || !RACE_REF.test(body.raceRef) ||
          typeof body.selectionId !== 'string' || !SELECTION.test(body.selectionId) ||
          typeof body.stakeMinor !== 'string' || !MINOR.test(body.stakeMinor)) {
        next(new AppError({ status: 400, code: 'INVALID_WAGER_REQUEST',
          message: 'Wager request is invalid' })); return
      }
      void dependencies.getCurrentPlayer.execute(identity(request), context.correlationId)
        .then(async (player) => {
          if (!player.permissions.placeWager) {
            await dependencies.operationalSecurity?.record({ actor: { type: 'player', id: player.playerId },
              eventType: 'account_restriction_violation', outcome: 'denied',
              correlationId: context.correlationId, metadata: { operation: 'wager' } })
            throw new AppError({ status: 403, code: 'WAGER_NOT_PERMITTED',
              message: 'Player is not eligible to place wagers' })
          }
          return dependencies.gameplayGateway!.placeWager({
          playerId: player.playerId, raceRef: body.raceRef as string,
          selectionId: body.selectionId as string, stakeMinor: body.stakeMinor as string,
          idempotencyKey, authenticatedAt: clock().toISOString(), correlationId: context.correlationId,
        })})
        .then((result) => response.status(200).json(result)).catch((error: unknown) => {
          if (isAppError(error) && /IDEMPOTENCY|REPLAY|CONFLICT/.test(error.code)) {
            void dependencies.operationalSecurity?.record({ actor: { type: 'player', id: request.identity!.subject },
              eventType: 'repeated_economic_request', outcome: 'observed',
              correlationId: context.correlationId, metadata: { operation: 'wager', category: error.code } })
              .catch(() => undefined).finally(() => next(error)); return
          }
          next(error)
        })
    })
  return router
}
