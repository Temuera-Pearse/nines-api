const DECIMAL_PATTERN = /^(0|[1-9]\d*)(?:\.(\d+))?$/

const MAX_AMOUNT_INTEGER_DIGITS = 66
const MAX_RATE_INTEGER_DIGITS = 18
const MAX_SCALE = 30
const MAX_INTERMEDIATE_INTEGER_DIGITS = 96
const MAX_INTERMEDIATE_SCALE = 96

export interface ExactDecimal {
  readonly units: bigint
  readonly scale: number
}

function parsePositiveDecimal(
  value: string,
  kind: 'amount' | 'rate',
  maximumIntegerDigits: number,
): ExactDecimal {
  if (typeof value !== 'string' || value.length > 96) {
    throw new Error(`Valuation ${kind} must be a bounded decimal string`)
  }
  const match = DECIMAL_PATTERN.exec(value)
  if (!match) throw new Error(`Valuation ${kind} must be a positive decimal string`)
  const integer = match[1]
  const fractional = match[2] ?? ''
  if (integer.length > maximumIntegerDigits || fractional.length > MAX_SCALE) {
    throw new Error(`Valuation ${kind} exceeds supported bounds`)
  }

  let units = BigInt(`${integer}${fractional}`)
  if (units <= 0n) throw new Error(`Valuation ${kind} must be greater than zero`)
  let scale = fractional.length
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n
    scale -= 1
  }
  return { units, scale }
}

export function parseValuationAmount(value: string): ExactDecimal {
  return parsePositiveDecimal(value, 'amount', MAX_AMOUNT_INTEGER_DIGITS)
}

export function parseValuationRate(value: string): ExactDecimal {
  return parsePositiveDecimal(value, 'rate', MAX_RATE_INTEGER_DIGITS)
}

export function multiplyExact(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const units = left.units * right.units
  const scale = left.scale + right.scale
  const integerDigits = Math.max(1, units.toString().length - scale)
  if (integerDigits > MAX_INTERMEDIATE_INTEGER_DIGITS) {
    throw new Error('Valuation calculation exceeds supported bounds')
  }
  if (scale > MAX_INTERMEDIATE_SCALE) {
    throw new Error('Valuation calculation exceeds supported scale')
  }
  return { units, scale }
}

export function formatExactDecimal(value: ExactDecimal): string {
  const digits = value.units.toString()
  if (value.scale === 0) return digits
  const padded = digits.padStart(value.scale + 1, '0')
  const split = padded.length - value.scale
  const formatted = `${padded.slice(0, split)}.${padded.slice(split)}`
  return formatted.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
}

export function roundHalfEven(value: ExactDecimal, outputScale: number): bigint {
  if (!Number.isInteger(outputScale) || outputScale < 0 || outputScale > MAX_SCALE) {
    throw new Error('Valuation rounding scale is invalid')
  }
  if (value.scale <= outputScale) {
    return value.units * 10n ** BigInt(outputScale - value.scale)
  }

  const divisor = 10n ** BigInt(value.scale - outputScale)
  const quotient = value.units / divisor
  const remainder = value.units % divisor
  const comparison = remainder * 2n - divisor
  if (comparison > 0n || (comparison === 0n && quotient % 2n !== 0n)) {
    return quotient + 1n
  }
  return quotient
}

export function formatFixed(units: bigint, scale: number): string {
  if (units < 0n || !Number.isInteger(scale) || scale < 0) {
    throw new Error('Fixed decimal value is invalid')
  }
  const digits = units.toString()
  if (scale === 0) return digits
  const padded = digits.padStart(scale + 1, '0')
  const split = padded.length - scale
  return `${padded.slice(0, split)}.${padded.slice(split)}`
}
