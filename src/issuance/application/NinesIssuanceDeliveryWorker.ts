import { randomUUID } from 'node:crypto'
import type { Pool, QueryResultRow } from 'pg'
import type { CanonicalJson } from '../../shared/contracts/canonicalJson.js'
import type { AppLogger } from '../../shared/observability/logger.js'
import { HmacServiceAuthenticator } from '../../shared/security/ServiceMessageAuthentication.js'
import type { NinesEnvironment, NinesIssuanceAuthorizationV1 } from '../domain/NinesIssuanceAuthorization.js'
import {
  hashNinesIssuanceAcknowledgement,
  parseNinesIssuanceAcknowledgement,
  type NinesIssuanceAcknowledgementV1,
} from '../domain/NinesIssuanceAcknowledgement.js'

const PATH = '/internal/v1/nines-issuance-authorizations'

interface DeliveryClaim extends QueryResultRow {
  authorization_id: string
  workflow_id: string
  workflow_version: number
  lease_token: string
  attempt_count: number
  payload: NinesIssuanceAuthorizationV1
  payload_hash: string
  environment: NinesEnvironment
  player_id: string
  issued_currency: 'NINES'
  issued_scale: 6
  issued_minor_units: string
}

export class NinesIssuanceDeliveryWorker {
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<void> | null = null
  private readonly authenticator: HmacServiceAuthenticator

  constructor(private readonly pool: Pool, private readonly baseUrl: string,
    environment: string, secret: string, keyId: string, private readonly logger: AppLogger,
    private readonly pollIntervalMs = 1000, private readonly fetcher: typeof fetch = fetch) {
    this.authenticator = new HmacServiceAuthenticator({ serviceId: 'nines-api', keyId,
      secret, environment })
  }

  start(): void {
    if (this.timer) return
    this.runOnce()
    this.timer = setInterval(() => this.runOnce(), this.pollIntervalMs)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.inFlight
  }

  async processOne(): Promise<'no_work' | 'acknowledged' | 'retry_wait' | 'reconciliation_required'> {
    const claim = await this.claim()
    if (!claim) return 'no_work'
    const startedAt = new Date()
    const headers = this.authenticator.sign('POST', PATH, claim.payload as unknown as CanonicalJson)
    let response: Response
    try {
      response = await this.fetcher(`${this.baseUrl}${PATH}`, { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(claim.payload), signal: AbortSignal.timeout(10_000) })
    } catch (error) {
      await this.fail(claim, headers['x-nines-request-id'], startedAt, null,
        'FINANCIAL_NETWORK_ERROR', true, error instanceof Error ? error.message : 'network failure')
      return 'retry_wait'
    }
    const responseText = await response.text()
    let value: unknown
    try { value = responseText ? JSON.parse(responseText) : null } catch { value = null }
    if (response.status === 200 || response.status === 201) {
      let acknowledgement: NinesIssuanceAcknowledgementV1
      try {
        acknowledgement = parseNinesIssuanceAcknowledgement(value)
        this.assertMatches(claim, acknowledgement)
      } catch (error) {
        await this.fail(claim, headers['x-nines-request-id'], startedAt, response.status,
          'FINANCIAL_ACKNOWLEDGEMENT_MISMATCH', false,
          error instanceof Error ? error.message : 'invalid acknowledgement')
        return 'reconciliation_required'
      }
      await this.acknowledge(claim, headers['x-nines-request-id'], startedAt,
        response.status, acknowledgement)
      return 'acknowledged'
    }
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500
    await this.fail(claim, headers['x-nines-request-id'], startedAt, response.status,
      retryable ? 'FINANCIAL_RETRYABLE_RESPONSE' : 'FINANCIAL_PERMANENT_RESPONSE', retryable,
      responseText.slice(0, 500))
    return retryable ? 'retry_wait' : 'reconciliation_required'
  }

  private runOnce(): void {
    if (this.inFlight) return
    this.inFlight = this.processOne().then(() => undefined).catch((error: unknown) =>
      this.logger.error({ event: 'nines_issuance_delivery_failed', err: error }))
      .finally(() => { this.inFlight = null })
  }

