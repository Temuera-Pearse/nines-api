# NZD valuation infrastructure

This subsystem prepares `nines-api` to value confirmed external payments in NZD
without selecting a production market-data vendor. Funding Stage 2 consumes
only historical observations already present at the immutable workflow's
`valued_at`; it performs no provider refresh or issuance and does not
participate in the legacy `usdc-to-nines-par-v1` flow.

```text
future funding orchestration
  -> cached rate lookup (valid | stale | unavailable)
  -> optional refresh boundary
       -> NzdValuationProvider (outside transaction)
       -> immutable observation persistence (inside transaction)
  -> ordered exact-decimal calculation
  -> one HALF_EVEN rounding operation at NZ cents
  -> future attestation v2 evidence
```

`valuation_rate_observations` stores normalized evidence rather than raw
provider responses. Metadata is limited to the `feed`, `route`, and `source`
string fields. Rows are append-only at the database layer. A deterministic
fingerprint makes an identical provider retry harmless; a provider reference
cannot be reused for different evidence. An adapter may return a non-null
`provider_reference` only when it is globally unique within that provider's
namespace across every asset pair and route. Otherwise it must return `null`.

Every lookup specifies provider, validity-policy version, base asset, quote
currency, and lookup time. Both valid selection and stale fallback require
`observed_at <= lookup_time` and `received_at <= lookup_time`; another provider,
policy, future observation, or not-yet-received observation cannot satisfy the
lookup.

The validity policy is `nzd-valuation-rate-validity-v1`. New observations store
all inputs and outputs separately:

- `maximum_age_seconds` is the configured maximum applied at refresh time;
- `provider_valid_until` is the adapter's expiry, or `null` when absent;
- `internal_valid_until` is `observed_at + maximum_age_seconds`;
- `valid_until` is the earlier of provider and internal expiry.

Migration 008 permits null policy-parameter fields only for legacy rows created
before this evidence shape existed. Such rows remain historically readable but
cannot be used to create new completed-valuation evidence. Refresh failure never
changes an existing row. At or after effective expiry, lookup returns `stale`,
and future orchestration must wait for valuation rather than guess.

The calculation supports one to eight ordered legs and requires the route to
start at the payment asset and end at NZD. Inputs are bounded positive decimal
strings. Rates allow up to 18 integer and 30 fractional digits; calculation
intermediates allow at most 96 integer and 96 fractional digits. No JavaScript
`Number` participates in multiplication or rounding.

`nzd-valuation-rounding-v1` produces scale-2 NZD using HALF_EVEN.
`CompleteNzdValuationService` persists an immutable decision in
`completed_nzd_valuations` with ordered `completed_nzd_valuation_legs`. It
captures source amount, request/completion times, provider, selection,
validity, calculation and rounding policy versions, exact gross/final NZD,
minor units, and full immutable snapshots of each referenced observation's
rate, receipt, metadata, and expiry evidence. A stable completion key provides idempotency; reuse
with different evidence fails closed. PostgreSQL verifies each leg against the
source observation and enforces a contiguous route ending in NZD.

Completed valuations are durable evidence only. They do not authorize or issue
NINES, alter balances, call `nines-financial`, or modify funding lifecycle
state. Fees and attestation v2 remain future work.

## Funding-linked Stage 1 boundary

Migration 009 explicitly classifies funding intents as either
`legacy_usdc_to_nines_v1` or `nzd_valuation_v1`. Existing rows are classified as
legacy and are not backfilled into the valuation path. The classification is
immutable.

For a valuation-governed intent, the first accepted verified `confirmed`
provider event atomically persists the funding transition and exactly one
`funding_valuation_workflows` row. The authoritative `valued_at` is the funding
intent's `confirmed_at`, which must also equal the accepted confirmation event's
durable `received_at` and `accepted_at`. PostgreSQL deferred constraints enforce
this linkage.

The workflow begins in `valuation_pending` and snapshots:

- `funding-nzd-valuation-profile-v1`;
- valuation provider and an ordered, contiguous route ending in NZD;
- rate-selection, validity, calculation, and rounding policy versions;
- the applied maximum-rate-age parameter;
- output currency `NZD` and output scale `2`;
- the reserved future issuance policy `nzd-valuation-to-nines-par-v1`.

The snapshot and route are immutable. Operational state may only advance with an
optimistic version increment. A confirmed legacy intent requires its existing v1
Financial instruction and forbids a valuation workflow; confirmed
valuation-governed funding requires its workflow and forbids the legacy
instruction.

