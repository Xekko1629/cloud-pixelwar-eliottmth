// Node-only boundary. Do not export the Firestore adapter through ./grid.
export {
  DrawProcessingError, MAX_DRAW_AGE_MS, RESULT_RETENTION_MS, MAX_FUTURE_SKEW_MS,
  type DrawCommand, type DrawResult, type DrawOptions,
} from './command';
export {
  createShardWriter, drawShardOf, failureReason, SHARD_WINDOW_MS, SHARD_MAX_PENDING,
  type ShardBatchEvent, type ShardOptions, type ShardOutcome, type ShardRejection, type ShardWriter,
} from './shard';
export { runDrawTransaction, isRetryableTransactionError, TRANSACTION_ATTEMPTS } from './retry';
export {
  createQuotaReservation, parseReservationRequest, InvalidReservationRequest,
  type Reservation, type ReservationRequest,
} from './reservation';
export { resultEvent, resultEventId, shardResult, stableId } from './result';
