import { HttpModule, HttpService } from '@nestjs/axios';
import { Module, type DynamicModule, type LoggerService, type OnModuleInit } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { AxiosInstance, AxiosRequestConfig, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { Logger } from 'nestjs-pino';

import { getCorrelationId } from '../logger/correlation-context';
import { CORRELATION_RESPONSE_HEADER } from '../logger/correlation.middleware';
import { buildSanitizer, type Sanitizer } from '../logger/log-sanitizer';
import { logConfig, type LogConfig } from '../logger/log.config';
import { maskUrl } from '../logger/mask-url';

/** A stuck dependency must not hold a request open forever. Override per module with `timeout`. */
export const DEFAULT_OUTGOING_TIMEOUT_MS = 10_000;

export type HttpLoggingOptions = Omit<AxiosRequestConfig, 'timeout'> & { timeout?: number };

type TimedConfig = InternalAxiosRequestConfig & { metadata?: { startedAt: number } };

/**
 * Wires correlation-id forwarding and logging onto an Axios instance (observability.md 2,
 * "Outgoing HTTP"). Separate from the Nest module so it can be tested on a plain Axios instance.
 *
 * - Every outbound call carries `X-Correlation-ID` read from the AsyncLocalStorage context. With
 *   no context (a call outside a request, consumer message or job) nothing is injected: scheduled
 *   work generates its own id by running inside `runWithCorrelation`, so an uncontexted call is a
 *   defect worth seeing, not one to hide behind a freshly minted id.
 * - Request, response and failure are logged as one object with `direction: 'outgoing'`. The pino
 *   mixin adds `correlationId`, so it is not repeated. Failure detail sits under `context`.
 * - Bodies go through the shared sanitiser. Headers are never logged, so Authorization and
 *   cookies cannot reach the log.
 * - Nothing here can throw, and the interceptors never change a call's result or error.
 */
export function attachHttpLogging(
  axios: AxiosInstance,
  logger: LoggerService,
  sanitize: Sanitizer,
  sensitiveKeys: ReadonlySet<string>,
): void {
  axios.interceptors.request.use((config: TimedConfig) => {
    try {
      const correlationId = getCorrelationId();
      if (correlationId !== undefined) {
        config.headers.set(CORRELATION_RESPONSE_HEADER, correlationId);
      }
      config.metadata = { startedAt: Date.now() };
      logger.log({
        message: 'Outgoing request',
        direction: 'outgoing',
        method: config.method?.toUpperCase(),
        url: describeUrl(config, sensitiveKeys),
        body: bodyForLog(sanitize, config.data),
      });
    } catch {
      // The log and the header are best effort; the call itself proceeds untouched.
    }
    return config;
  });

  axios.interceptors.response.use(
    (response: AxiosResponse) => {
      try {
        logger.log({
          message: 'Outgoing response',
          direction: 'outgoing',
          method: response.config.method?.toUpperCase(),
          url: describeUrl(response.config, sensitiveKeys),
          status: response.status,
          durationMs: durationOf(response.config),
          body: bodyForLog(sanitize, response.data),
        });
      } catch {
        // Best effort.
      }
      return response;
    },
    (error: unknown) => {
      try {
        const e = error as {
          config?: TimedConfig;
          response?: { status?: number; data?: unknown };
          code?: string;
          message?: string;
        };
        logger.error({
          message: 'Outgoing request failed',
          direction: 'outgoing',
          method: e.config?.method?.toUpperCase(),
          url: e.config ? describeUrl(e.config, sensitiveKeys) : undefined,
          status: e.response?.status,
          durationMs: e.config ? durationOf(e.config) : undefined,
          context: { error: e.message, code: e.code },
          requestBody: bodyForLog(sanitize, e.config?.data),
          responseBody: bodyForLog(sanitize, e.response?.data),
        });
      } catch {
        // Best effort.
      }
      // The original error, untouched: callers keep their own handling. Throwing from a rejected
      // handler rejects the call with exactly this object, never a wrapper.
      throw error;
    },
  );
}

/**
 * Axios hands interceptors a request body that is already serialised to a JSON string once the
 * request has gone out (the failure path sees it that way). A string has no keys for the sanitiser
 * to mask, so parse it first; anything that is not JSON is passed on as it is.
 */
function bodyForLog(sanitize: Sanitizer, body: unknown): unknown {
  if (typeof body === 'string' && body.length > 0 && (body.startsWith('{') || body.startsWith('['))) {
    try {
      return sanitize(JSON.parse(body) as unknown);
    } catch {
      return sanitize(body);
    }
  }
  return sanitize(body);
}

function durationOf(config: TimedConfig): number | undefined {
  const startedAt = config.metadata?.startedAt;
  return startedAt === undefined ? undefined : Date.now() - startedAt;
}

/** The URL as called (base joined to the path, params appended) with sensitive query values masked. */
function describeUrl(config: InternalAxiosRequestConfig, sensitiveKeys: ReadonlySet<string>): string | undefined {
  const path = config.url ?? '';
  const absolute = /^https?:\/\//i.test(path) || config.baseURL === undefined;
  const joined = absolute ? path : `${config.baseURL?.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
  return maskUrl(withParams(joined, config.params), sensitiveKeys);
}

function withParams(url: string, params: unknown): string {
  if (typeof params !== 'object' || params === null) {
    return url;
  }
  const query = Object.entries(params as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(typeof v === 'object' ? JSON.stringify(v) : String(v as string | number | boolean))}`)
    .join('&');
  return query.length === 0 ? url : `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

/**
 * Drop-in replacement for `HttpModule` (observability.md 2): a feature module imports
 * `HttpLoggingModule.register({ ... })` instead of `HttpModule` and injects the usual
 * `HttpService`. Options are Axios request defaults; `timeout` defaults to 10 s.
 */
@Module({})
export class HttpLoggingModule implements OnModuleInit {
  constructor(
    private readonly http: HttpService,
    private readonly logger: Logger,
    config: ConfigService,
  ) {
    const log = config.getOrThrow<LogConfig>('log');
    this.sensitiveKeys = new Set(log.sensitiveKeys);
    this.sanitize = buildSanitizer(this.sensitiveKeys, log.maxBodyLogBytes);
  }

  private readonly sensitiveKeys: ReadonlySet<string>;
  private readonly sanitize: Sanitizer;

  static register(options: HttpLoggingOptions = {}): DynamicModule {
    return {
      module: HttpLoggingModule,
      imports: [
        ConfigModule.forFeature(logConfig),
        HttpModule.register({ ...options, timeout: options.timeout ?? DEFAULT_OUTGOING_TIMEOUT_MS }),
      ],
      exports: [HttpModule],
    };
  }

  onModuleInit(): void {
    attachHttpLogging(this.http.axiosRef, this.logger, this.sanitize, this.sensitiveKeys);
  }
}
