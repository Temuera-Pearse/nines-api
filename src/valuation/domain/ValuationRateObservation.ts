export const VALUATION_RATE_POLICY_VERSION = 'nzd-valuation-rate-validity-v1'

export type ValuationMetadata = Readonly<Record<string, string>>
export type IsoTimestamp = string

export interface ValuationRateSelection {
  readonly provider: string
  readonly policyVersion: string
}

export interface ValuationRateObservation {
  readonly id: string
  readonly provider: string
  readonly baseAsset: string
  readonly quoteCurrency: string
  readonly rateDecimal: string
  readonly observedAt: IsoTimestamp
  readonly receivedAt: IsoTimestamp
  readonly maximumAgeSeconds: number | null
  readonly providerValidUntil: IsoTimestamp | null
  readonly internalValidUntil: IsoTimestamp | null
  /** Effective boundary: min(providerValidUntil, internalValidUntil). */
  readonly validUntil: IsoTimestamp
  readonly providerReference: string | null
  readonly policyVersion: string
  readonly metadata: ValuationMetadata
  readonly fingerprint: string
  readonly createdAt: IsoTimestamp
}

export function normalizeProviderName(value: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 64) throw new Error('Valuation provider is invalid')
  return normalized
}

export function normalizePolicyVersion(value: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 128) throw new Error('Valuation policy version is invalid')
  return normalized
}

export function normalizeIsoTimestamp(value: Date | string, label: string): IsoTimestamp {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new Error(`${label} is invalid`)
  return date.toISOString()
}

export function normalizeValuationUnit(value: string, label: string): string {
  const normalized = value.trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]{1,11}$/.test(normalized)) {
    throw new Error(`${label} is invalid`)
  }
  return normalized
}
