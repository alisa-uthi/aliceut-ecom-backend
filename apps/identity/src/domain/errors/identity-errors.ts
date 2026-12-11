import { AppError } from '@lib/shared';

/** The password was correct but the account is SUSPENDED or BANNED (api-design/auth.md login). */
export class AccountSuspendedError extends AppError {
  readonly code = 'ACCOUNT_SUSPENDED';

  constructor(userId: string, status: string) {
    super('Account suspended', { userId, status });
  }
}

/** The password was correct but the account does not hold the role the portal requires (403, never 401). */
export class PortalMismatchError extends AppError {
  readonly code = 'PORTAL_MISMATCH';

  constructor(userId: string, portal: string) {
    super('This account cannot sign in from this portal.', { userId, portal });
  }
}
