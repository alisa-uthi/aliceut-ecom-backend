import * as Joi from 'joi';

/** Comma-separated host:port list, e.g. `localhost:29092,broker2:9092`. */
const kafkaBrokers = Joi.string().pattern(/^[^\s:,]+:\d+(,[^\s:,]+:\d+)*$/);

/**
 * Joi keys for the Kafka producer and Schema Registry connection. Shared by every process that publishes to Kafka (the
 * outbox relay and the search consumers' dead-letter publisher), so the keys, defaults and limits are defined once.
 */
export function kafkaProducerEnvSchema(): Record<string, Joi.Schema> {
  return {
    KAFKA_BROKERS: kafkaBrokers.required(),
    SCHEMA_REGISTRY_URL: Joi.string().uri().required(),
    // kafkajs refuses an idempotent producer with retries 0, so 1 is the floor.
    KAFKA_PRODUCER_RETRIES: Joi.number().integer().min(1).max(10).default(2),
    KAFKA_REQUEST_TIMEOUT_MS: Joi.number().integer().min(500).default(5000),
    KAFKA_CONNECTION_TIMEOUT_MS: Joi.number().integer().min(500).default(3000),
  };
}

/**
 * Joi keys for every variable OutboxRelayModule reads through ConfigService. A host app spreads these
 * into its own env schema (`Joi.object({ ...outboxRelayEnvSchema({ serviceName }), ... })`) so the keys,
 * defaults and constraints are defined once. Cross-field rules that involve host settings (for example
 * the DB idle-in-transaction limit) stay with the host.
 */
export function outboxRelayEnvSchema(options: { serviceName: string }): Record<string, Joi.Schema> {
  return {
    SERVICE_NAME: Joi.string().default(options.serviceName),
    // Report cache and single-flight window for GET /health; 0 disables the cache. The relay reuses it for its backlog read.
    HEALTH_CACHE_MS: Joi.number().integer().min(0).default(2000),
    ...kafkaProducerEnvSchema(),
    OUTBOX_POLL_INTERVAL_MS: Joi.number().integer().positive().default(500),
    // Relay tuning beyond the spec'd poll interval (see the platform README note): claim size, attempt budget, backoff.
    OUTBOX_BATCH_SIZE: Joi.number().integer().min(1).max(1000).default(100),
    OUTBOX_MAX_ATTEMPTS: Joi.number().integer().min(1).default(10),
    OUTBOX_RETRY_BASE_MS: Joi.number().integer().min(1).default(500),
    OUTBOX_RETRY_MAX_MS: Joi.number().integer().min(1).default(60000),
    // A pass takes no new row after this long, bounding how long it holds the lock and its transaction.
    OUTBOX_PASS_DEADLINE_MS: Joi.number().integer().min(100).default(3000),
    // Passes a topic may be skipped for a missing schema before it starts spending row attempts.
    OUTBOX_MISSING_SCHEMA_MAX_PASSES: Joi.number().integer().min(1).default(20),
    // stop() waits this long for the pass in flight; keep it below Docker's 10 s stop grace.
    OUTBOX_STOP_TIMEOUT_MS: Joi.number().integer().min(100).max(9500).default(8000),
  };
}
