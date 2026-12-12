import { Inject, Injectable, Logger } from '@nestjs/common';

import { MetricsRegistry } from '@lib/platform';
import { TOKEN_REVOKER, type TokenRevoker } from '@lib/shared';

import { IDENTITY_OPTIONS, REVOCATION_BUMP_ATTEMPTS, type IdentityOptions } from '../../config/identity.options';

export const REVOCATION_BUMP_FAILURES_METRIC = 'aliceut_auth_revocation_bump_failures_total';

/**
 * Writes `auth:revoke_before:{userId}` after the sessions were already revoked in Postgres. Retried 3 times with a short
 * backoff; if every attempt fails the 401 or 200 that was already decided is still returned, the failure is counted
 * (metric name only, no ids, no tokens) and logged by user id, and access tokens in flight live out their remaining
 * lifetime (at most 15 minutes). Follow-up, not built: a durable marker (a table row the guard can fall back to) so the
 * bump survives a Redis outage.
 */
@Injectable()
export class RevocationBumper {
  private readonly logger = new Logger(RevocationBumper.name);
  private readonly failures: { inc: () => void };

  constructor(
    @Inject(TOKEN_REVOKER) private readonly revoker: TokenRevoker,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
    metrics: MetricsRegistry,
  ) {
    this.failures = metrics.counter({ name: REVOCATION_BUMP_FAILURES_METRIC, help: 'auth:revoke_before writes that failed after every retry' });
  }

  /** Never throws. Returns whether the bump was written. */
  async bump(userId: string, retry: { attempts: number; delayMs: number } = { attempts: REVOCATION_BUMP_ATTEMPTS, delayMs: this.options.revocationRetryDelayMs }): Promise<boolean> {
    for (let attempt = 1; attempt <= retry.attempts; attempt += 1) {
      try {
        await this.revoker.revokeBefore(userId);
        return true;
      } catch (error) {
        if (attempt < retry.attempts) {
          await new Promise((resolve) => setTimeout(resolve, retry.delayMs * attempt));
        } else {
          this.failures.inc();
          this.logger.error(`auth:revoke_before write failed after ${String(retry.attempts)} attempts for user ${userId}: ${error instanceof Error ? error.name : 'unknown error'}`);
        }
      }
    }
    return false;
  }
}
