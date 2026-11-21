import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter, type LoggerService } from '@nestjs/common';
import type { Response } from 'express';

import {
  AppError,
  buildAppErrorEnvelope,
  buildInternalErrorEnvelope,
  httpPhrase,
  type ErrorEnvelope,
} from '@lib/shared';

const SERVER_ERROR_FLOOR = 500;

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

/**
 * Single place errors become responses (coding standards 5.2, api-conventions error shape).
 * Never returns a stack trace, SQL text or an AppError's `context`; unknown errors are logged in
 * full and surface as a generic 500.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: LoggerService) {}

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
      const body = buildAppErrorEnvelope(exception);
      if (body.statusCode >= SERVER_ERROR_FLOOR) {
        // The operator needs the diagnosis; the client never sees `context`.
        this.logger.error(
          { code: exception.code, message: exception.message, context: exception.context, stack: exception.stack },
          'GlobalExceptionFilter',
        );
      }
      return { status: body.statusCode, body };
    }

    const clientStatus = clientStatusOf(exception);
    if (clientStatus !== undefined) {
      return {
        status: clientStatus,
        body: { statusCode: clientStatus, error: httpPhrase(clientStatus), message: httpPhrase(clientStatus) },
      };
    }

    this.logger.error(
      exception instanceof Error
        ? { name: exception.name, message: exception.message, stack: exception.stack }
        : { thrown: String(exception) },
      'GlobalExceptionFilter',
    );
    const body = buildInternalErrorEnvelope();
    return { status: body.statusCode, body };
  }

  private fromHttpException(exception: HttpException): { status: number; body: ErrorEnvelope } {
    const status = exception.getStatus();
    const raw = exception.getResponse();

    if (isRecord(raw) && typeof raw['statusCode'] === 'number' && typeof raw['message'] === 'string') {
      // Already an envelope (our validation factory) or Nest's {statusCode,message,error}.
      const body: ErrorEnvelope = {
        statusCode: raw['statusCode'],
        error: typeof raw['error'] === 'string' ? raw['error'] : httpPhrase(status),
        message: raw['message'],
      };
      if (Array.isArray(raw['errors'])) {
        body.errors = raw['errors'] as ErrorEnvelope['errors'] & unknown[];
      }
      return { status, body };
    }

    if (status >= SERVER_ERROR_FLOOR) {
      this.logger.error({ message: exception.message, stack: exception.stack }, 'GlobalExceptionFilter');
      const message = typeof raw === 'string' ? raw : httpPhrase(status);
      return { status, body: { statusCode: status, error: httpPhrase(status), message } };
    }

    const message = typeof raw === 'string' ? raw : exception.message;
    return { status, body: { statusCode: status, error: httpPhrase(status), message } };
  }
}
