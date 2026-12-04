import { parseEnvironment, type AdminRole, type ParseEnvironmentOptions } from './env.js'
import type { CryptoFundingEconomicProcessingMode } from '../crypto/domain/FundingValuationWorkflow.js'

export interface AppConfig {
  readonly environment: 'development' | 'test' | 'production'
  readonly port: number
  readonly auth0: Readonly<{
    issuer: string
    audience: string
  }>
  readonly database: Readonly<{
    url: string | null
  }>
  readonly cors: Readonly<{
    allowedOrigins: readonly string[]
  }>
  readonly kyc: Readonly<{
    provider: 'fake'
    sessionTtlMinutes: number
    verificationTtlDays: number
    providerMaxFutureSkewSeconds: number
    enableFakeTestRoutes: boolean
    publicApiBaseUrl: string | null
  }>
  readonly localPlayerFixtures: Readonly<{
    enabled: boolean
    secret: string | null
  }>
  readonly crypto: Readonly<{
    fundingEnabled: boolean
    provider: 'fake' | null
    supportedAssets: readonly Readonly<{ asset: string; decimals: number }>[]
    minimumAmount: string
    maximumAmount: string
    intentTtlMinutes: number
    providerMaxFutureSkewSeconds: number
    fakeWebhookSecret: string | null
    economicProcessingMode: CryptoFundingEconomicProcessingMode
  }>
  readonly valuation: Readonly<{
    provider: 'fake' | null
    maximumRateAgeSeconds: number
    fundingRoute: readonly Readonly<{ baseAsset: string; quoteCurrency: string }>[]
    fakeRates: readonly Readonly<{
      baseAsset: string
      quoteCurrency: string
      rateDecimal: string
    }>[]
  }>
  readonly serviceDelivery: Readonly<{
    fundingAttestationsEnabled: boolean
    financialBaseUrl: string | null
    securityEvidenceEnabled: boolean
    operationalSecurityEnabled: boolean
    securityBaseUrl: string | null
    financialHmacSecret: string | null
    financialKeyId: string | null
    securityHmacSecret: string | null
    securityKeyId: string | null
    pollIntervalMs: number
  }>
  readonly gameplay: Readonly<{
    enabled: boolean
    backendBaseUrl: string | null
    backendHmacSecret: string | null
    backendKeyId: string | null
  }>
  readonly withdrawals: Readonly<{
    enabled: boolean
  }>
  readonly adminBff: Readonly<{
    enabled: boolean
    principals: Readonly<Record<string, Readonly<{ role: AdminRole; displayName: string | null }>>>
  }>
}

export function loadConfig(
  source: NodeJS.ProcessEnv = process.env,
  options: ParseEnvironmentOptions = {},
): AppConfig {
  const env = parseEnvironment(source, options)
  return Object.freeze({
    environment: env.nodeEnvironment,
    port: env.port,
    auth0: Object.freeze({ issuer: env.auth0Issuer, audience: env.auth0Audience }),
    database: Object.freeze({ url: env.databaseUrl }),
    cors: Object.freeze({ allowedOrigins: Object.freeze([...env.corsOrigins]) }),
    kyc: Object.freeze({
      provider: env.kycProvider,
      sessionTtlMinutes: env.kycSessionTtlMinutes,
      verificationTtlDays: env.kycVerificationTtlDays,
      providerMaxFutureSkewSeconds: env.kycProviderMaxFutureSkewSeconds,
      enableFakeTestRoutes: env.enableFakeKycTestRoutes,
      publicApiBaseUrl: env.publicApiBaseUrl,
    }),
    localPlayerFixtures: Object.freeze({
      enabled: env.enableLocalPlayerFixtureRoutes,
      secret: env.localPlayerFixtureSecret,
    }),
    crypto: Object.freeze({
      fundingEnabled: env.cryptoFundingEnabled,
      provider: env.cryptoProvider,
      supportedAssets: Object.freeze(env.cryptoSupportedAssets.map((entry) => Object.freeze({ ...entry }))),
      minimumAmount: env.cryptoFundingMinimumAmount,
      maximumAmount: env.cryptoFundingMaximumAmount,
      intentTtlMinutes: env.cryptoFundingIntentTtlMinutes,
      providerMaxFutureSkewSeconds: env.cryptoProviderMaxFutureSkewSeconds,
      fakeWebhookSecret: env.cryptoFakeWebhookSecret,
      economicProcessingMode: env.cryptoFundingEconomicProcessingMode,
    }),
    valuation: Object.freeze({
      provider: env.valuationProvider,
      maximumRateAgeSeconds: env.valuationMaxRateAgeSeconds,
      fundingRoute: Object.freeze(env.fundingValuationRoute.map((entry) => Object.freeze({ ...entry }))),
      fakeRates: Object.freeze(env.valuationFakeRates.map((entry) => Object.freeze({ ...entry }))),
    }),
    serviceDelivery: Object.freeze({
      fundingAttestationsEnabled: env.fundingAttestationDeliveryEnabled,
      financialBaseUrl: env.financialServiceBaseUrl,
      securityEvidenceEnabled: env.securityEvidenceDeliveryEnabled,
      operationalSecurityEnabled: env.securityOperationalControlsEnabled,
      securityBaseUrl: env.securityServiceBaseUrl,
      financialHmacSecret: env.financialAuthHmacSecret,
      financialKeyId: env.financialAuthKeyId,
      securityHmacSecret: env.securityAuthHmacSecret,
      securityKeyId: env.securityAuthKeyId,
      pollIntervalMs: env.serviceDeliveryPollIntervalMs,
    }),
    gameplay: Object.freeze({
      enabled: env.playerGameplayEnabled,
      backendBaseUrl: env.backendServiceBaseUrl,
      backendHmacSecret: env.backendAuthHmacSecret,
      backendKeyId: env.backendAuthKeyId,
    }),
    withdrawals: Object.freeze({ enabled: env.playerWithdrawalsEnabled }),
    adminBff: Object.freeze({
      enabled: env.adminBffEnabled,
      principals: Object.freeze(Object.fromEntries(Object.entries(env.adminPrincipals)
        .map(([subject, principal]) => [subject, Object.freeze({ ...principal })]))),
    }),
  })
}
