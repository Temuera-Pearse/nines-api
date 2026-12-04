import { z } from 'zod'
import { compareCryptoAmounts, normalizeCryptoAsset, parseCryptoAmount } from '../crypto/domain/CryptoAmount.js'
import { formatExactDecimal, parseValuationRate } from '../valuation/domain/ExactDecimal.js'
import { normalizeValuationUnit } from '../valuation/domain/ValuationRateObservation.js'
import {
  LEGACY_FUNDING_PROCESSING_MODE,
  NZD_VALUATION_FUNDING_PROCESSING_MODE,
  type CryptoFundingEconomicProcessingMode,
} from '../crypto/domain/FundingValuationWorkflow.js'

const nodeEnvironmentSchema = z.enum(['development', 'test', 'production'])

export interface ParsedEnvironment {
  nodeEnvironment: z.infer<typeof nodeEnvironmentSchema>
  port: number
  auth0Issuer: string
  auth0Audience: string
  databaseUrl: string | null
  corsOrigins: string[]
  kycProvider: 'fake'
  kycSessionTtlMinutes: number
  kycVerificationTtlDays: number
  kycProviderMaxFutureSkewSeconds: number
  enableFakeKycTestRoutes: boolean
  enableLocalPlayerFixtureRoutes: boolean
  localPlayerFixtureSecret: string | null
  publicApiBaseUrl: string | null
  cryptoFundingEnabled: boolean
  cryptoProvider: 'fake' | null
  cryptoSupportedAssets: Array<{ asset: string; decimals: number }>
  cryptoFundingMinimumAmount: string
  cryptoFundingMaximumAmount: string
  cryptoFundingIntentTtlMinutes: number
  cryptoProviderMaxFutureSkewSeconds: number
  cryptoFakeWebhookSecret: string | null
  cryptoFundingEconomicProcessingMode: CryptoFundingEconomicProcessingMode
  valuationProvider: 'fake' | null
  valuationMaxRateAgeSeconds: number
  fundingValuationRoute: Array<{ baseAsset: string; quoteCurrency: string }>
  valuationFakeRates: Array<{ baseAsset: string; quoteCurrency: string; rateDecimal: string }>
  fundingAttestationDeliveryEnabled: boolean
  financialServiceBaseUrl: string | null
  securityEvidenceDeliveryEnabled: boolean
  securityOperationalControlsEnabled: boolean
  securityServiceBaseUrl: string | null
  financialAuthHmacSecret: string | null
  financialAuthKeyId: string | null
  securityAuthHmacSecret: string | null
  securityAuthKeyId: string | null
  serviceDeliveryPollIntervalMs: number
  playerGameplayEnabled: boolean
  playerWithdrawalsEnabled: boolean
  backendServiceBaseUrl: string | null
  backendAuthHmacSecret: string | null
  backendAuthKeyId: string | null
  adminBffEnabled: boolean
  adminPrincipals: Record<string, { role: AdminRole; displayName: string | null }>
}

export const adminRoles = [
  'viewer', 'support', 'treasury_operator', 'treasury_admin', 'risk_admin',
  'operations_admin',
] as const
export type AdminRole = typeof adminRoles[number]

export interface ParseEnvironmentOptions {
  requireDatabase?: boolean
}

const LOCAL_DEVELOPMENT_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]

function parsePort(value: string | undefined): number {
  const parsed = z.coerce.number().int().min(1).max(65_535).safeParse(value ?? 3002)
  if (!parsed.success) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }
  return parsed.data
}

function parseIssuer(value: string | undefined, nodeEnvironment: ParsedEnvironment['nodeEnvironment']): string {
  const parsed = z.string().trim().min(1).url().safeParse(value)
  if (!parsed.success) {
    throw new Error('AUTH0_ISSUER must be a valid URL')
  }

  const url = new URL(parsed.data)
  if (nodeEnvironment === 'production' && url.protocol !== 'https:') {
    throw new Error('AUTH0_ISSUER must use HTTPS in production')
  }
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw new Error('AUTH0_ISSUER must use HTTP or HTTPS')
  }

  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

