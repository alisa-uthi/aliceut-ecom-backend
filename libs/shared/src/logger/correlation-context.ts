import { AsyncLocalStorage } from 'node:async_hooks';

export interface CorrelationStore {
  correlationId: string;
  userId?: string | undefined;
}

/**
 * Carries the correlation id through HTTP requests, consumers and scheduled jobs so every log
 * line, outbound call and outbox row written in that context can read it (observability.md 4).
 */
export const correlationStorage = new AsyncLocalStorage<CorrelationStore>();

export function getCorrelationId(): string | undefined {
  return correlationStorage.getStore()?.correlationId;
}

export function setCurrentUserId(userId: string): void {
  const store = correlationStorage.getStore();
  if (store) {
    store.userId = userId;
  }
}

/** Run a non-HTTP unit of work (consumer message, scheduled job) inside a correlation context. */
export function runWithCorrelation<T>(correlationId: string, fn: () => T): T {
  return correlationStorage.run({ correlationId }, fn);
}
