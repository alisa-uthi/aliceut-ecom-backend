import { AppError } from './app-error';

/** Cross-cutting errors. Module-specific errors live in `libs/<module>/src/domain/errors/`. */

export class NotFoundError extends AppError {
  readonly code = 'NOT_FOUND';
}

export class UnauthorizedError extends AppError {
  readonly code = 'UNAUTHORIZED';
}

export class ForbiddenError extends AppError {
  readonly code = 'FORBIDDEN';
}

export class ForbiddenOperationError extends AppError {
  readonly code = 'FORBIDDEN_OPERATION';
}

export class ConflictError extends AppError {
  readonly code = 'CONFLICT';
}

export class UnprocessableError extends AppError {
  readonly code = 'UNPROCESSABLE';
}

/** A malformed, tampered or wrong-scope pagination cursor is a 400, never "first page". */
export class InvalidCursorError extends AppError {
  readonly code = 'INVALID_CURSOR';

  constructor(context?: Record<string, unknown>) {
    super('The pagination cursor is invalid.', context);
  }
}

export class EmailNotVerifiedError extends AppError {
  readonly code = 'EMAIL_NOT_VERIFIED';

  constructor() {
    super('Email address must be verified to perform this action.');
  }
}

export class SellerNotApprovedError extends AppError {
  readonly code = 'SELLER_NOT_APPROVED';

  constructor() {
    super('Seller account is not approved.');
  }
}

export class SellerSuspendedError extends AppError {
  readonly code = 'SELLER_SUSPENDED';

  constructor() {
    super('Seller account is suspended.');
  }
}

/**
 * A required dependency is down (health probe, api-design/health.md). `data` is the one public
 * payload an AppError may carry: the exception filter returns it under `data` on the 503 body,
 * so it must never hold anything an operator would not publish. `context` stays private.
 */
export class ServiceUnavailableError extends AppError {
  readonly code = 'SERVICE_UNAVAILABLE';

  constructor(
    message = 'One or more required dependencies are unavailable',
    readonly data?: unknown,
    context?: Record<string, unknown>,
  ) {
    super(message, context);
  }
}
