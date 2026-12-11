import {
  ConflictError,
  EmailNotVerifiedError,
  ForbiddenError,
  ForbiddenOperationError,
  InvalidCursorError,
  NotFoundError,
  SellerNotApprovedError,
  SellerSuspendedError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UnauthorizedError,
  UnprocessableError,
} from './shared-errors';

/** Test support, deliberately not exported from the production barrel. */
export const SHARED_APP_ERROR_CLASSES = [
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
  ForbiddenOperationError,
  ConflictError,
  UnprocessableError,
  InvalidCursorError,
  EmailNotVerifiedError,
  SellerNotApprovedError,
  SellerSuspendedError,
  ServiceUnavailableError,
  TooManyRequestsError,
] as const;
