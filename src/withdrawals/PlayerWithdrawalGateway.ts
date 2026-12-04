import type { CanonicalJson } from '../shared/contracts/canonicalJson.js'
import { canonicalizeJson } from '../shared/contracts/canonicalJson.js'
import { AppError } from '../shared/http/AppError.js'
import { HmacServiceAuthenticator } from '../shared/security/ServiceMessageAuthentication.js'

const REQUEST_PATH = '/internal/v1/player-withdrawals/request'
const GET_PATH = '/internal/v1/player-withdrawals/get'
const HISTORY_PATH = '/internal/v1/player-withdrawals/history'
const CANCEL_PATH = '/internal/v1/player-withdrawals/cancel'
const MINOR = /^(0|[1-9][0-9]*)$/

export type LocalWithdrawalOutcome = 'success' | 'failure' | 'cancelable'

export interface PlayerWithdrawal {
  withdrawalRequestId: string
  playerId: string
  currency: 'NINES'
  amountMinorUnits: string
  status: string
  reviewReasonCode: string | null
  failureReasonCode: string | null
  createdAt: string
  updatedAt: string
  reservedAt: string | null
  cancelledAt: string | null
  providerSubmission: null | {
    provider: 'simulated'
    providerStatus: string
    lastSubmittedAt: string
    lastStatusSyncedAt: string | null
  }
}

export interface PlayerWithdrawalState {
  schemaVersion: 'nines-player-withdrawals.v1'
  playerId: string
  balance: {
    currency: 'NINES'
    scale: 6
    availableMinor: string
    lockedMinor: string
    displayMinor: string
    effectiveStatus: string
    asOf: string
  }
  withdrawals: PlayerWithdrawal[]
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function parseState(value: unknown, expectedPlayerId: string): PlayerWithdrawalState {
  if (!value || typeof value !== 'object') throw new Error('invalid withdrawal response')
  const state = value as Record<string, unknown>
  const balance = state.balance as Record<string, unknown> | null
  if (state.schemaVersion !== 'nines-player-withdrawals.v1' ||
      state.playerId !== expectedPlayerId || !balance || balance.currency !== 'NINES' ||
      balance.scale !== 6 || typeof balance.availableMinor !== 'string' ||
      typeof balance.lockedMinor !== 'string' || typeof balance.displayMinor !== 'string' ||
      !MINOR.test(balance.availableMinor) || !MINOR.test(balance.lockedMinor) ||
      !MINOR.test(balance.displayMinor) || typeof balance.effectiveStatus !== 'string' ||
      !timestamp(balance.asOf) || !Array.isArray(state.withdrawals)) {
    throw new Error('invalid withdrawal response')
  }
  for (const item of state.withdrawals) {
    if (!item || typeof item !== 'object') throw new Error('invalid withdrawal response')
    const withdrawal = item as Record<string, unknown>
    if (typeof withdrawal.withdrawalRequestId !== 'string' ||
        withdrawal.playerId !== expectedPlayerId || withdrawal.currency !== 'NINES' ||
        typeof withdrawal.amountMinorUnits !== 'string' || !MINOR.test(withdrawal.amountMinorUnits) ||
        typeof withdrawal.status !== 'string' || !timestamp(withdrawal.createdAt) ||
        !timestamp(withdrawal.updatedAt)) {
      throw new Error('invalid withdrawal response')
    }
  }
  return state as unknown as PlayerWithdrawalState
}

export class PlayerWithdrawalGateway {
  private readonly authenticator: HmacServiceAuthenticator

  constructor(private readonly options: {
    environment: 'development' | 'test' | 'production'
    baseUrl: string
    keyId: string
    secret: string
    timeoutMs?: number
    fetcher?: typeof fetch
    clock?: () => Date
  }) {
    if (options.environment === 'production') {
      throw new Error('Local simulated player withdrawals cannot be enabled in production')
    }
    this.authenticator = new HmacServiceAuthenticator({ serviceId: 'nines-api',
      keyId: options.keyId, secret: options.secret, environment: options.environment,
      clock: options.clock })
  }

  request(input: { playerId: string; amountMinor: string; idempotencyKey: string;
    simulationOutcome?: LocalWithdrawalOutcome }): Promise<PlayerWithdrawalState> {
    return this.postState(REQUEST_PATH, {
      schemaVersion: 'nines-player-withdrawal-request.v1',
      playerId: input.playerId,
      amountMinor: input.amountMinor,
      idempotencyKey: input.idempotencyKey,
      ...(input.simulationOutcome ? { simulationOutcome: input.simulationOutcome } : {}),
    }, input.playerId)
  }

  get(playerId: string, withdrawalRequestId: string): Promise<PlayerWithdrawalState> {
    return this.postState(GET_PATH, { schemaVersion: 'nines-player-withdrawal-query.v1',
      playerId, withdrawalRequestId }, playerId)
  }

  history(playerId: string): Promise<PlayerWithdrawalState> {
    return this.postState(HISTORY_PATH, { schemaVersion: 'nines-player-withdrawal-query.v1',
      playerId }, playerId)
  }

  cancel(input: { playerId: string; withdrawalRequestId: string;
    idempotencyKey: string }): Promise<PlayerWithdrawalState> {
    return this.postState(CANCEL_PATH, { schemaVersion: 'nines-player-withdrawal-cancel.v1',
      playerId: input.playerId, withdrawalRequestId: input.withdrawalRequestId,
      idempotencyKey: input.idempotencyKey }, input.playerId)
  }

  private async postState(path: string, body: CanonicalJson,
    playerId: string): Promise<PlayerWithdrawalState> {
    const payload = await this.post(path, body)
    try {
      return parseState(payload, playerId)
    } catch (cause) {
      throw new AppError({ status: 503, code: 'FINANCIAL_WITHDRAWAL_RESPONSE_INVALID',
        message: 'Financial returned an invalid withdrawal response',
        publicMessage: 'Withdrawal services are temporarily unavailable', cause })
    }
  }

  private async post(path: string, body: CanonicalJson): Promise<unknown> {
    const headers = this.authenticator.sign('POST', path, body)
    let response: Response
    try {
      response = await (this.options.fetcher ?? fetch)(new URL(path, this.options.baseUrl), {
        method: 'POST', signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
        headers: { ...headers, 'content-type': 'application/json' },
        body: canonicalizeJson(body),
      })
    } catch (cause) {
      throw new AppError({ status: 503, code: 'WITHDRAWAL_SERVICE_UNAVAILABLE',
        message: 'Financial withdrawal request failed',
        publicMessage: 'Withdrawal services are temporarily unavailable', cause })
    }
    const payload = await response.json().catch(() => null) as unknown
    if (!response.ok) {
      const downstream = payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { code?: unknown; message?: unknown } }).error : undefined
      throw new AppError({ status: response.status >= 500 ? 503 : response.status,
        code: typeof downstream?.code === 'string' ? downstream.code : 'WITHDRAWAL_REQUEST_REJECTED',
        message: 'Financial rejected the withdrawal request',
        publicMessage: typeof downstream?.message === 'string'
          ? downstream.message : 'The withdrawal request was rejected' })
    }
    return payload
  }
}
