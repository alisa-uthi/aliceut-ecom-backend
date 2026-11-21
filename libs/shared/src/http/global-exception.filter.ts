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
  sanitize?: Sanitizer;
  now?: () => number;
}

/**
 * Single place errors become responses (coding standards 5.2, api-conventions error shape,
 * ADR-0030). Never returns a stack trace, SQL text or an AppError's `context`.
 *
 * Every 5xx is logged for the operator, and the client always gets a generic message with the
 * real HTTP status. A repeating 5xx logs its stack once per minute per signature so a failing
 * dependency cannot flood the log with identical stacks.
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
    this.sanitize = options.sanitize ?? buildSanitizer(new Set(DEFAULT_SENSITIVE_KEYS), DEFAULT_MAX_BODY_BYTES);
    this.now = options.now ?? Date.now;
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toEnvelope(exception);
    response.status(status).json(body);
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
      this.logServerError('AppError', exception, { code: exception.code, detail: exception.context });
      return {
        status: body.statusCode,
        body: { statusCode: body.statusCode, error: exception.code, message: body.message },
      };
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
