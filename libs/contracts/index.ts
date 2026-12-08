// Boundary library: event envelope types now; OpenAPI JSON and Avro schemas land with their
// owning sprints. Never depends on a domain module.
export { ENVELOPE_FIELDS, isEventEnvelope, validateEnvelope } from './src/events/event-envelope';
export type { EventEnvelope } from './src/events/event-envelope';
// Generated from libs/contracts/avro/*.avsc by tools/avro/generate-types.js: one payload interface per
// topic. `EventEnvelope<EventPayloadsByTopic['offer.changed']>` types a payload against its schema.
export * from './src/events/event-payloads.generated';
// Cross-domain port: pricing implements it, search consumes it. Neither imports the other.
export { PRICING_DISPLAY_RATE_READER } from './src/pricing/display-rate';
export type { DisplayRate, DisplayRateReader } from './src/pricing/display-rate';
