import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  IsoTimestamp,
  ValuationRateObservation,
  ValuationRateSelection,
} from '../domain/ValuationRateObservation.js'

export interface StoreValuationRateObservationResult {
  observation: ValuationRateObservation
  inserted: boolean
}

export interface ValuationRateObservationRepository {
  store(
    observation: ValuationRateObservation,
    executor: QueryExecutor,
  ): Promise<StoreValuationRateObservationResult>
  findLatestValid(
    selection: ValuationRateSelection,
    baseAsset: string,
    quoteCurrency: string,
    at: IsoTimestamp,
    executor: QueryExecutor,
    maximumAgeSeconds?: number,
  ): Promise<ValuationRateObservation | null>
  findLatest(
    selection: ValuationRateSelection,
    baseAsset: string,
    quoteCurrency: string,
    at: IsoTimestamp,
    executor: QueryExecutor,
    maximumAgeSeconds?: number,
  ): Promise<ValuationRateObservation | null>
  findById(id: string, executor: QueryExecutor): Promise<ValuationRateObservation | null>
}
