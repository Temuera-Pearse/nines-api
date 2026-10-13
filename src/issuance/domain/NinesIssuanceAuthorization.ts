import { createHash } from 'node:crypto'
import type { CanonicalJson } from '../../shared/contracts/canonicalJson.js'
import { hashCanonicalJson } from '../../shared/contracts/canonicalJson.js'

export const NINES_ISSUANCE_AUTHORIZATION_SCHEMA_VERSION = 1 as const
export const NINES_ISSUANCE_AUTHORIZATION_EVENT_TYPE = 'nines_issuance_authorized' as const
export const NZD_VALUATION_TO_NINES_PAR_V1 = 'nzd-valuation-to-nines-par-v1' as const
export const NINES_ISSUED_CURRENCY = 'NINES' as const
export const NINES_ISSUED_SCALE = 6 as const
export const NINES_MINOR_UNITS_PER_NZD_CENT = 10_000n
export const MAX_NINES_ISSUANCE_MINOR_UNITS = 99_999_999_999_999_999_999n
export const NINES_ISSUANCE_AUTHORIZATION_NAMESPACE =
  '5f4b5a78-0dc2-5f88-9b95-43ea41b42b1d' as const

export type NinesEnvironment = 'development' | 'test' | 'production'

export interface NinesIssuanceDecision {
  readonly policyVersion: typeof NZD_VALUATION_TO_NINES_PAR_V1
  readonly currency: typeof NINES_ISSUED_CURRENCY
  readonly scale: typeof NINES_ISSUED_SCALE
  readonly minorUnits: string
  readonly displayAmount: string
}

export interface NinesIssuanceAuthorizationV1 {
  readonly schemaVersion: typeof NINES_ISSUANCE_AUTHORIZATION_SCHEMA_VERSION
  readonly eventType: typeof NINES_ISSUANCE_AUTHORIZATION_EVENT_TYPE
  readonly authorizationId: string
  readonly issuer: 'nines-api'
  readonly audience: 'nines-financial'
  readonly environment: NinesEnvironment
  readonly playerId: string
  readonly funding: Readonly<{
    intentId: string
    confirmationEventId: string
    evidenceIdentity: string
    requestHash: string
    confirmationPayloadHash: string
    provider: string
    paymentReference: string
  }>
  readonly valuation: Readonly<{
    workflowId: string
    completedValuationId: string
    completionKey: string
    evidenceFingerprint: string
    valuedAt: string
    profileVersion: string
    finalNzdAmount: string
    finalNzdMinorUnits: string
    calculationPolicyVersion: string
    roundingPolicyVersion: string
  }>
  readonly issuance: Readonly<{
    policyVersion: typeof NZD_VALUATION_TO_NINES_PAR_V1
    currency: typeof NINES_ISSUED_CURRENCY
    scale: typeof NINES_ISSUED_SCALE
    minorUnits: string
  }>
  readonly authorizedAt: string
  readonly correlationId: string
  readonly causationId: string
}

export interface NinesIssuanceAuthorization {
  readonly id: string
  readonly authorizationIdentity: string
  readonly fundingIntentId: string
  readonly workflowId: string
  readonly completedValuationId: string
  readonly evidenceFingerprint: string
  readonly payload: NinesIssuanceAuthorizationV1
  readonly payloadHash: string
  readonly createdAt: string
}

export interface BuildNinesIssuanceAuthorizationInput {
  readonly environment: NinesEnvironment
  readonly workflowId: string
  readonly fundingIntentId: string
  readonly playerId: string
  readonly confirmationEventId: string
  readonly fundingRequestHash: string
  readonly confirmationEventPayloadHash: string
  readonly fundingProvider: string
  readonly fundingProviderReference: string
  readonly completedValuationId: string
  readonly valuationCompletionKey: string
  readonly valuationEvidenceFingerprint: string
  readonly valuedAt: string
  readonly finalNzdAmount: string
  readonly finalNzdMinorUnits: string
  readonly valuationProfileVersion: string
  readonly calculationPolicyVersion: string
  readonly roundingPolicyVersion: string
  readonly issuancePolicyVersion: string
  readonly authorizedAt: Date | string
  readonly correlationId: string
}

export class NinesIssuancePolicyError extends Error {
  constructor(readonly code: 'ISSUANCE_ZERO_VALUE' | 'ISSUANCE_AMOUNT_OUT_OF_RANGE' |
    'ISSUANCE_AMOUNT_INVALID' | 'ISSUANCE_POLICY_UNSUPPORTED', message: string) {
    super(message)
    this.name = 'NinesIssuancePolicyError'
  }
}

function formatFixedMinorUnits(units: bigint, scale: number): string {
  const digits = units.toString().padStart(scale + 1, '0')
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
}

