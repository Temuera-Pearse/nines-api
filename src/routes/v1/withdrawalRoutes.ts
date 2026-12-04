import { Router, type RequestHandler } from 'express'

import type { AuthenticatedRequest } from '../../auth/auth0Jwt.js'
import type { GetCurrentPlayerService } from '../../players/application/GetCurrentPlayerService.js'
import type {
  LocalWithdrawalOutcome,
  PlayerWithdrawalGateway,
} from '../../withdrawals/PlayerWithdrawalGateway.js'
import { AppError, isAppError } from '../../shared/http/AppError.js'
import { requireRequestContext } from '../../shared/http/requestContext.js'
import type { OperationalSecurityGatewayContract } from '../../security/OperationalSecurityGateway.js'

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
const MINOR = /^[1-9][0-9]{0,19}$/
const WITHDRAWAL_ID = /^wd_req_[A-Za-z0-9_-]+$/

export interface WithdrawalRouteDependencies {
  requireIdentity: RequestHandler
  getCurrentPlayer: GetCurrentPlayerService
  withdrawalGateway?: PlayerWithdrawalGateway
  withdrawalSecurityGuard?: RequestHandler
  operationalSecurity?: OperationalSecurityGatewayContract
}

function identity(request: AuthenticatedRequest) {
  if (!request.identity) throw new AppError({ status: 500, code: 'AUTH_CONTEXT_MISSING',
    message: 'Authenticated identity was not attached', publicMessage: 'An unexpected error occurred' })
  return request.identity
}

async function playerForWithdrawal(request: AuthenticatedRequest,
  dependencies: WithdrawalRouteDependencies) {
  const context = requireRequestContext(request)
  const player = await dependencies.getCurrentPlayer.execute(identity(request), context.correlationId)
  if (!player.permissions.withdraw) {
    await dependencies.operationalSecurity?.record({ actor: { type: 'player', id: player.playerId },
      eventType: 'account_restriction_violation', outcome: 'denied',
      correlationId: context.correlationId, metadata: { operation: 'withdrawal' } })
    throw new AppError({ status: 403, code: 'WITHDRAWAL_NOT_PERMITTED',
      message: 'Player is not eligible to withdraw' })
  }
  return player
}

export function createWithdrawalRouter(dependencies: WithdrawalRouteDependencies): Router {
  const router = Router()
  if (!dependencies.withdrawalGateway) return router

  router.get('/withdrawals', dependencies.requireIdentity,
    (request: AuthenticatedRequest, response, next) => {
      void playerForWithdrawal(request, dependencies)
        .then((player) => dependencies.withdrawalGateway!.history(player.playerId))
        .then((state) => response.status(200).json(state)).catch(next)
    })

  router.get('/withdrawals/:withdrawalRequestId', dependencies.requireIdentity,
    (request: AuthenticatedRequest, response, next) => {
      const withdrawalRequestId = request.params.withdrawalRequestId ?? ''
      if (!WITHDRAWAL_ID.test(withdrawalRequestId)) {
        next(new AppError({ status: 400, code: 'INVALID_WITHDRAWAL_ID',
          message: 'Withdrawal request ID is invalid' })); return
      }
      void playerForWithdrawal(request, dependencies)
        .then((player) => dependencies.withdrawalGateway!.get(player.playerId, withdrawalRequestId))
        .then((state) => response.status(200).json(state)).catch(next)
    })

  router.post('/withdrawals', dependencies.requireIdentity,
    ...(dependencies.withdrawalSecurityGuard ? [dependencies.withdrawalSecurityGuard] : []),
    (request: AuthenticatedRequest, response, next) => {
      const idempotencyKey = request.header('idempotency-key')?.trim() ?? ''
      const body = request.body as { amountMinor?: unknown; simulationOutcome?: unknown }
      if (!SAFE_KEY.test(idempotencyKey) || typeof body.amountMinor !== 'string' ||
          !MINOR.test(body.amountMinor)) {
        next(new AppError({ status: 400, code: 'INVALID_WITHDRAWAL_REQUEST',
          message: 'A valid amount and Idempotency-Key are required' })); return
      }
      if (body.simulationOutcome !== undefined && body.simulationOutcome !== 'success' &&
          body.simulationOutcome !== 'failure' && body.simulationOutcome !== 'cancelable') {
        next(new AppError({ status: 400, code: 'INVALID_WITHDRAWAL_OUTCOME',
          message: 'Withdrawal simulation outcome is invalid' })); return
      }
      void playerForWithdrawal(request, dependencies)
        .then((player) => dependencies.withdrawalGateway!.request({ playerId: player.playerId,
          amountMinor: body.amountMinor as string, idempotencyKey,
          ...(body.simulationOutcome ? {
            simulationOutcome: body.simulationOutcome as LocalWithdrawalOutcome,
          } : {}) }))
        .then((state) => response.status(201).json(state)).catch((error: unknown) => {
          if (isAppError(error) && /IDEMPOTENCY|REPLAY|CONFLICT/.test(error.code)) {
            const context = requireRequestContext(request)
            void dependencies.operationalSecurity?.record({ actor: { type: 'player', id: request.identity!.subject },
              eventType: 'repeated_economic_request', outcome: 'observed',
              correlationId: context.correlationId,
              metadata: { operation: 'withdrawal', category: error.code } })
              .catch(() => undefined).finally(() => next(error)); return
          }
          next(error)
        })
    })

  router.post('/withdrawals/:withdrawalRequestId/cancel', dependencies.requireIdentity,
    (request: AuthenticatedRequest, response, next) => {
      const idempotencyKey = request.header('idempotency-key')?.trim() ?? ''
      const withdrawalRequestId = request.params.withdrawalRequestId ?? ''
      if (!SAFE_KEY.test(idempotencyKey) || !WITHDRAWAL_ID.test(withdrawalRequestId)) {
        next(new AppError({ status: 400, code: 'INVALID_WITHDRAWAL_CANCEL',
          message: 'A valid withdrawal ID and Idempotency-Key are required' })); return
      }
      void playerForWithdrawal(request, dependencies)
        .then((player) => dependencies.withdrawalGateway!.cancel({ playerId: player.playerId,
          withdrawalRequestId, idempotencyKey }))
        .then((state) => response.status(200).json(state)).catch(next)
    })

  return router
}
