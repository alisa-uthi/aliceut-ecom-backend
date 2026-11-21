import { BadRequestException, ValidationPipe, type ValidationPipeOptions } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

import type { ErrorEnvelope, FieldError } from '../errors/error-envelope';

export const VALIDATION_FAILED_MESSAGE = 'Validation failed';

/** Flatten class-validator's nested tree to `{ field, message }` pairs (US-P-09). */
export function flattenValidationErrors(errors: readonly ValidationError[], parentPath = ''): FieldError[] {
  const out: FieldError[] = [];
  for (const err of errors) {
    const field = parentPath ? `${parentPath}.${err.property}` : err.property;
    for (const message of Object.values(err.constraints ?? {})) {
      out.push({ field, message });
    }
    if (err.children?.length) {
      out.push(...flattenValidationErrors(err.children, field));
    }
  }
  return out;
}

/** Builds a 400 whose body is already the standard error envelope with `errors[]`. */
export function validationExceptionFactory(errors: ValidationError[]): BadRequestException {
  const body: ErrorEnvelope = {
    statusCode: 400,
    error: 'Bad Request',
    message: VALIDATION_FAILED_MESSAGE,
    errors: flattenValidationErrors(errors),
  };
  return new BadRequestException(body);
}

/** The one global pipe configuration (coding standards 4.1). Never re-register per controller. */
export const GLOBAL_VALIDATION_PIPE_OPTIONS: ValidationPipeOptions = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: false },
  exceptionFactory: validationExceptionFactory,
};

export function createGlobalValidationPipe(): ValidationPipe {
  return new ValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS);
}
