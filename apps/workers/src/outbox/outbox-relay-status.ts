import { Injectable } from '@nestjs/common';

export interface OutboxRelayStatusSnapshot {
  /** The polling loop is alive (started and not stopped). */
  running: boolean;
  /**
   * This process held the single-publisher advisory lock on its last pass. At the V1 replica
   * count of 1, false means the relay is not draining (api-design/health.md, "Relay lock").
   */
  lockHeld: boolean;
  lastPassAt: string | null;
  lastPassPublished: number;
  consecutivePassFailures: number;
  /** Message of the most recent failure of a whole pass; per-row errors are logged, not kept here. */
  lastError: string | null;
}

/**
 * In-process relay state. libs/shared has no health registry on main yet, so this is the simple
 * status provider the workers health endpoint (api-design/health.md `outboxRelay`) will read when
 * that check lands: `snapshot()` is the in-process half, `IOutboxRelayStore.backlog()` the
 * Postgres half (`pendingCount`, `oldestPendingAgeMs`).
 */
@Injectable()
export class OutboxRelayStatus {
  private state: OutboxRelayStatusSnapshot = {
    running: false,
    lockHeld: false,
    lastPassAt: null,
    lastPassPublished: 0,
    consecutivePassFailures: 0,
    lastError: null,
  };

  snapshot(): OutboxRelayStatusSnapshot {
    return { ...this.state };
  }

  started(): void {
    this.state = { ...this.state, running: true };
  }

  stopped(): void {
    this.state = { ...this.state, running: false, lockHeld: false };
  }

  passCompleted(lockHeld: boolean, published: number, now: Date): void {
    this.state = {
      ...this.state,
      lockHeld,
      lastPassAt: now.toISOString(),
      lastPassPublished: published,
      consecutivePassFailures: 0,
      lastError: null,
    };
  }

  passFailed(error: unknown, now: Date): void {
    this.state = {
      ...this.state,
      lockHeld: false,
      lastPassAt: now.toISOString(),
      consecutivePassFailures: this.state.consecutivePassFailures + 1,
      lastError: error instanceof Error ? error.message : String(error),
    };
  }
}
