import { MongoClient } from 'mongodb';

import type { PingPort } from '../health.types';

/** `db.runCommand({ ping: 1 })` on a lazily created client. */
export class MongoPing implements PingPort {
  private client: MongoClient | undefined;

  constructor(
    private readonly uri: string,
    private readonly timeoutMs: number,
  ) {}

  async ping(): Promise<void> {
    await this.getClient().db().command({ ping: 1 });
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.close();
  }

  private getClient(): MongoClient {
    this.client ??= new MongoClient(this.uri, {
      serverSelectionTimeoutMS: this.timeoutMs,
      connectTimeoutMS: this.timeoutMs,
      maxPoolSize: 1,
    });
    return this.client;
  }
}
