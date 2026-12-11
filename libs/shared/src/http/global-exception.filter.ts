import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter, type LoggerService } from '@nestjs/common';
import type { Response } from 'express';

import { AppError } from '../errors/app-error';
import { isMappedAppErrorCode } from '../errors/app-error-status-map';
import {
  buildAppErrorEnvelope,
  buildInternalErrorEnvelope,
  httpPhrase,
  statusErrorCode,
  type ErrorEnvelope,
  type FieldError,
} from '../errors/error-envelope';
import { ServiceUnavailableError } from '../errors/shared-errors';
import { buildSanitizer, DEFAULT_MAX_BODY_BYTES, DEFAULT_SENSITIVE_KEYS, type Sanitizer } from '../logger/log-sanitizer';

const SERVER_ERROR_FLOOR = 500;
const STACK_LOG_WINDOW_MS = 60_000;
const STACK_SIGNATURE_LIMIT = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** body-parser and friends throw http-errors (status 4xx, not a Nest HttpException). */
function clientStatusOf(exception: unknown): number | undefined {
  if (!isRecord(exception)) {
    return undefined;
  }
  const status = exception['status'] ?? exception['statusCode'];
  return typeof status === 'number' && status >= 400 && status < SERVER_ERROR_FLOOR ? status : undefined;
}

export interface GlobalExceptionFilterOptions {
  /** Defaults to the project's default sensitive keys and body size. */
  sensitiveKeys?: ReadonlySet<string>;
  maxBodyLogBytes?: number;
  now?: () => number;
}

