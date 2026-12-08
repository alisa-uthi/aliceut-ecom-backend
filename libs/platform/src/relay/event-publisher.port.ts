export interface OutboundMessage {
  topic: string;
  /** Partition key: the aggregate id, so one aggregate stays on one partition. */
  key: string;
  value: Buffer;
  /** Optional record headers, e.g. the dead-letter reason on a message routed to `<group>.dlq`. */
  headers?: Record<string, string>;
}

/** Sends one message and resolves only once the broker acknowledged it. */
export interface EventPublisher {
  publish(message: OutboundMessage): Promise<void>;
  /** Releases the broker connection; safe to call when never connected. */
  close(): Promise<void>;
}
export const EVENT_PUBLISHER = Symbol('EventPublisher');
