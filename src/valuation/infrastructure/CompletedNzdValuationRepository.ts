import type { QueryExecutor } from '../../shared/db/transaction.js'
import type { CompletedNzdValuation } from '../domain/CompletedNzdValuation.js'

export interface StoreCompletedNzdValuationResult {
  readonly valuation: CompletedNzdValuation
  readonly inserted: boolean
}

export interface CompletedNzdValuationRepository {
  store(
    valuation: CompletedNzdValuation,
    executor: QueryExecutor,
  ): Promise<StoreCompletedNzdValuationResult>
  findById(id: string, executor: QueryExecutor): Promise<CompletedNzdValuation | null>
  findByCompletionKey(
    completionKey: string,
    executor: QueryExecutor,
  ): Promise<CompletedNzdValuation | null>
}

export class CompletedValuationIdentityConflictError extends Error {
  constructor() {
    super('Completed valuation key was reused with different evidence')
    this.name = 'CompletedValuationIdentityConflictError'
  }
}