function parseDatabaseUrl(value: string | undefined, required: boolean): string | null {
  const normalized = value?.trim() ?? ''
  if (!normalized) {
    if (required) throw new Error('DATABASE_URL is required')
    return null
  }

  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('DATABASE_URL must use the postgres or postgresql protocol')
  }
  return normalized
}

function parseCorsOrigins(value: string | undefined, nodeEnvironment: ParsedEnvironment['nodeEnvironment']): string[] {
  const origins = (value ?? (nodeEnvironment === 'production' ? '' : LOCAL_DEVELOPMENT_ORIGINS.join(',')))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

  if (nodeEnvironment === 'production' && origins.includes('*')) {
    throw new Error('CORS_ORIGIN must not contain a wildcard in production')
  }

  for (const origin of origins) {
    if (origin === '*' && nodeEnvironment !== 'production') continue
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new Error(`CORS_ORIGIN contains an invalid origin: ${origin}`)
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(`CORS_ORIGIN must contain HTTP origins without paths: ${origin}`)
    }
  }

  return [...new Set(origins)]
}

function parsePositiveInteger(
  value: string | undefined,
  defaultValue: number,
  name: string,
): number {
  const parsed = z.coerce.number().int().positive().safeParse(value ?? defaultValue)
  if (!parsed.success) throw new Error(`${name} must be a positive integer`)
  return parsed.data
}

function parseBoolean(value: string | undefined, name: string): boolean {
  if (value === undefined) return false
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`${name} must be true or false`)
}

function parseAdminPrincipals(value: string | undefined): ParsedEnvironment['adminPrincipals'] {
  if (!value?.trim()) return {}
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new Error('NINES_ADMIN_PRINCIPALS must be a JSON object') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('NINES_ADMIN_PRINCIPALS must be a JSON object')
  }
  const roles = new Set<string>(adminRoles)
  const result: ParsedEnvironment['adminPrincipals'] = {}
  for (const [subject, entry] of Object.entries(parsed)) {
    if (!subject.trim() || subject !== subject.trim() || subject.length > 255 ||
        !entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('NINES_ADMIN_PRINCIPALS contains an invalid principal')
    }
    const role = (entry as Record<string, unknown>).role
    const displayName = (entry as Record<string, unknown>).displayName
    if (typeof role !== 'string' || !roles.has(role) ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim()))) {
      throw new Error('NINES_ADMIN_PRINCIPALS contains an invalid role or displayName')
    }
    result[subject] = { role: role as AdminRole,
      displayName: typeof displayName === 'string' ? displayName.trim() : null }
  }
  return result
}

function parseCryptoAssets(value: string | undefined): Array<{ asset: string; decimals: number }> {
  const entries = (value ?? 'USDC:6').split(',').map((item) => item.trim()).filter(Boolean)
  const parsed = entries.map((entry) => {
    const [rawAsset, rawDecimals, extra] = entry.split(':')
    if (!rawAsset || !rawDecimals || extra !== undefined) throw new Error('CRYPTO_SUPPORTED_ASSETS must use ASSET:DECIMALS entries')
    const asset = normalizeCryptoAsset(rawAsset)
    const decimals = Number(rawDecimals)
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) throw new Error('CRYPTO_SUPPORTED_ASSETS decimals must be between 0 and 30')
    return { asset, decimals }
  })
  if (!parsed.length || new Set(parsed.map((entry) => entry.asset)).size !== parsed.length) throw new Error('CRYPTO_SUPPORTED_ASSETS must contain unique assets')
  return parsed
}

function parseCryptoAmountRange(value: string | undefined, fallback: string, name: string): string {
  try { return parseCryptoAmount(value ?? fallback, 30).canonical }
  catch { throw new Error(`${name} must be a positive decimal string`) }
}

