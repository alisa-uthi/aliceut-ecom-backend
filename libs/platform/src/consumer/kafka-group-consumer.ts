import { Logger } from '@nestjs/common';
import type { Consumer, Kafka } from 'kafkajs';

import type { MessageProcessor } from './message-processor';
import type { ConsumerGroupStateSource } from '../health/worker-state.registry';


export interface StartableConsumer extends ConsumerGroupStateSource {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * One kafkajs consumer for one group and one topic. `eachMessage` returns only after the processor
 * has finished the message (side effect done, or dead-lettered), and kafkajs commits the offset only
 * after `eachMessage` returns, so the offset moves after the side effect (kafka-events.md 4). If the
 * processor throws (dead-letter publish failed, or shutdown mid-retry) kafkajs does not commit and
 * the message is redelivered. Topics are never auto-created.
 */
export class KafkaGroupConsumer implements StartableConsumer {
  readonly group: string;
  private readonly logger: Logger;
  private consumer: Consumer | undefined;
  private assigned = 0;
  private lastEvent: Date | undefined;
  private stopped = false;
  private readonly heartbeatIntervalMs: number;

  constructor(
    private readonly kafka: Kafka,
    private readonly definition: { group: string; topic: string },
    private readonly processor: MessageProcessor,
    private readonly sessionTimeoutMs: number,
  ) {
    this.group = definition.group;
    this.heartbeatIntervalMs = Math.max(1000, Math.floor(sessionTimeoutMs / 6));
    this.logger = new Logger(`${KafkaGroupConsumer.name}:${definition.group}`);
  }

  assignedPartitions(): number {
    return this.assigned;
  }

  lastEventAt(): Date | undefined {
    return this.lastEvent;
  }

  async start(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const consumer = this.kafka.consumer({
      groupId: this.definition.group,
      sessionTimeout: this.sessionTimeoutMs,
      heartbeatInterval: this.heartbeatIntervalMs,
      allowAutoTopicCreation: false,
    });
    this.consumer = consumer;
    try {
      consumer.on(consumer.events.GROUP_JOIN, (event) => {
        this.assigned = Object.values(event.payload.memberAssignment).reduce((total, partitions) => total + partitions.length, 0);
      });
      consumer.on(consumer.events.CRASH, (event) => {
        this.assigned = 0;
        this.logger.error({ message: 'search consumer crashed', context: { group: this.group, error: event.payload.error.message } });
      });
      await consumer.connect();
      if (await this.abortIfStopped(consumer)) {
        return;
      }
      // A new group reads from the start of the retained log, so the index can be rebuilt by resetting it.
      await consumer.subscribe({ topic: this.definition.topic, fromBeginning: true });
      if (await this.abortIfStopped(consumer)) {
        return;
      }
      await consumer.run({
        eachMessage: async (payload) => {
          const { topic, partition, message } = payload;
          // kafkajs heartbeats only between messages; one message can make two Elasticsearch calls of up
          // to 10 s each, so keep the session alive while it is being processed
          let timerFailure: Error | undefined;
          const timer = setInterval(() => {
            payload.heartbeat().catch((error: unknown) => {
              if (timerFailure === undefined) {
                timerFailure = error instanceof Error ? error : new Error('heartbeat failed', { cause: error });
                this.logger.warn({
                  message: 'heartbeat failed while a message was being processed',
                  context: {
                    group: this.group,
                    topic,
                    partition,
                    offset: message.offset,
                    error: timerFailure.message,
                  },
                });
              }
            });
          }, this.heartbeatIntervalMs);
          // the processor's between-attempt heartbeat rethrows what the timer saw, so a lost session ends
          // the in-place retry, eachMessage rejects, the offset is not committed and kafkajs redelivers
          const heartbeat = (): Promise<void> => (timerFailure === undefined ? payload.heartbeat() : Promise.reject(timerFailure));
          try {
            await this.processor.process({ topic, partition, offset: message.offset, key: message.key, value: message.value }, heartbeat);
          } finally {
            clearInterval(timer);
          }
          this.lastEvent = new Date();
        },
      });
      await this.abortIfStopped(consumer);
    } catch (error) {
      await consumer.disconnect().catch(() => undefined);
      this.consumer = undefined;
      throw error;
    }
  }

  /** Shutdown raced a start: the consumer this start created must not outlive it, nothing else would stop it. */
  private async abortIfStopped(consumer: Consumer): Promise<boolean> {
    if (!this.stopped) {
      return false;
    }
    await consumer.disconnect().catch(() => undefined);
    this.consumer = undefined;
    return true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.processor.stop();
    this.assigned = 0;
    const consumer = this.consumer;
    this.consumer = undefined;
    await consumer?.disconnect();
  }
}
