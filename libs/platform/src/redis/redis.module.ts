import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const REDIS_CLIENT = Symbol('RedisClient');

const RETRY_STEP_MS = 200;
const RETRY_CAP_MS = 2000;
const COMMAND_TIMEOUT_MS = 2000;

/**
 * One shared ioredis client per process, configured by REDIS_URL or REDIS_HOST (+ REDIS_PORT) like the health probe.
 * Lazy: nothing connects until the first command, so a process that never reaches Redis (a public-only request mix, a
 * spec) boots without it. A command that cannot complete fails within COMMAND_TIMEOUT_MS instead of queueing forever,
 * which is what lets the revocation check and the login throttle fail closed rather than hang.
 */
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): Redis => {
        const logger = new Logger('Redis');
        const options = {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          commandTimeout: COMMAND_TIMEOUT_MS,
          retryStrategy: (times: number): number => Math.min(times * RETRY_STEP_MS, RETRY_CAP_MS),
        };
        const url = config.get<string>('REDIS_URL');
        const client =
          url !== undefined && url !== ''
            ? new Redis(url, options)
            : new Redis({ ...options, host: config.get<string>('REDIS_HOST') ?? 'localhost', port: config.get<number>('REDIS_PORT') ?? 6379 });
        // Never log the error object: a connection error can carry the URL, and the URL can carry a password.
        client.on('error', (error: Error) => logger.warn(`Redis error: ${error.name}`));
        return client;
      },
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly client: Redis) {}

  onApplicationShutdown(): void {
    this.client.disconnect();
  }
}
