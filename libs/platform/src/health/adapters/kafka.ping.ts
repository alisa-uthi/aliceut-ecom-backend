import { Kafka, logLevel, type Admin } from 'kafkajs';

import type { PingPort } from '../health.types';

/**
 * `admin.describeCluster()` on a lazily connected admin client. It is a metadata round trip that
 * proves a broker answers without listing every topic (`listTopics` grows with the cluster).
 *
 * The connect is a single shared promise: concurrent pings join it instead of each calling
 * `connect()`. A failure resets the connection only if it belongs to the connect that failed, so a
 * late rejection of an old attempt cannot tear down a newer, healthy one.
 */
export class KafkaPing implements PingPort {
  private admin: Admin | undefined;
  private connecting: Promise<Admin> | undefined;

  constructor(
    private readonly brokers: string,
    private readonly timeoutMs: number,
    private readonly clientId: string,
  ) {}

  async ping(): Promise<void> {
    const connecting = this.connect();
    try {
      const admin = await connecting;
      await admin.describeCluster();
    } catch (error) {
      await this.reset(connecting);
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.reset();
  }

  private connect(): Promise<Admin> {
    this.connecting ??= (async (): Promise<Admin> => {
      const admin = this.createAdmin();
      this.admin = admin;
      await admin.connect();
      return admin;
    })();
    return this.connecting;
  }

  /** Drops the connection; with `owner`, only if that connect attempt is still the current one. */
  private async reset(owner?: Promise<Admin>): Promise<void> {
    if (owner !== undefined && owner !== this.connecting) {
      return;
    }
    const admin = this.admin;
    this.admin = undefined;
    this.connecting = undefined;
    await admin?.disconnect().catch(() => undefined);
  }

  private createAdmin(): Admin {
    return new Kafka({
      clientId: this.clientId,
      brokers: this.brokers.split(',').map((broker) => broker.trim()),
      connectionTimeout: this.timeoutMs,
      requestTimeout: this.timeoutMs,
      retry: { retries: 0 },
      logLevel: logLevel.NOTHING,
    }).admin();
  }
}
