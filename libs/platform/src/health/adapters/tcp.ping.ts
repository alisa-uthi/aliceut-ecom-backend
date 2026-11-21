import { connect } from 'node:net';

import type { PingPort } from '../health.types';

/** TCP connect to host:port, closed immediately (SMTP: Mailpit accepts plaintext). */
export class TcpPing implements PingPort {
  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  ping(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      const onAbort = (): void => finish(new Error('aborted'));
      const finish = (error?: Error): void => {
        signal.removeEventListener('abort', onAbort);
        socket.destroy();
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      socket.once('connect', () => finish());
      socket.once('error', (error) => finish(error));
    });
  }
}
