import type { EventEnvelope } from '@lib/contracts';

import type { ProductIndexWriter } from '../../writer/product-index-writer';

/** One Kafka consumer group: what it reads and what it does to the index. Pure: no Kafka, no Nest. */
export interface SearchConsumerGroup {
  readonly group: string;
  readonly topic: string;
  handle(event: EventEnvelope, writer: ProductIndexWriter): Promise<void>;
}

/** The decoded Avro payload is already shaped by the topic's schema, so the cast is the schema's guarantee. */
export function defineSearchConsumer<P>(
  group: string,
  topic: string,
  handler: (event: EventEnvelope<P>, writer: ProductIndexWriter) => Promise<void>,
): SearchConsumerGroup {
  return { group, topic, handle: (event, writer) => handler(event as EventEnvelope<P>, writer) };
}
