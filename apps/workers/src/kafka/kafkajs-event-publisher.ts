import { Kafka, logLevel, type Producer } from 'kafkajs';

import type { EventPublisher, OutboundMessage } from './event-publisher.port';

export interface KafkaPublisherOptions {
  /** KAFKA_PRODUCER_RETRIES: kafkajs-internal retries per send; the relay's own backoff does the rest. */
  retries: number;
  /** KAFKA_REQUEST_TIMEOUT_MS: one broker request. Bounds how long a pass can sit on a dead broker. */
  requestTimeoutMs: number;
  /** KAFKA_CONNECTION_TIMEOUT_MS. */
  connectionTimeoutMs: number;
}

export const DEFAULT_KAFKA_PUBLISHER_OPTIONS: KafkaPublisherOptions = {
  retries: 2,
  requestTimeoutMs: 5000,
  connectionTimeoutMs: 3000,
};

/**
 * kafkajs producer adapter. The connection is opened lazily on the first publish, so a broker
 * that is down at boot is an infrastructure failure of a pass (backed off), not a crashed process.
 * Topics are never auto-created: they are provisioned explicitly with their retention
 * (kafka-events.md 3), and a send to a missing topic must fail rather than invent one.
 */
export class KafkajsEventPublisher implements EventPublisher {
  private readonly producer: Producer;
  private connected: Promise<void> | undefined;

  constructor(brokers: string[], clientId: string, options: KafkaPublisherOptions = DEFAULT_KAFKA_PUBLISHER_OPTIONS) {
    const kafka = new Kafka({
      brokers,
      clientId,
      logLevel: logLevel.NOTHING,
      requestTimeout: options.requestTimeoutMs,
      connectionTimeout: options.connectionTimeoutMs,
      retry: { retries: options.retries },
    });
    // idempotent: broker-side de-duplication of the producer's own retries; the cross-crash
    // duplicate (publish acknowledged, status update lost) is absorbed by consumer dedupe.
    this.producer = kafka.producer({ idempotent: true, allowAutoTopicCreation: false });
  }

  static fromBrokerList(brokerList: string, clientId: string, options?: KafkaPublisherOptions): KafkajsEventPublisher {
    return new KafkajsEventPublisher(
      brokerList.split(',').map((b) => b.trim()),
      clientId,
      options,
    );
  }

  async publish(message: OutboundMessage): Promise<void> {
    await this.ensureConnected();
    await this.producer.send({
      topic: message.topic,
      acks: -1,
      messages: [{ key: message.key, value: message.value, ...(message.headers === undefined ? {} : { headers: message.headers }) }],
    });
  }

  async close(): Promise<void> {
    if (this.connected === undefined) {
      return;
    }
    this.connected = undefined;
    await this.producer.disconnect();
  }

  private ensureConnected(): Promise<void> {
    this.connected ??= this.producer.connect().catch((error: unknown) => {
      this.connected = undefined; // the next attempt reconnects
      throw error;
    });
    return this.connected;
  }
}
