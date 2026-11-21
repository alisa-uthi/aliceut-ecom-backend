import { Kafka, logLevel, type Producer } from 'kafkajs';

import type { EventPublisher, OutboundMessage } from './outbox-relay.ports';

/**
 * kafkajs producer adapter. The connection is opened lazily on the first publish, so a broker
 * that is down at boot is a failed attempt on a row (retried with backoff), not a crashed
 * process. Topics are never auto-created: they are provisioned explicitly with their retention
 * (kafka-events.md 3), and a send to a missing topic must fail rather than invent one.
 */
export class KafkajsEventPublisher implements EventPublisher {
  private readonly producer: Producer;
  private connected: Promise<void> | undefined;

  constructor(brokers: string[], clientId: string) {
    const kafka = new Kafka({ brokers, clientId, logLevel: logLevel.NOTHING });
    // idempotent: broker-side de-duplication of the producer's own retries; the cross-crash
    // duplicate (publish acknowledged, status update lost) is absorbed by consumer dedupe.
    this.producer = kafka.producer({ idempotent: true, allowAutoTopicCreation: false });
  }

  static fromBrokerList(brokerList: string, clientId: string): KafkajsEventPublisher {
    return new KafkajsEventPublisher(brokerList.split(',').map((b) => b.trim()), clientId);
  }

  async publish(message: OutboundMessage): Promise<void> {
    await this.ensureConnected();
    await this.producer.send({
      topic: message.topic,
      acks: -1,
      messages: [{ key: message.key, value: message.value }],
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
