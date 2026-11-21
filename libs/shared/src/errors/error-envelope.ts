import { HttpStatus } from '@nestjs/common';

import { AppError } from './app-error';
import { statusForAppErrorCode } from './app-error-status-map';

/** One validation failure (US-P-09): the offending field path and a human message. */
export interface FieldError {
  field: string;
  message: string;
}

/**
 * The standard error shape (api-conventions "Standard Error Shape", ADR-0030). `error` is always
 * an upper-snake code: a status name for framework errors, the AppError's own code otherwise.
 */
export interface ErrorEnvelope {
  statusCode: number;
  error: string;
  message: string;
  /** Present only on 400 validation failures. */
  errors?: FieldError[];
  /** Present only on a 503 that carries a public report (the health probe). */
  data?: unknown;
}

export const INTERNAL_ERROR_MESSAGE = 'An unexpected error occurred.';
export const INTERNAL_ERROR_CODE = 'INTERNAL_SERVER_ERROR';

const STATUS_CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE',
  429: 'TOO_MANY_REQUESTS',
  500: INTERNAL_ERROR_CODE,
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
};

/** Upper-snake status name for an HTTP status (ADR-0030). Unlisted statuses become `HTTP_<n>`. */
export function statusErrorCode(status: number): string {
  return STATUS_CODES[status] ?? (status >= 500 ? INTERNAL_ERROR_CODE : `HTTP_${status}`);
}

/** Human reason phrase used as the generic `message` for a framework error. */
const REASON_PHRASES: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

export function httpPhrase(status: number): string {
  return REASON_PHRASES[status] ?? (status >= 500 ? 'Internal Server Error' : 'Error');
}

export function buildAppErrorEnvelope(error: AppError): ErrorEnvelope {
  const status = statusForAppErrorCode(error.code);
  return {
    statusCode: status,
    error: error.code,
    // Safe: every AppError message is caller-facing by construction; context is never returned.
    message: error.message,
  };
}

export function buildInternalErrorEnvelope(): ErrorEnvelope {
  return {
    statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
    error: INTERNAL_ERROR_CODE,
    message: INTERNAL_ERROR_MESSAGE,
  };
}