/**
 * Single place errors become responses (coding standards 5.2, api-conventions error shape,
 * ADR-0030). Never returns a stack trace, SQL text or an AppError's `context`.
 *
 * Logging (ADR-0032): the call itself is ONE pino-http line written when the response finishes;
 * this filter only puts the sanitised error body on res.locals for it. Separately, a 5xx writes
 * "Server error" (level error): the operator diagnosis with the exception and, at most once per
 * minute per signature, its stack, so a failing dependency cannot flood the log. The client always
 * gets the real HTTP status, and a generic message for 5xx.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly sanitize: Sanitizer;
  private readonly now: () => number;
  private readonly lastStackAt = new Map<string, number>();

  constructor(
    private readonly logger: LoggerService,
    options: GlobalExceptionFilterOptions = {},
  ) {
    this.sanitize = buildSanitizer(options.sensitiveKeys ?? new Set(DEFAULT_SENSITIVE_KEYS), options.maxBodyLogBytes ?? DEFAULT_MAX_BODY_BYTES);
    this.now = options.now ?? Date.now;
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toEnvelope(exception);
    this.recordResponseBody(response, body);
    const retryAfter = exception instanceof AppError ? (exception as { retryAfterSeconds?: unknown }).retryAfterSeconds : undefined;
    if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
      response.setHeader('Retry-After', String(Math.ceil(retryAfter)));
    }
    response.status(status).json(body);
  }

  /**
   * Leaves the sanitised error body on res.locals for pino-http, which writes the one
   * "Incoming request failed" line when the response finishes (ADR-0032). It carries no stack and
   * no operator detail: a 5xx diagnosis is the separate error-level "Server error" line. Best
   * effort: logging must never fail or alter the response.
   */
  private recordResponseBody(response: Response, body: ErrorEnvelope): void {
    try {
      response.locals['responseBody'] = this.sanitize(body);
    } catch {
      // Observability is best effort.
    }
  }

  private toEnvelope(exception: unknown): { status: number; body: ErrorEnvelope } {
    if (exception instanceof HttpException) {
      return this.fromHttpException(exception);
    }

    if (exception instanceof AppError) {
      return this.fromAppError(exception);
    }

    const clientStatus = clientStatusOf(exception);
    if (clientStatus !== undefined) {
      return {
        status: clientStatus,
        body: { statusCode: clientStatus, error: statusErrorCode(clientStatus), message: httpPhrase(clientStatus) },
      };
    }

    this.logServerError('Unhandled exception', exception instanceof Error ? exception : undefined, {
      thrown: exception instanceof Error ? undefined : String(exception),
    });
    const body = buildInternalErrorEnvelope();
    return { status: body.statusCode, body };
  }

  private fromAppError(exception: AppError): { status: number; body: ErrorEnvelope } {
    const body = buildAppErrorEnvelope(exception);
    if (!isMappedAppErrorCode(exception.code)) {
      // The 422 fallback is a safety net: an unmapped code is a defect worth seeing.
      this.logger.warn({ message: 'AppError code missing from APP_ERROR_STATUS_MAP', context: { code: exception.code } });
    }
    if (body.statusCode >= SERVER_ERROR_FLOOR) {
      // The operator needs the diagnosis; the client never sees `context` or the real message.
      if (exception instanceof ServiceUnavailableError) {
        // An expected, repeated condition (a down dependency probed every few seconds by a
        // healthcheck): one warn line, never an error-level line per probe.
        this.logUnavailable(exception);
      } else {
        this.logServerError('AppError', exception, { code: exception.code, detail: exception.context });
      }
      const clientBody: ErrorEnvelope = { statusCode: body.statusCode, error: exception.code, message: body.message };
      if (exception instanceof ServiceUnavailableError && exception.data !== undefined) {
        clientBody.data = exception.data;
      }
      return { status: body.statusCode, body: clientBody };
    }
    return { status: body.statusCode, body };
  }

  private fromHttpException(exception: HttpException): { status: number; body: ErrorEnvelope } {
    const status = exception.getStatus();
    const raw = exception.getResponse();

    // 5xx first, whatever shape the body has: an upstream message must not reach the client.
    if (status >= SERVER_ERROR_FLOOR) {
      this.logServerError('HttpException', exception, { status });
      return {
        status,
        body: { statusCode: status, error: statusErrorCode(status), message: httpPhrase(status) },
      };
    }

    if (isRecord(raw) && typeof raw['message'] === 'string') {
      // Already an envelope (our validation factory) or Nest's {statusCode,message,error}.
      const body: ErrorEnvelope = {
        statusCode: status,
        error: statusErrorCode(status),
        message: raw['message'],
      };
      if (Array.isArray(raw['errors'])) {
        body.errors = raw['errors'] as FieldError[];
      }
      return { status, body };
    }

    const message = typeof raw === 'string' ? raw : exception.message;
    return { status, body: { statusCode: status, error: statusErrorCode(status), message } };
  }

  private logUnavailable(exception: ServiceUnavailableError): void {
    try {
      this.logger.warn({ message: 'Service unavailable', context: { code: exception.code, detail: this.sanitize(exception.context ?? {}) } });
    } catch {
      // Logging must never mask the original failure or break the response.
    }
  }

  private logServerError(kind: string, error: Error | undefined, detail: Record<string, unknown>): void {
    const context: Record<string, unknown> = { kind, detail: this.sanitize(detail) };
    if (error) {
      context['name'] = error.name;
      context['errorMessage'] = error.message;
      if (this.shouldLogStack(`${error.name}:${error.message}`)) {
        context['stack'] = error.stack;
      }
    }
    try {
      this.logger.error({ message: 'Server error', context });
    } catch {
      // Logging must never mask the original failure or break the response.
    }
  }

  /** True at most once per signature per window; the map is bounded. */
  private shouldLogStack(signature: string): boolean {
    const now = this.now();
    const last = this.lastStackAt.get(signature);
    if (last !== undefined && now - last < STACK_LOG_WINDOW_MS) {
      return false;
    }
    if (this.lastStackAt.size >= STACK_SIGNATURE_LIMIT) {
      this.lastStackAt.clear();
    }
    this.lastStackAt.set(signature, now);
    return true;
  }
}
