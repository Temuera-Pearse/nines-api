import type { CanonicalJson } from '../shared/contracts/canonicalJson.js'
import { canonicalizeJson } from '../shared/contracts/canonicalJson.js'
import { HmacServiceAuthenticator } from '../shared/security/ServiceMessageAuthentication.js'
import { AppError } from '../shared/http/AppError.js'

const FINANCIAL_STATE_PATH = '/internal/v1/player-gameplay-state'
const BACKEND_WAGER_PATH = '/internal/v1/player-wagers'

export interface GameplayState {
  schemaVersion: 'nines-player-gameplay-state.v1'
  balance: {
    currency: 'NINES'
    scale: 6
    availableMinor: string
    lockedMinor: string
    displayMinor: string
    effectiveStatus: string
    asOf: string
  }
  wagers: Array<{
    betId: string
    raceRef: string
    selectionId: string
    stakeMinor: string
    status: string
    rejectionCode: string | null
    acceptedAt: string | null
    updatedAt: string
    poolStatus: string
    winningSelectionId: string | null
    settlementStatus: string | null
    settledAt: string | null
    payoutMinor: string | null
  }>
}

export interface PlayerWagerInput {
  playerId: string
  raceRef: string
  selectionId: string
  stakeMinor: string
  idempotencyKey: string
  authenticatedAt: string
  correlationId: string
}

interface GatewayTarget {
  baseUrl: string
  keyId: string
  secret: string
}

export class PlayerGameplayGateway {
  private readonly financialAuth: HmacServiceAuthenticator
  private readonly backendAuth: HmacServiceAuthenticator

  constructor(private readonly options: {
    environment: 'development' | 'test' | 'production'
    financial: GatewayTarget
    backend: GatewayTarget
    timeoutMs?: number
    fetcher?: typeof fetch
    clock?: () => Date
  }) {
    this.financialAuth = new HmacServiceAuthenticator({ serviceId: 'nines-api',
      keyId: options.financial.keyId, secret: options.financial.secret,
      environment: options.environment, clock: options.clock })
    this.backendAuth = new HmacServiceAuthenticator({ serviceId: 'nines-api',
      keyId: options.backend.keyId, secret: options.backend.secret,
      environment: options.environment, clock: options.clock })
  }

  getState(playerId: string, raceRef: string | null): Promise<GameplayState> {
    const body = { schemaVersion: 'nines-player-gameplay-query.v1', playerId, raceRef }
    return this.post<GameplayState>(this.options.financial.baseUrl, FINANCIAL_STATE_PATH,
      body, this.financialAuth)
  }

  placeWager(input: PlayerWagerInput): Promise<unknown> {
    const body = {
      schemaVersion: 'nines-player-wager-request.v1',
      playerId: input.playerId,
      raceRef: input.raceRef,
      selectionId: input.selectionId,
      stake: { currency: 'NINES', scale: 6, minorUnits: input.stakeMinor },
      idempotencyKey: input.idempotencyKey,
      authenticatedAt: input.authenticatedAt,
      correlationId: input.correlationId,
    }
    return this.post(this.options.backend.baseUrl, BACKEND_WAGER_PATH, body, this.backendAuth)
  }

  private async post<T>(baseUrl: string, path: string, body: CanonicalJson,
    authenticator: HmacServiceAuthenticator): Promise<T> {
    const headers = authenticator.sign('POST', path, body)
    let response: Response
    try {
      response = await (this.options.fetcher ?? fetch)(new URL(path, baseUrl), {
        method: 'POST', signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
        headers: { ...headers, 'content-type': 'application/json' },
        body: canonicalizeJson(body),
      })
    } catch (cause) {
      throw new AppError({ status: 503, code: 'GAMEPLAY_SERVICE_UNAVAILABLE',
        message: 'Gameplay service request failed',
        publicMessage: 'Gameplay services are temporarily unavailable', cause })
    }
    const payload = await response.json().catch(() => null) as unknown
    if (!response.ok) {
      const downstream = payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { code?: unknown; message?: unknown } }).error : undefined
      throw new AppError({ status: response.status >= 500 ? 503 : response.status,
        code: typeof downstream?.code === 'string' ? downstream.code : 'GAMEPLAY_REQUEST_REJECTED',
        message: 'Gameplay service rejected the request',
        publicMessage: typeof downstream?.message === 'string'
          ? downstream.message : 'The gameplay request was rejected' })
    }
    return payload as T
  }
}
