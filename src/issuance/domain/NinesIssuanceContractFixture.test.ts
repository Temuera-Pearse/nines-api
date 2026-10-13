import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hashCanonicalJson } from '../../shared/contracts/canonicalJson.js'
import type { CanonicalJson } from '../../shared/contracts/canonicalJson.js'
import { parseNinesIssuanceAcknowledgement } from './NinesIssuanceAcknowledgement.js'

const fixture = JSON.parse(readFileSync(
  new URL('../../../contracts/nines-issuance-authorization-v1.fixtures.json', import.meta.url), 'utf8'))

describe('NINES issuance cross-repository fixture', () => {
  it('locks canonical authorization hashing and both acknowledgement classifications', () => {
    expect(hashCanonicalJson(fixture.authorization as CanonicalJson))
      .toBe(fixture.authorizationPayloadHash)
    expect(parseNinesIssuanceAcknowledgement(fixture.acceptedAcknowledgement).result)
      .toBe('accepted')
    expect(parseNinesIssuanceAcknowledgement(fixture.alreadyConsumedAcknowledgement).result)
      .toBe('already_consumed')
  })
})
