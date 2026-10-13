import type { Pool } from 'pg'
import { PostgresFundingValuationWorkflowRepository } from '../../crypto/infrastructure/PostgresFundingValuationWorkflowRepository.js'
import type { AppLogger } from '../../shared/observability/logger.js'
import { PostgresCompletedNzdValuationRepository } from '../infrastructure/PostgresCompletedNzdValuationRepository.js'
import { PostgresValuationRateObservationRepository } from '../infrastructure/PostgresValuationRateObservationRepository.js'
import { ProcessFundingValuationWorkflowService } from './ProcessFundingValuationWorkflowService.js'

const DEFAULT_POLL_INTERVAL_MS = 1_000

export class FundingValuationWorker {
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<void> | null = null

  constructor(private readonly service: ProcessFundingValuationWorkflowService,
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
          this.logger.info({ event: 'funding_valuation_workflow_processed', ...result })
        }
      })
      .catch((error: unknown) => this.logger.error({
        event: 'funding_valuation_worker_failed', err: error }))
      .finally(() => { this.inFlight = null })
  }
}

export function createFundingValuationWorker(pool: Pool, logger: AppLogger,
  environment: 'development' | 'test' | 'production',
  clock: () => Date = () => new Date()): FundingValuationWorker {
  return new FundingValuationWorker(new ProcessFundingValuationWorkflowService(
    pool,
    new PostgresFundingValuationWorkflowRepository(),
    new PostgresValuationRateObservationRepository(),
    new PostgresCompletedNzdValuationRepository(),
    environment,
    logger,
    clock,
  ), logger)
}
