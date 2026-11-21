import Redis, { type RedisOptions } from 'ioredis';

import type { PingPort } from '../health.types';

export interface RedisTarget {
  /** Per-command client timeout: the health probe timeout, so a hung server cannot outlive the probe. */
  commandTimeoutMs?: number | undefined;
  url?: string | undefined;
  host?: string | undefined;
  port?: number | undefined;
}

const RETRY_STEP_MS = 200;
const RETRY_CAP_MS = 2000;

/** `PING` on a lazily created client. A failure is a down report, never a crash. */
export class RedisPing implements PingPort {
  private client: Redis | undefined;

  constructor(private readonly target: RedisTarget) {}

  async ping(): Promise<void> {
    const reply = await this.getClient().ping();
    if (reply !== 'PONG') {
      throw new Error('unexpected PING reply');
    }
  }

  close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    client?.disconnect();
    return Promise.resolve();
  }

  private getClient(): Redis {
    if (!this.client) {
      const options: RedisOptions = {
        maxRetriesPerRequest: 1,
        ...(this.target.commandTimeoutMs === undefined ? {} : { commandTimeout: this.target.commandTimeoutMs }),
        retryStrategy: (times: number): number => Math.min(times * RETRY_STEP_MS, RETRY_CAP_MS),
      };
      const client = this.target.url
        ? new Redis(this.target.url, options)
        : new Redis({ ...options, host: this.target.host ?? 'localhost', port: this.target.port ?? 6379 });
      client.on('error', () => undefined);
      this.client = client;
    }
    return this.client;
  }
}
