import { HttpStatus } from '@nestjs/common';

import { AppError } from './app-error';
import { statusForAppErrorCode } from './app-error-status-map';

/** One validation failure (US-P-09): the offending field path and a human message. */
export interface FieldError {
  field: string;
  message: string;
}

/** The standard error shape (api-conventions "Standard Error Shape"). */
export interface ErrorEnvelope {
  statusCode: number;
  error: string;
  message: string;
  /** Present only on 400 validation failures. */
  errors?: FieldError[];
}

export const INTERNAL_ERROR_MESSAGE = 'An unexpected error occurred.';

const HTTP_PHRASES: Readonly<Record<number, string>> = {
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
  return HTTP_PHRASES[status] ?? (status >= 500 ? 'Internal Server Error' : 'Error');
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
    error: 'INTERNAL_SERVER_ERROR',
    message: INTERNAL_ERROR_MESSAGE,
  };
}
