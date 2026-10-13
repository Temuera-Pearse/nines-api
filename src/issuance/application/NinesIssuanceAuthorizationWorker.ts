import type { Pool } from 'pg'
import type { AppLogger } from '../../shared/observability/logger.js'
import type { NinesEnvironment } from '../domain/NinesIssuanceAuthorization.js'
import { PostgresNinesIssuanceAuthorizationRepository } from '../infrastructure/PostgresNinesIssuanceAuthorizationRepository.js'
import { AuthorizeNinesIssuanceService } from './AuthorizeNinesIssuanceService.js'

const DEFAULT_POLL_INTERVAL_MS = 1_000

export class NinesIssuanceAuthorizationWorker {
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<void> | null = null

  constructor(private readonly service: AuthorizeNinesIssuanceService,
    private readonly logger: AppLogger,
    private readonly pollIntervalMs = DEFAULT_POLL_INTERVAL_MS) {}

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

  private runOnce(): void {
    if (this.inFlight) return
    this.inFlight = this.service.executeOne()
      .then((result) => {
        if (result.status !== 'no_work') {
          this.logger.info({ event: 'nines_issuance_authorization_processed', ...result })
        }
      })
      .catch((error: unknown) => this.logger.error({
        event: 'nines_issuance_authorization_worker_failed', err: error }))
      .finally(() => { this.inFlight = null })
  }
}

export function createNinesIssuanceAuthorizationWorker(pool: Pool, logger: AppLogger,
  environment: NinesEnvironment,
  clock: () => Date = () => new Date()): NinesIssuanceAuthorizationWorker {
  return new NinesIssuanceAuthorizationWorker(new AuthorizeNinesIssuanceService(
    pool, new PostgresNinesIssuanceAuthorizationRepository(), environment, logger, clock,
  ), logger)
}
