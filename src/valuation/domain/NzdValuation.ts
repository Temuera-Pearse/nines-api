import {
  formatExactDecimal,
  formatFixed,
  multiplyExact,
  parseValuationAmount,
  parseValuationRate,
  roundHalfEven,
} from './ExactDecimal.js'
import { normalizeValuationUnit, type ValuationRateObservation } from './ValuationRateObservation.js'

export const NZD_VALUATION_ROUNDING_POLICY = 'nzd-valuation-rounding-v1'
export const NZD_OUTPUT_SCALE = 2
const MAX_ROUTE_LEGS = 8

export interface NzdValuationResult {
  readonly sourceAsset: string
  readonly externalAmount: string
  readonly rateObservationIds: readonly string[]
  readonly grossNzdAmount: string
  readonly finalNzdAmount: string
  readonly finalNzdMinorUnits: string
  readonly roundingPolicy: typeof NZD_VALUATION_ROUNDING_POLICY
}

export function calculateNzdValuation(input: {
  sourceAsset: string
  externalAmount: string
  rateObservations: readonly ValuationRateObservation[]
}): NzdValuationResult {
  const sourceAsset = normalizeValuationUnit(input.sourceAsset, 'Valuation source asset')
  if (!input.rateObservations.length || input.rateObservations.length > MAX_ROUTE_LEGS) {
    throw new Error('Valuation route must contain between one and eight rate observations')
  }

  let currentUnit = sourceAsset
  let gross = parseValuationAmount(input.externalAmount)
  for (const observation of input.rateObservations) {
    if (observation.baseAsset !== currentUnit) {
      throw new Error(`Valuation route is discontinuous at ${observation.id}`)
    }
    gross = multiplyExact(gross, parseValuationRate(observation.rateDecimal))
    currentUnit = observation.quoteCurrency
  }
  if (currentUnit !== 'NZD') throw new Error('Valuation route must terminate in NZD')

  const finalMinorUnits = roundHalfEven(gross, NZD_OUTPUT_SCALE)
  if (Math.max(1, finalMinorUnits.toString().length - NZD_OUTPUT_SCALE) > 96) {
    throw new Error('Final NZD valuation exceeds supported bounds')
  }
  return Object.freeze({
    sourceAsset,
    externalAmount: formatExactDecimal(parseValuationAmount(input.externalAmount)),
    rateObservationIds: Object.freeze(input.rateObservations.map(({ id }) => id)),
    grossNzdAmount: formatExactDecimal(gross),
    finalNzdAmount: formatFixed(finalMinorUnits, NZD_OUTPUT_SCALE),
    finalNzdMinorUnits: finalMinorUnits.toString(),
    roundingPolicy: NZD_VALUATION_ROUNDING_POLICY,
  })
}
