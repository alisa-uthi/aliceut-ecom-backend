import { Pool } from 'pg';

import type { PingPort } from '../health.types';

/**
 * `SELECT 1` on a dedicated single-connection pool, so a probe never competes with request
 * traffic. The probe timeout is also the client-side `query_timeout` and the server-side
 * `statement_timeout`: a hung server cannot leave a statement running after the health check has
 * already given up on it.
 */
export class PostgresPing implements PingPort {
  private pool: Pool | undefined;

  constructor(
    private readonly connectionString: string,
    private readonly timeoutMs: number,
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
        connectionTimeoutMillis: this.timeoutMs,
        query_timeout: this.timeoutMs,
        statement_timeout: this.timeoutMs,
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