function parseFakeValuationRates(value: string | undefined): Array<{
  baseAsset: string
  quoteCurrency: string
  rateDecimal: string
}> {
  if (!value?.trim()) return []
  const pairs = new Set<string>()
  return value.split(',').map((entry) => {
    const [rawPair, rawRate, extra] = entry.trim().split('=')
    const [rawBase, rawQuote, pairExtra] = (rawPair ?? '').split('/')
    if (!rawBase || !rawQuote || !rawRate || extra !== undefined || pairExtra !== undefined) {
      throw new Error('VALUATION_FAKE_RATES must use BASE/QUOTE=RATE entries')
    }
    const baseAsset = normalizeValuationUnit(rawBase, 'Valuation base asset')
    const quoteCurrency = normalizeValuationUnit(rawQuote, 'Valuation quote currency')
    const key = `${baseAsset}/${quoteCurrency}`
    if (pairs.has(key)) throw new Error('VALUATION_FAKE_RATES must contain unique pairs')
    pairs.add(key)
    let rateDecimal: string
    try { rateDecimal = formatExactDecimal(parseValuationRate(rawRate)) }
    catch { throw new Error('VALUATION_FAKE_RATES rates must be positive bounded decimal strings') }
    return { baseAsset, quoteCurrency, rateDecimal }
  })
}

function parseFundingValuationRoute(value: string | undefined): Array<{
  baseAsset: string
  quoteCurrency: string
}> {
  const entries = (value ?? 'USDC/NZD').split(',').map((item) => item.trim()).filter(Boolean)
  if (entries.length < 1 || entries.length > 8) {
    throw new Error('FUNDING_VALUATION_ROUTE must contain between one and eight pairs')
  }
  const route = entries.map((entry) => {
    const [rawBase, rawQuote, extra] = entry.split('/')
    if (!rawBase || !rawQuote || extra !== undefined) {
      throw new Error('FUNDING_VALUATION_ROUTE must use BASE/QUOTE entries')
    }
    const baseAsset = normalizeValuationUnit(rawBase, 'Funding valuation route base asset')
    const quoteCurrency = normalizeValuationUnit(rawQuote, 'Funding valuation route quote currency')
    if (baseAsset === quoteCurrency) throw new Error('FUNDING_VALUATION_ROUTE pairs must change currency')
    return { baseAsset, quoteCurrency }
  })
  for (let position = 1; position < route.length; position += 1) {
    if (route[position - 1]!.quoteCurrency !== route[position]!.baseAsset) {
      throw new Error('FUNDING_VALUATION_ROUTE must be contiguous')
    }
  }
  if (route.at(-1)?.quoteCurrency !== 'NZD') {
    throw new Error('FUNDING_VALUATION_ROUTE must terminate in NZD')
  }
  return route
}

function parsePublicApiBaseUrl(
  value: string | undefined,
  nodeEnvironment: ParsedEnvironment['nodeEnvironment'],
  port: number,
): string | null {
  const normalized =
    value?.trim() ||
    (nodeEnvironment === 'production' ? '' : `http://localhost:${port}`)
  if (!normalized) return null

  let url: URL
  try {
    url = new URL(normalized)
  } catch {
    throw new Error('PUBLIC_API_BASE_URL must be a valid HTTP URL')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('PUBLIC_API_BASE_URL must be an HTTP origin without a path')
  }
  if (nodeEnvironment === 'production' && url.protocol !== 'https:') {
    throw new Error('PUBLIC_API_BASE_URL must use HTTPS in production')
  }
  return url.origin
}