  private async claim(): Promise<DeliveryClaim | null> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const leaseToken = randomUUID()
      const claimed = await client.query<DeliveryClaim>(`WITH candidate AS (
          SELECT delivery.authorization_id
          FROM nines_issuance_deliveries delivery
          JOIN funding_valuation_workflows workflow ON workflow.id=delivery.workflow_id
          WHERE workflow.state='issuance_pending'
            AND (workflow.lease_token IS NULL OR workflow.lease_expires_at <= NOW())
            AND ((delivery.delivery_status IN ('pending','retry_wait') AND delivery.next_attempt_at <= NOW())
              OR (delivery.delivery_status='leased' AND delivery.lease_expires_at <= NOW()))
          ORDER BY delivery.next_attempt_at,delivery.created_at,delivery.authorization_id
          FOR UPDATE OF delivery SKIP LOCKED LIMIT 1
        ), claimed_delivery AS (
          UPDATE nines_issuance_deliveries delivery SET delivery_status='leased',
            attempt_count=delivery.attempt_count+1,lease_token=$1,
            lease_expires_at=NOW()+INTERVAL '60 seconds',updated_at=NOW()
          FROM candidate WHERE delivery.authorization_id=candidate.authorization_id
          RETURNING delivery.*
        ), claimed_workflow AS (
          UPDATE funding_valuation_workflows workflow SET lease_token=$1,
            lease_expires_at=NOW()+INTERVAL '60 seconds',attempt_count=workflow.attempt_count+1,
            version=workflow.version+1,updated_at=NOW()
          FROM claimed_delivery delivery WHERE workflow.id=delivery.workflow_id
          RETURNING workflow.id,workflow.version
        )
        SELECT auth_evidence.id AS authorization_id,auth_evidence.workflow_id,
          workflow.version AS workflow_version,delivery.lease_token,delivery.attempt_count,
          auth_evidence.payload,auth_evidence.payload_hash,auth_evidence.environment,
          auth_evidence.player_id,auth_evidence.issued_currency,auth_evidence.issued_scale,
          auth_evidence.issued_minor_units::TEXT
        FROM claimed_delivery delivery
        JOIN claimed_workflow workflow ON workflow.id=delivery.workflow_id
        JOIN nines_issuance_authorizations auth_evidence
          ON auth_evidence.id=delivery.authorization_id`,
      [leaseToken])
      await client.query('COMMIT')
      return claimed.rows[0] ?? null
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }

  private assertMatches(claim: DeliveryClaim, ack: NinesIssuanceAcknowledgementV1): void {
    if (ack.environment !== claim.environment || ack.authorizationId !== claim.authorization_id ||
        ack.authorizationPayloadHash !== claim.payload_hash || ack.playerId !== claim.player_id ||
        ack.issuance.currency !== claim.issued_currency || ack.issuance.scale !== claim.issued_scale ||
        ack.issuance.minorUnits !== claim.issued_minor_units || ack.causationId !== claim.authorization_id) {
      throw new Error('Financial acknowledgement does not match the immutable authorization')
    }
  }

  private async acknowledge(claim: DeliveryClaim, requestId: string, startedAt: Date,
    httpStatus: number, ack: NinesIssuanceAcknowledgementV1): Promise<void> {
    const client = await this.pool.connect()
    const now = new Date()
    const hash = hashNinesIssuanceAcknowledgement(ack)
    try {
      await client.query('BEGIN')
      const delivery = await client.query(`UPDATE nines_issuance_deliveries SET
        delivery_status='acknowledged',lease_token=NULL,lease_expires_at=NULL,
        last_error_code=NULL,acknowledged_at=$3,updated_at=$3
        WHERE authorization_id=$1 AND lease_token=$2 AND delivery_status='leased' RETURNING authorization_id`,
      [claim.authorization_id, claim.lease_token, now])
      if (!delivery.rowCount) { await client.query('ROLLBACK'); return }
      await client.query(`INSERT INTO nines_issuance_acknowledgements
        (authorization_id,schema_version,event_type,issuer,audience,environment,
         authorization_payload_hash,financial_consumption_id,ledger_transaction_id,player_id,
         currency,scale,minor_units,result,processed_at,correlation_id,causation_id,
         acknowledgement,acknowledgement_hash,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::numeric,$14,$15,$16,$17,$18::jsonb,$19,$20)
        ON CONFLICT (authorization_id) DO NOTHING`, [claim.authorization_id, ack.schemaVersion,
        ack.eventType, ack.issuer, ack.audience, ack.environment, ack.authorizationPayloadHash,
        ack.financialConsumptionId, ack.ledgerTransactionId, ack.playerId, ack.issuance.currency,
        ack.issuance.scale, ack.issuance.minorUnits, ack.result, ack.processedAt,
        ack.correlationId, ack.causationId, JSON.stringify(ack), hash, now])
      await client.query(`INSERT INTO nines_issuance_delivery_attempts
        (id,authorization_id,attempt_number,request_id,started_at,completed_at,http_status,
         outcome,acknowledgement_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,'acknowledged',$8)`,
      [randomUUID(), claim.authorization_id, claim.attempt_count, requestId, startedAt, now,
        httpStatus, hash])
      const workflow = await client.query(`UPDATE funding_valuation_workflows SET
        state='issuance_completed',lease_token=NULL,lease_expires_at=NULL,last_error_code=NULL,
        version=version+1,updated_at=$4
        WHERE id=$1 AND lease_token=$2 AND version=$3 AND state='issuance_pending' RETURNING id`,
      [claim.workflow_id, claim.lease_token, claim.workflow_version, now])
      if (!workflow.rowCount) throw new Error('Issuance delivery workflow lease was lost')
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }

  private async fail(claim: DeliveryClaim, requestId: string, startedAt: Date,
    httpStatus: number | null, errorCode: string, retryable: boolean, detail: string): Promise<void> {
    const client = await this.pool.connect()
    const now = new Date()
    const terminal = !retryable || claim.attempt_count >= 12
    try {
      await client.query('BEGIN')
      const delivery = await client.query(`UPDATE nines_issuance_deliveries SET
        delivery_status=$3,lease_token=NULL,lease_expires_at=NULL,last_error_code=$4,
        next_attempt_at=$5,updated_at=$6
        WHERE authorization_id=$1 AND lease_token=$2 AND delivery_status='leased' RETURNING authorization_id`,
      [claim.authorization_id, claim.lease_token,
        terminal ? 'reconciliation_required' : 'retry_wait', errorCode,
        new Date(now.getTime() + Math.min(300_000, 1000 * (2 ** Math.min(claim.attempt_count, 8)))), now])
      if (!delivery.rowCount) { await client.query('ROLLBACK'); return }
      await client.query(`INSERT INTO nines_issuance_delivery_attempts
        (id,authorization_id,attempt_number,request_id,started_at,completed_at,http_status,
         outcome,error_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), claim.authorization_id, claim.attempt_count, requestId, startedAt, now,
        httpStatus, terminal ? 'reconciliation_required' : 'retry_wait', errorCode])
      const workflow = await client.query(`UPDATE funding_valuation_workflows SET
        state=$4,lease_token=NULL,lease_expires_at=NULL,last_error_code=$5,
        version=version+1,updated_at=$6
        WHERE id=$1 AND lease_token=$2 AND version=$3 AND state='issuance_pending' RETURNING id`,
      [claim.workflow_id, claim.lease_token, claim.workflow_version,
        terminal ? 'reconciliation_required' : 'issuance_pending', errorCode, now])
      if (!workflow.rowCount) throw new Error('Issuance delivery workflow lease was lost')
      await client.query('COMMIT')
      this.logger[terminal ? 'error' : 'warn']({ event: 'nines_issuance_delivery_outcome',
        authorizationId: claim.authorization_id, errorCode, detail })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }
}
