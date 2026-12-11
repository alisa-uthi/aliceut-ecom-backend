/** Thrown by acquire() when the wait queue is already full. */
export class SemaphoreQueueFullError extends Error {
  constructor() {
    super('semaphore wait queue is full');
    this.name = 'SemaphoreQueueFullError';
  }
}

/**
 * A counting semaphore with a bounded FIFO wait queue. It bounds how many password hashes run at once (each holds 64 MiB)
 * and how many callers may wait for a turn; beyond that the caller is told immediately instead of piling up memory.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly permits: number,
    private readonly maxQueue: number,
  ) {
    if (!Number.isInteger(permits) || permits < 1 || !Number.isInteger(maxQueue) || maxQueue < 0) {
      throw new Error('Semaphore needs permits >= 1 and maxQueue >= 0');
    }
  }

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  /** Runs `task` once a permit is free. Rejects with SemaphoreQueueFullError, without running it, when the queue is full. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.permits) {
      if (this.waiters.length >= this.maxQueue) {
        throw new SemaphoreQueueFullError();
      }
      // The permit is handed over directly by release(), so `active` never dips and no waiter can be overtaken.
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next === undefined) {
        this.active -= 1;
      } else {
        next();
      }
    }
  }
}