function parseServiceBaseUrl(value: string | undefined, name: string,
  nodeEnvironment: ParsedEnvironment['nodeEnvironment']): string | null {
  const normalized = value?.trim() ?? ''
  if (!normalized) return null
  let url: URL
  try { url = new URL(normalized) } catch { throw new Error(`${name} must be a valid HTTP URL`) }
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP origin without a path`)
  }
  if (nodeEnvironment === 'production' && url.protocol !== 'https:') {
    throw new Error(`${name} must use HTTPS in production`)
  }
  return url.origin
}

interface OutboundServiceCredential {
  secret: string | null
  keyId: string | null
}

function parseOutboundServiceCredential(source: NodeJS.ProcessEnv,
  nodeEnvironment: ParsedEnvironment['nodeEnvironment'], enabled: boolean,
  secretName: 'FINANCIAL_AUTH_HMAC_SECRET' | 'SECURITY_AUTH_HMAC_SECRET' | 'NINES_BACKEND_AUTH_HMAC_SECRET',
  keyIdName: 'FINANCIAL_AUTH_KEY_ID' | 'SECURITY_AUTH_KEY_ID' | 'NINES_BACKEND_AUTH_KEY_ID'): OutboundServiceCredential {
  const explicitSecret = source[secretName]?.trim() || null
  const explicitKeyId = source[keyIdName]?.trim() || null
  const legacySecret = source.SERVICE_AUTH_HMAC_SECRET?.trim() || null
  const legacyKeyId = source.SERVICE_AUTH_KEY_ID?.trim() || 'development-hmac-v1'
  if (explicitSecret !== null && explicitSecret.length < 32) {
    throw new Error(`${secretName} must contain at least 32 characters`)
  }
  if (nodeEnvironment !== 'production' && legacySecret !== null && legacySecret.length < 32) {
    throw new Error('SERVICE_AUTH_HMAC_SECRET must contain at least 32 characters')
  }
  if ((explicitSecret === null) !== (explicitKeyId === null)) {
    throw new Error(`${secretName} and ${keyIdName} must be configured together`)
  }
  const secret = explicitSecret ?? (nodeEnvironment === 'production' ? null : legacySecret)
  const keyId = explicitKeyId ?? (nodeEnvironment === 'production' || !legacySecret ? null : legacyKeyId)
  if (enabled && (!secret || !keyId)) {
    throw new Error(`${secretName} and ${keyIdName} are required when the integration is enabled`)
  }
  return { secret, keyId }
}

export function parseEnvironment(
  source: NodeJS.ProcessEnv,
  options: ParseEnvironmentOptions = {},
): ParsedEnvironment {
  const nodeEnvironmentResult = nodeEnvironmentSchema.safeParse(source.NODE_ENV ?? 'development')
  if (!nodeEnvironmentResult.success) {
    throw new Error('NODE_ENV must be development, test, or production')
  }
  const nodeEnvironment = nodeEnvironmentResult.data
  const port = parsePort(source.PORT)
  const audience = source.AUTH0_AUDIENCE?.trim() ?? ''
  if (!audience) throw new Error('AUTH0_AUDIENCE is required')
  const kycProvider = source.KYC_PROVIDER?.trim() || 'fake'
  if (kycProvider !== 'fake') throw new Error('KYC_PROVIDER must be fake')
  const enableFakeKycTestRoutes = parseBoolean(
    source.ENABLE_FAKE_KYC_TEST_ROUTES,
    'ENABLE_FAKE_KYC_TEST_ROUTES',
  )
  if (nodeEnvironment === 'production' && enableFakeKycTestRoutes) {
    throw new Error('ENABLE_FAKE_KYC_TEST_ROUTES cannot be enabled in production')
  }
  const enableLocalPlayerFixtureRoutes = parseBoolean(
    source.ENABLE_LOCAL_PLAYER_FIXTURE_ROUTES,
    'ENABLE_LOCAL_PLAYER_FIXTURE_ROUTES',
  )
  const localPlayerFixtureSecret = source.LOCAL_PLAYER_FIXTURE_SECRET?.trim() || null
  if (nodeEnvironment === 'production' && enableLocalPlayerFixtureRoutes) {
    throw new Error('ENABLE_LOCAL_PLAYER_FIXTURE_ROUTES cannot be enabled in production')
  }
  if (enableLocalPlayerFixtureRoutes &&
      (!localPlayerFixtureSecret || localPlayerFixtureSecret.length < 32)) {
    throw new Error(
      'LOCAL_PLAYER_FIXTURE_SECRET must contain at least 32 characters when local player fixtures are enabled',
    )
  }
  if (!enableLocalPlayerFixtureRoutes && localPlayerFixtureSecret) {
    throw new Error(
      'LOCAL_PLAYER_FIXTURE_SECRET requires ENABLE_LOCAL_PLAYER_FIXTURE_ROUTES=true',
    )
  }
  const cryptoFundingEnabled = parseBoolean(source.CRYPTO_FUNDING_ENABLED, 'CRYPTO_FUNDING_ENABLED')
  const cryptoProviderValue = source.CRYPTO_PROVIDER?.trim() || null
  if (cryptoProviderValue !== null && cryptoProviderValue !== 'fake') throw new Error('CRYPTO_PROVIDER must be fake when configured')
  if (cryptoFundingEnabled && cryptoProviderValue !== 'fake') throw new Error('CRYPTO_PROVIDER=fake is required when crypto funding is enabled')
  if (nodeEnvironment === 'production' && cryptoFundingEnabled) throw new Error('The fake crypto provider cannot be enabled in production')
  const cryptoFakeWebhookSecret = source.CRYPTO_FAKE_WEBHOOK_SECRET?.trim() || null
  if (cryptoFundingEnabled && (!cryptoFakeWebhookSecret || cryptoFakeWebhookSecret.length < 16)) throw new Error('CRYPTO_FAKE_WEBHOOK_SECRET must contain at least 16 characters when crypto funding is enabled')
  const cryptoSupportedAssets = parseCryptoAssets(source.CRYPTO_SUPPORTED_ASSETS)
  const economicProcessingModeValue = source.CRYPTO_FUNDING_ECONOMIC_PROCESSING_MODE?.trim() ||
    LEGACY_FUNDING_PROCESSING_MODE
  if (economicProcessingModeValue !== LEGACY_FUNDING_PROCESSING_MODE &&
      economicProcessingModeValue !== NZD_VALUATION_FUNDING_PROCESSING_MODE) {
    throw new Error('CRYPTO_FUNDING_ECONOMIC_PROCESSING_MODE must select a supported mode')
  }
  const cryptoFundingEconomicProcessingMode: CryptoFundingEconomicProcessingMode =
    economicProcessingModeValue
  const cryptoFundingMinimumAmount = parseCryptoAmountRange(source.CRYPTO_FUNDING_MIN_AMOUNT, '1', 'CRYPTO_FUNDING_MIN_AMOUNT')
  const cryptoFundingMaximumAmount = parseCryptoAmountRange(source.CRYPTO_FUNDING_MAX_AMOUNT, '100000', 'CRYPTO_FUNDING_MAX_AMOUNT')
  if (compareCryptoAmounts(parseCryptoAmount(cryptoFundingMinimumAmount, 30), parseCryptoAmount(cryptoFundingMaximumAmount, 30)) > 0) throw new Error('CRYPTO_FUNDING_MIN_AMOUNT must not exceed CRYPTO_FUNDING_MAX_AMOUNT')
  for (const { asset, decimals } of cryptoSupportedAssets) {
    try {
      parseCryptoAmount(cryptoFundingMinimumAmount, decimals)
      parseCryptoAmount(cryptoFundingMaximumAmount, decimals)
    } catch {
      throw new Error(`Crypto funding amount range exceeds configured precision for ${asset}`)
    }
  }
  const valuationProviderValue = source.VALUATION_PROVIDER?.trim() ||
    (nodeEnvironment === 'production' ? null : 'fake')
  if (valuationProviderValue !== null && valuationProviderValue !== 'fake') {
    throw new Error('VALUATION_PROVIDER must be fake when configured')
  }
  if (nodeEnvironment === 'production' && valuationProviderValue === 'fake') {
    throw new Error('The fake valuation provider cannot be configured in production')
  }
  if (nodeEnvironment === 'production' && source.VALUATION_FAKE_RATES?.trim()) {
    throw new Error('VALUATION_FAKE_RATES is development/test only')
  }
  const valuationFakeRates = parseFakeValuationRates(source.VALUATION_FAKE_RATES)
  const fundingValuationRoute = parseFundingValuationRoute(source.FUNDING_VALUATION_ROUTE)
  if (cryptoFundingEconomicProcessingMode === NZD_VALUATION_FUNDING_PROCESSING_MODE) {
    if (!cryptoFundingEnabled) {
      throw new Error('Valuation-governed funding requires CRYPTO_FUNDING_ENABLED=true')
    }
    if (!valuationProviderValue) {
      throw new Error('Valuation-governed funding requires VALUATION_PROVIDER')
    }
    if (cryptoSupportedAssets.length !== 1 ||
        cryptoSupportedAssets[0]!.asset !== fundingValuationRoute[0]!.baseAsset) {
      throw new Error('Valuation-governed funding requires one supported asset matching FUNDING_VALUATION_ROUTE')
    }
  }
  const fundingAttestationDeliveryEnabled = parseBoolean(
    source.FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED,
    'FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED')
  const playerGameplayEnabled = parseBoolean(
    source.PLAYER_GAMEPLAY_ENABLED, 'PLAYER_GAMEPLAY_ENABLED')
  const playerWithdrawalsEnabled = parseBoolean(
    source.PLAYER_WITHDRAWALS_ENABLED, 'PLAYER_WITHDRAWALS_ENABLED')
  const adminBffEnabled = parseBoolean(source.NINES_ADMIN_BFF_ENABLED, 'NINES_ADMIN_BFF_ENABLED')
  const adminPrincipals = parseAdminPrincipals(source.NINES_ADMIN_PRINCIPALS)
  if (adminBffEnabled && Object.keys(adminPrincipals).length === 0) {
    throw new Error('NINES_ADMIN_PRINCIPALS must contain at least one principal when the Admin BFF is enabled')
  }
  if (nodeEnvironment === 'production' &&
      (source.NINES_ADMIN_DEV_AUTH_BYPASS === 'true' || source.NINES_ADMIN_FIXTURE_TOKEN?.trim())) {
    throw new Error('Development Admin authentication bypasses and fixture credentials are forbidden in production')
  }
  if (nodeEnvironment === 'production' && Object.keys(adminPrincipals)
    .some((subject) => /^(local|fixture|dev)\|/i.test(subject))) {
    throw new Error('Local or fixture administrator subjects are forbidden in production')
  }
  if (nodeEnvironment === 'production' && playerWithdrawalsEnabled) {
    throw new Error('Local simulated player withdrawals cannot be enabled in production')
  }
  const securityEvidenceDeliveryEnabled = parseBoolean(
    source.SECURITY_EVIDENCE_DELIVERY_ENABLED, 'SECURITY_EVIDENCE_DELIVERY_ENABLED')
  const securityOperationalControlsEnabled = parseBoolean(
    source.SECURITY_OPERATIONAL_CONTROLS_ENABLED, 'SECURITY_OPERATIONAL_CONTROLS_ENABLED')
  if (nodeEnvironment === 'production' &&
      (cryptoFundingEnabled || playerGameplayEnabled || playerWithdrawalsEnabled || adminBffEnabled) &&
      !securityOperationalControlsEnabled) {
    throw new Error('SECURITY_OPERATIONAL_CONTROLS_ENABLED is required for production sensitive operations')
  }
  const financialServiceBaseUrl = parseServiceBaseUrl(source.FINANCIAL_SERVICE_BASE_URL,
    'FINANCIAL_SERVICE_BASE_URL', nodeEnvironment)
  const backendServiceBaseUrl = parseServiceBaseUrl(source.NINES_BACKEND_SERVICE_BASE_URL,
    'NINES_BACKEND_SERVICE_BASE_URL', nodeEnvironment)
  const securityServiceBaseUrl = parseServiceBaseUrl(source.SECURITY_SERVICE_BASE_URL,
    'SECURITY_SERVICE_BASE_URL', nodeEnvironment)
  if ((fundingAttestationDeliveryEnabled || playerGameplayEnabled || playerWithdrawalsEnabled || adminBffEnabled) &&
      !financialServiceBaseUrl) {
    throw new Error('FINANCIAL_SERVICE_BASE_URL is required when Financial integration is enabled')
  }
  if ((playerGameplayEnabled || adminBffEnabled) && !backendServiceBaseUrl) {
    throw new Error('NINES_BACKEND_SERVICE_BASE_URL is required when player gameplay or the Admin BFF is enabled')
  }
  if ((securityEvidenceDeliveryEnabled || securityOperationalControlsEnabled) && !securityServiceBaseUrl) {
    throw new Error('SECURITY_SERVICE_BASE_URL is required when Security integration is enabled')
  }
  const financialCredential = parseOutboundServiceCredential(source, nodeEnvironment,
    fundingAttestationDeliveryEnabled || playerGameplayEnabled || playerWithdrawalsEnabled || adminBffEnabled,
    'FINANCIAL_AUTH_HMAC_SECRET', 'FINANCIAL_AUTH_KEY_ID')
  const backendCredential = parseOutboundServiceCredential(source, nodeEnvironment,
    playerGameplayEnabled || adminBffEnabled, 'NINES_BACKEND_AUTH_HMAC_SECRET', 'NINES_BACKEND_AUTH_KEY_ID')
  const securityCredential = parseOutboundServiceCredential(source, nodeEnvironment,
    securityEvidenceDeliveryEnabled || securityOperationalControlsEnabled,
    'SECURITY_AUTH_HMAC_SECRET', 'SECURITY_AUTH_KEY_ID')
  if (nodeEnvironment === 'production' && fundingAttestationDeliveryEnabled &&
      securityEvidenceDeliveryEnabled &&
      financialCredential.secret === securityCredential.secret) {
    throw new Error('Financial and Security integrations must use different HMAC secrets')
  }

  return {
    nodeEnvironment,
    port,
    auth0Issuer: parseIssuer(source.AUTH0_ISSUER, nodeEnvironment),
    auth0Audience: audience,
    databaseUrl: parseDatabaseUrl(
      source.DATABASE_URL,
      options.requireDatabase ?? nodeEnvironment !== 'test',
    ),
    corsOrigins: parseCorsOrigins(source.CORS_ORIGIN, nodeEnvironment),
    kycProvider,
    kycSessionTtlMinutes: parsePositiveInteger(
      source.KYC_SESSION_TTL_MINUTES,
      60,
      'KYC_SESSION_TTL_MINUTES',
    ),
    kycVerificationTtlDays: parsePositiveInteger(
      source.KYC_VERIFICATION_TTL_DAYS,
      365,
      'KYC_VERIFICATION_TTL_DAYS',
    ),
    kycProviderMaxFutureSkewSeconds: parsePositiveInteger(
      source.KYC_PROVIDER_MAX_FUTURE_SKEW_SECONDS,
      300,
      'KYC_PROVIDER_MAX_FUTURE_SKEW_SECONDS',
    ),
    enableFakeKycTestRoutes,
    enableLocalPlayerFixtureRoutes,
    localPlayerFixtureSecret,
    publicApiBaseUrl: parsePublicApiBaseUrl(
      source.PUBLIC_API_BASE_URL,
      nodeEnvironment,
      port,
    ),
    cryptoFundingEnabled,
    cryptoProvider: cryptoProviderValue,
    cryptoSupportedAssets,
    cryptoFundingMinimumAmount,
    cryptoFundingMaximumAmount,
    cryptoFundingIntentTtlMinutes: parsePositiveInteger(source.CRYPTO_FUNDING_INTENT_TTL_MINUTES, 60, 'CRYPTO_FUNDING_INTENT_TTL_MINUTES'),
    cryptoProviderMaxFutureSkewSeconds: parsePositiveInteger(source.CRYPTO_PROVIDER_MAX_FUTURE_SKEW_SECONDS, 300, 'CRYPTO_PROVIDER_MAX_FUTURE_SKEW_SECONDS'),
    cryptoFakeWebhookSecret,
    cryptoFundingEconomicProcessingMode,
    valuationProvider: valuationProviderValue,
    valuationMaxRateAgeSeconds: parsePositiveInteger(source.VALUATION_MAX_RATE_AGE_SECONDS,
      3600, 'VALUATION_MAX_RATE_AGE_SECONDS'),
    valuationFakeRates,
    fundingValuationRoute,
    fundingAttestationDeliveryEnabled,
    financialServiceBaseUrl,
    securityEvidenceDeliveryEnabled,
    securityOperationalControlsEnabled,
    securityServiceBaseUrl,
    financialAuthHmacSecret: financialCredential.secret,
    financialAuthKeyId: financialCredential.keyId,
    securityAuthHmacSecret: securityCredential.secret,
    securityAuthKeyId: securityCredential.keyId,
    serviceDeliveryPollIntervalMs: parsePositiveInteger(source.SERVICE_DELIVERY_POLL_INTERVAL_MS,
      1000, 'SERVICE_DELIVERY_POLL_INTERVAL_MS'),
    playerGameplayEnabled,
    playerWithdrawalsEnabled,
    backendServiceBaseUrl,
    backendAuthHmacSecret: backendCredential.secret,
    backendAuthKeyId: backendCredential.keyId,
    adminBffEnabled,
    adminPrincipals,
  }
}
