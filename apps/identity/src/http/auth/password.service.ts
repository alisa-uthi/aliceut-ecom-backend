import { randomBytes } from 'node:crypto';

import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';

import { ServiceBusyError } from '@lib/shared';

import { BUSY_RETRY_AFTER_SECONDS, IDENTITY_OPTIONS, type IdentityOptions } from '../../config/identity.options';
import { Semaphore, SemaphoreQueueFullError } from '../../domain/semaphore';

/**
 * argon2id (auth-jwt-design 7): 64 MiB, 3 passes, 4 lanes. `@node-rs/argon2` ships prebuilt binaries and has no install
 * script, so it works in the runtime image (`npm ci --omit=dev --ignore-scripts`); the `argon2` package does not.
 * Algorithm 2 is argon2id (the const enum is not usable under isolatedModules).
 */
export const ARGON2ID = 2;
export const ARGON2_PARAMS = { algorithm: ARGON2ID, memoryCost: 65536, timeCost: 3, parallelism: 4 } as const;

/**
 * Memory sizing: every running hash holds 64 MiB and runs on the libuv thread pool (4 lanes each), so peak memory is
 * AUTH_HASH_CONCURRENCY x 64 MiB on top of the process baseline, and the pool must be larger than the concurrency
 * (UV_THREADPOOL_SIZE=16 in the image). At the default of 2 that is 128 MiB. The API container's memory limit must cover it.
 * Callers beyond the concurrency wait in a bounded queue; when the queue is full they get 503 + Retry-After at once, so an
 * attacker cannot turn a login flood into unbounded queued memory or a stalled event loop.
 */
@Injectable()
export class PasswordService implements OnModuleInit {
  private dummyHash: Promise<string> | undefined;
  private readonly slots: Semaphore;
  /** Registration hashing: its own lane, so a flood of registrations queues here and never in front of a login. */
  private readonly registerSlots: Semaphore;
  /** Reset and change hashing: its own lane, so a registration flood cannot 503 a reset and a reset flood cannot 503 a registration. */
  private readonly recoverySlots: Semaphore;

  constructor(@Inject(IDENTITY_OPTIONS) options: IdentityOptions) {
    this.slots = new Semaphore(options.hashConcurrency, options.hashQueueLimit);
    this.registerSlots = new Semaphore(options.registerHashConcurrency ?? 1, options.registerHashQueueLimit ?? 8);
    this.recoverySlots = new Semaphore(options.recoveryHashConcurrency ?? 1, options.recoveryHashQueueLimit ?? 8);
  }

  /** Computed at boot so the first unknown-email login does not pay (and reveal) the cost of creating it. */
  async onModuleInit(): Promise<void> {
    await this.getDummyHash();
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= hash(randomBytes(24).toString('hex'), ARGON2_PARAMS);
    return this.dummyHash;
  }

  /** Runs one hash or verify under the semaphore. A full queue is a 503 with Retry-After, never an unbounded wait. */
  private async bounded<T>(task: () => Promise<T>, lane: Semaphore = this.slots): Promise<T> {
    try {
      return await lane.run(task);
    } catch (error) {
      if (error instanceof SemaphoreQueueFullError) {
        throw new ServiceBusyError(BUSY_RETRY_AFTER_SECONDS);
      }
      throw error;
    }
  }

  /** Registration lane: at most AUTH_REGISTER_HASH_CONCURRENCY at once (default 1), a small queue, then 503 + Retry-After. */
  hash(password: string): Promise<string> {
    return this.bounded(() => hash(password, ARGON2_PARAMS), this.registerSlots);
  }

  /** Recovery lane (reset-password, change-password): AUTH_RECOVERY_HASH_CONCURRENCY at once (default 1), a small queue, then 503 + Retry-After. */
  hashForRecovery(password: string): Promise<string> {
    return this.bounded(() => hash(password, ARGON2_PARAMS), this.recoverySlots);
  }

  /**
   * Verifies against the stored hash. With no usable hash (unknown email, or an OAuth-only account with a NULL hash) it
   * still runs a full verification against a throwaway hash of identical cost, so the response time does not separate
   * "no such account" from "wrong password". Always false in that case. A malformed stored hash is also false, not a 500.
   */
  async verify(storedHash: string | null, password: string): Promise<boolean> {
    return this.bounded(async () => {
      if (storedHash === null) {
        await verify(await this.getDummyHash(), password).catch(() => false);
        return false;
      }
      try {
        return await verify(storedHash, password);
      } catch {
        await verify(await this.getDummyHash(), password).catch(() => false);
        return false;
      }
    });
  }
}