export function applyNzdValuationToNinesParV1(finalNzdMinorUnits: string):
NinesIssuanceDecision {
  if (!/^(0|[1-9][0-9]*)$/.test(finalNzdMinorUnits)) {
    throw new NinesIssuancePolicyError('ISSUANCE_AMOUNT_INVALID',
      'Final NZD minor units must be an unsigned canonical integer')
  }
  const nzdMinorUnits = BigInt(finalNzdMinorUnits)
  if (nzdMinorUnits === 0n) {
    throw new NinesIssuancePolicyError('ISSUANCE_ZERO_VALUE',
      'A zero NZD valuation cannot authorize NINES issuance')
  }
  const issuedMinorUnits = nzdMinorUnits * NINES_MINOR_UNITS_PER_NZD_CENT
  if (issuedMinorUnits > MAX_NINES_ISSUANCE_MINOR_UNITS) {
    throw new NinesIssuancePolicyError('ISSUANCE_AMOUNT_OUT_OF_RANGE',
      'NINES issuance exceeds the Financial ledger range')
  }
  return Object.freeze({
    policyVersion: NZD_VALUATION_TO_NINES_PAR_V1,
    currency: NINES_ISSUED_CURRENCY,
    scale: NINES_ISSUED_SCALE,
    minorUnits: issuedMinorUnits.toString(),
    displayAmount: formatFixedMinorUnits(issuedMinorUnits, NINES_ISSUED_SCALE),
  })
}

function uuidBytes(value: string): Buffer {
  const hex = value.replaceAll('-', '')
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('UUID namespace is invalid')
  return Buffer.from(hex, 'hex')
}

function uuidV5(namespace: string, name: string): string {
  const digest = createHash('sha1').update(Buffer.concat([
    uuidBytes(namespace), Buffer.from(name, 'utf8'),
  ])).digest().subarray(0, 16)
  digest[6] = (digest[6]! & 0x0f) | 0x50
  digest[8] = (digest[8]! & 0x3f) | 0x80
  const hex = digest.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function ninesIssuanceAuthorizationIdentity(environment: NinesEnvironment,
  fundingIntentId: string): { readonly id: string; readonly identity: string } {
  const identity = `nines-issuance-authorization:v1:${environment}:${fundingIntentId}`
  return Object.freeze({ id: uuidV5(NINES_ISSUANCE_AUTHORIZATION_NAMESPACE, identity), identity })
}

export function buildNinesIssuanceAuthorization(input: BuildNinesIssuanceAuthorizationInput):
NinesIssuanceAuthorization {
  if (input.issuancePolicyVersion !== NZD_VALUATION_TO_NINES_PAR_V1) {
    throw new NinesIssuancePolicyError('ISSUANCE_POLICY_UNSUPPORTED',
      'Completed workflow selected an unsupported NINES issuance policy')
  }
  const decision = applyNzdValuationToNinesParV1(input.finalNzdMinorUnits)
  const { id, identity } = ninesIssuanceAuthorizationIdentity(
    input.environment, input.fundingIntentId)
  const authorizedAt = new Date(input.authorizedAt)
  if (!Number.isFinite(authorizedAt.getTime())) throw new Error('Authorization timestamp is invalid')
  const timestamp = authorizedAt.toISOString()
  const fundingEvidenceIdentity =
    `crypto-funding-confirmation:v1:${input.fundingIntentId}:${input.confirmationEventId}`
  const causationId = input.completedValuationId
  const payload: NinesIssuanceAuthorizationV1 = Object.freeze({
    schemaVersion: NINES_ISSUANCE_AUTHORIZATION_SCHEMA_VERSION,
    eventType: NINES_ISSUANCE_AUTHORIZATION_EVENT_TYPE,
    authorizationId: id,
    issuer: 'nines-api',
    audience: 'nines-financial',
    environment: input.environment,
    playerId: input.playerId,
    funding: Object.freeze({
      intentId: input.fundingIntentId,
      confirmationEventId: input.confirmationEventId,
      evidenceIdentity: fundingEvidenceIdentity,
      requestHash: input.fundingRequestHash,
      confirmationPayloadHash: input.confirmationEventPayloadHash,
      provider: input.fundingProvider,
      paymentReference: input.fundingProviderReference,
    }),
    valuation: Object.freeze({
      workflowId: input.workflowId,
      completedValuationId: input.completedValuationId,
      completionKey: input.valuationCompletionKey,
      evidenceFingerprint: input.valuationEvidenceFingerprint,
      valuedAt: input.valuedAt,
      profileVersion: input.valuationProfileVersion,
      finalNzdAmount: input.finalNzdAmount,
      finalNzdMinorUnits: input.finalNzdMinorUnits,
      calculationPolicyVersion: input.calculationPolicyVersion,
      roundingPolicyVersion: input.roundingPolicyVersion,
    }),
    issuance: Object.freeze({
      policyVersion: decision.policyVersion,
      currency: decision.currency,
      scale: decision.scale,
      minorUnits: decision.minorUnits,
    }),
    authorizedAt: timestamp,
    correlationId: input.correlationId,
    causationId,
  })
  const economicEvidence = {
    authorizationId: id,
    authorizationIdentity: identity,
    environment: input.environment,
    playerId: input.playerId,
    funding: payload.funding,
    valuation: payload.valuation,
    issuance: payload.issuance,
  }
  return Object.freeze({
    id,
    authorizationIdentity: identity,
    fundingIntentId: input.fundingIntentId,
    workflowId: input.workflowId,
    completedValuationId: input.completedValuationId,
    evidenceFingerprint: hashCanonicalJson(economicEvidence as unknown as CanonicalJson),
    payload,
    payloadHash: hashCanonicalJson(payload as unknown as CanonicalJson),
    createdAt: timestamp,
  })
}