## Funding-linked Stage 2 orchestration

Migration 010 adds short-lived workflow leases. Claims use `FOR UPDATE SKIP
LOCKED`, a unique lease token, an expiry, and an optimistic version increment.
Only `valuation_pending` and scheduled `valuation_retryable_failure` rows are
claimable. An expired lease can be reclaimed, so a worker crash cannot strand a
workflow. Historical lookup and exact calculation happen after the claim
transaction has committed; no long-lived transaction or provider call is held.

For every frozen route pair, lookup uses the snapshotted provider, validity
policy, maximum-age cap, and `valued_at`. An eligible observation must satisfy
all of:

- `observed_at <= valued_at`;
- `received_at <= valued_at`;
- `valid_until > valued_at`;
- `observed_at + snapshot maximum age > valued_at`.

Another provider, policy, or route is never substituted. Missing or stale
historical evidence moves the workflow to `valuation_unavailable`; a later
refresh cannot make an observation historically received. Transient database
failures move it to `valuation_retryable_failure`. Conflicting or structurally
invalid evidence moves it to `reconciliation_required`.

Successful processing uses the existing exact decimal calculation and creates
`funding-nzd-valuation:v1:<environment>:<fundingIntentId>`. The immutable
`funding_nzd_valuation_completions` association binds the completed valuation to
the workflow, funding intent, player, accepted confirmation event, source asset
and amount, frozen timestamp, and profile. Deferred PostgreSQL constraints also
require its ordered valuation legs to match the snapshotted route. Completion
evidence and the `valuation_completed` state transition commit in one
transaction; retry after commit sees the terminal workflow and cannot duplicate
the valuation.

Stage 2 does not create issuance authorization, issue NINES, call Financial,
write a Financial instruction, or mutate a balance. The reserved future policy
identity remains evidence only.

## Stage 3 issuance authorization

Migration 011 activates the previously reserved
`nzd-valuation-to-nines-par-v1` policy without delivering it. A separate worker
claims only `valuation_completed` workflows using the same recoverable lease
mechanism. It reads the immutable funding-completion association and completed
valuation; it does not consult current valuation configuration, refresh a rate,
or revalue the funding.

The conversion is exact integer arithmetic:

```text
issued NINES minor units = final NZD minor units * 10,000
```

NZD is already final at scale 2 and NINES uses scale 6, so this introduces no
rounding operation. Positive results are capped at the Financial ledger's
`NUMERIC(20,0)` range. Zero or out-of-range valuations enter
`reconciliation_required` without an authorization.

`NinesIssuanceAuthorizationV1` is an immutable, bounded payload with a UUIDv5
derived from a fixed namespace, contract version, environment, and funding
intent. Its economic fingerprint excludes attempt time and correlation data,
so an equivalent replay converges on existing evidence while a conflicting
reuse fails closed. The payload binds funding request/confirmation hashes,
player and funding identities, completed valuation identity and fingerprint,
frozen valuation policies, exact NZD result, and exact NINES output.

PostgreSQL requires one authorization per workflow, funding intent, confirmation
event, and completed valuation. Authorization creation and
`valuation_completed -> issuance_pending` commit atomically through deferred
constraints. Authorization rows are append-only. Stage 3 creates no delivery
attempt, HTTP request, Financial instruction, ledger entry, or balance change.

## Stage 4 authorization delivery

Migration 012 gives every Stage 3 authorization one durable delivery record.
Workers use recoverable PostgreSQL leases and append an attempt for every
authenticated request to Financial. Network failures and transient server
responses are retried without changing the authorization payload; every retry
has fresh replay-protection headers. A response is accepted only when its
authorization, payload hash, funding identity, valuation identity, amount, and
currency agree with the immutable authorization.

An accepted or `already_consumed` response is persisted as immutable
acknowledgement evidence in the same transaction that moves the workflow to
`issuance_completed`. Deferred database constraints reject completion without
that evidence. Conflicting acknowledgements enter reconciliation rather than
changing authorization economics. Stage 4 performs no provider lookup,
refresh, or revaluation.

The deterministic fake adapter supports configured pairs, stale fixture
timestamps, unavailable pairs, and simulated failures. Configuration rejects
the fake adapter and fake rates in production. A real adapter can later be
added behind `NzdValuationProvider` without changing funding-domain logic.
