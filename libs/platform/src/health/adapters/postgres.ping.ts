import { Pool } from 'pg';

import type { PingPort } from '../health.types';

/** `SELECT 1` on a dedicated single-connection pool, so a probe never competes with request traffic. */
export class PostgresPing implements PingPort {
  private pool: Pool | undefined;

  constructor(
    private readonly connectionString: string,
    private readonly connectionTimeoutMs: number,
  ) {}

  async ping(): Promise<void> {
    await this.getPool().query('SELECT 1');
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    await pool?.end();
  }

  private getPool(): Pool {
    if (!this.pool) {
      const pool = new Pool({
        connectionString: this.connectionString,
        max: 1,
        connectionTimeoutMillis: this.connectionTimeoutMs,
        idleTimeoutMillis: 30_000,
        allowExitOnIdle: true,
      });
      // An idle-client error must not become an unhandled 'error' event.
      pool.on('error', () => undefined);
      this.pool = pool;
    }
    return this.pool;
  }
}
