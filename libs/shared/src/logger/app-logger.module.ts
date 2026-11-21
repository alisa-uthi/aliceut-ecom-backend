import { Global, Module, type DynamicModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';

import { logConfig, type LogConfig } from './log.config';
import { LoggingInterceptor } from './logging.interceptor';
import { buildPinoHttpOptions } from './pino-options';

/**
 * Global logging module (observability.md 2; coding standards 8.2 lists the logger as @Global).
 * `destination` exists so tests can capture output; production writes JSON to stdout.
 */
@Global()
@Module({})
export class AppLoggerModule {
  static forRoot(destination?: DestinationStream): DynamicModule {
    const loggerModule = LoggerModule.forRootAsync({
      imports: [ConfigModule.forFeature(logConfig)],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const log = config.getOrThrow<LogConfig>('log');
        const options = buildPinoHttpOptions({
          service: config.getOrThrow<string>('SERVICE_NAME'),
          level: config.getOrThrow<string>('LOG_LEVEL'),
          sensitiveKeys: new Set(log.sensitiveKeys),
          maxBodyLogBytes: log.maxBodyLogBytes,
          pretty: destination === undefined && config.get<string>('NODE_ENV') === 'development',
        });
        return { pinoHttp: destination ? [options, destination] : options, renameContext: 'module' };
      },
    });
    return {
      module: AppLoggerModule,
      imports: [loggerModule, ConfigModule.forFeature(logConfig)],
      providers: [LoggingInterceptor],
      exports: [LoggingInterceptor],
    };
  }
}
