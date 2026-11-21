// Boundary library: event envelope types now; OpenAPI JSON and Avro schemas land with their
// owning sprints. Never depends on a domain module.
export { ENVELOPE_FIELDS, isEventEnvelope, validateEnvelope } from './src/events/event-envelope';
export type { EventEnvelope } from './src/events/event-envelope';
