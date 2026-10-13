import type { CanonicalJson } from '../../shared/contracts/canonicalJson.js'
import { hashCanonicalJson } from '../../shared/contracts/canonicalJson.js'
import type { NinesEnvironment } from './NinesIssuanceAuthorization.js'

export interface NinesIssuanceAcknowledgementV1 {
  readonly schemaVersion: 1
  readonly eventType: 'nines_issuance_consumed'
  readonly issuer: 'nines-financial'
  readonly audience: 'nines-api'
  readonly environment: NinesEnvironment
  readonly authorizationId: string
  readonly authorizationPayloadHash: string
  readonly financialConsumptionId: string
  readonly ledgerTransactionId: string
  readonly playerId: string
  readonly issuance: Readonly<{ currency: 'NINES'; scale: 6; minorUnits: string }>
  readonly processedAt: string
  readonly result: 'accepted' | 'already_consumed'
  readonly correlationId: string
  readonly causationId: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[0-9a-f]{64}$/
const POSITIVE_INTEGER = /^[1-9][0-9]*$/

export function parseNinesIssuanceAcknowledgement(value: unknown): NinesIssuanceAcknowledgementV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Acknowledgement is not an object')
  const item = value as Record<string, unknown>
  const issuance = item.issuance
  if (item.schemaVersion !== 1 || item.eventType !== 'nines_issuance_consumed' ||
      item.issuer !== 'nines-financial' || item.audience !== 'nines-api' ||
      !['development', 'test', 'production'].includes(String(item.environment)) ||
      !UUID.test(String(item.authorizationId)) || !HASH.test(String(item.authorizationPayloadHash)) ||
      !UUID.test(String(item.financialConsumptionId)) || typeof item.ledgerTransactionId !== 'string' ||
      item.ledgerTransactionId.trim() === '' || !UUID.test(String(item.playerId)) ||
      !issuance || typeof issuance !== 'object' || Array.isArray(issuance) ||
      (issuance as Record<string, unknown>).currency !== 'NINES' ||
      (issuance as Record<string, unknown>).scale !== 6 ||
      !POSITIVE_INTEGER.test(String((issuance as Record<string, unknown>).minorUnits)) ||
      !Number.isFinite(Date.parse(String(item.processedAt))) ||
      !['accepted', 'already_consumed'].includes(String(item.result)) ||
      typeof item.correlationId !== 'string' || item.correlationId.trim() === '' ||
      typeof item.causationId !== 'string' || item.causationId.trim() === '') {
    throw new Error('Financial acknowledgement failed contract validation')
  }
  const topKeys = ['schemaVersion','eventType','issuer','audience','environment','authorizationId',
    'authorizationPayloadHash','financialConsumptionId','ledgerTransactionId','playerId','issuance',
    'processedAt','result','correlationId','causationId']
  if (Object.keys(item).some((key) => !topKeys.includes(key)) ||
      Object.keys(issuance as object).some((key) => !['currency','scale','minorUnits'].includes(key))) {
    throw new Error('Financial acknowledgement contains unsupported fields')
  }
  return Object.freeze(value as NinesIssuanceAcknowledgementV1)
}

export function hashNinesIssuanceAcknowledgement(value: NinesIssuanceAcknowledgementV1): string {
  return hashCanonicalJson(value as unknown as CanonicalJson)
}
