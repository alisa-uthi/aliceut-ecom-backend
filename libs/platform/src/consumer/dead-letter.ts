import { redactErrorText } from '../health/describe-error';
import type { EventPublisher } from '../relay/event-publisher.port';

export type DeadLetterReason = 'EMPTY_MESSAGE' | 'NON_RETRYABLE' | 'RETRY_WINDOW_EXHAUSTED';

export interface DeadLetter {
  group: string;
  sourceTopic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
  reason: DeadLetterReason;
  error: string;
  attempts: number;
}

export interface DeadLetterSink {
  send(letter: DeadLetter): Promise<void>;
}

const MAX_ERROR_HEADER = 500;

/**
 * Publishes the ORIGINAL bytes to `<group>.dlq` (kafka-events.md 5) with the reason in headers, so a
 * fixed consumer can replay the message. The topic is provisioned by docker/kafka/create-topics.sh.
 * A failure to publish propagates: the offset is then not committed and the message is redelivered.
 */
export class KafkaDeadLetterSink implements DeadLetterSink {
  constructor(private readonly publisher: EventPublisher) {}

  async send(letter: DeadLetter): Promise<void> {
    await this.publisher.publish({
      topic: `${letter.group}.dlq`,
      key: letter.key?.toString('utf8') ?? '',
      value: letter.value ?? Buffer.alloc(0),
      headers: {
        'x-dlq-reason': letter.reason,
        'x-dlq-error': redactErrorText(letter.error).slice(0, MAX_ERROR_HEADER),
        'x-consumer-group': letter.group,
        'x-source-topic': letter.sourceTopic,
        'x-source-partition': String(letter.partition),
        'x-source-offset': letter.offset,
        'x-attempts': String(letter.attempts),
      },
    });
  }
}
