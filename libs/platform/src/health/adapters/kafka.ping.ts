import { Kafka, logLevel, type Admin } from 'kafkajs';

import type { PingPort } from '../health.types';

/** `admin.listTopics()` on a lazily connected admin client; a failed call drops the connection. */
export class KafkaPing implements PingPort {
  private admin: Admin | undefined;
  private connected = false;

  constructor(
    private readonly brokers: string,
    private readonly timeoutMs: number,
    private readonly clientId: string,
  ) {}

  async ping(): Promise<void> {
    const admin = this.getAdmin();
    try {
      if (!this.connected) {
        await admin.connect();
        this.connected = true;
      }
      await admin.listTopics();
    } catch (error) {
      await this.reset();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.reset();
  }

  private async reset(): Promise<void> {
    const admin = this.admin;
    this.admin = undefined;
    this.connected = false;
    await admin?.disconnect().catch(() => undefined);
  }

  private getAdmin(): Admin {
    this.admin ??= new Kafka({
      clientId: this.clientId,
      brokers: this.brokers.split(',').map((broker) => broker.trim()),
      connectionTimeout: this.timeoutMs,
      requestTimeout: this.timeoutMs,
      retry: { retries: 0 },
      logLevel: logLevel.NOTHING,
    }).admin();
    return this.admin;
  }
}
