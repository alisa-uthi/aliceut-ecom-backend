import { ServiceBusyError } from '@lib/shared';

import { PasswordService } from './password.service';
import type { IdentityOptions } from '../../config/identity.options';

const OPTIONS = { hashConcurrency: 2, hashQueueLimit: 32 } as IdentityOptions;
const SMALL = { hashConcurrency: 2, hashQueueLimit: 32, registerHashConcurrency: 1, registerHashQueueLimit: 0, recoveryHashConcurrency: 1, recoveryHashQueueLimit: 0 } as IdentityOptions;

jest.setTimeout(60_000);

describe('PasswordService', () => {
  const service = new PasswordService(OPTIONS);

  it('should hash with argon2id at 64 MiB, 3 passes, 4 lanes and verify the right password only', async () => {
    const hash = await service.hash('Correct-Horse-1');

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
    await expect(service.verify(hash, 'Correct-Horse-1')).resolves.toBe(true);
    await expect(service.verify(hash, 'correct-horse-1')).resolves.toBe(false);
  });

  it('should verify a PHC hash produced by the `argon2` package the dev seed uses', async () => {
    const argon2 = await import('argon2');
    const seeded = await argon2.hash('Consumer1234!', { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 });

    await expect(service.verify(seeded, 'Consumer1234!')).resolves.toBe(true);
    await expect(service.verify(seeded, 'Consumer1234')).resolves.toBe(false);
  });

  it('should return false, not throw, for a null hash (unknown email or OAuth-only account)', async () => {
    await expect(service.verify(null, 'anything')).resolves.toBe(false);
  });

  it('should return false, not throw, for a malformed stored hash', async () => {
    await expect(service.verify('$fake$8', 'anything')).resolves.toBe(false);
    await expect(service.verify('not a hash', 'anything')).resolves.toBe(false);
  });

  it('should spend comparable time on an unknown account and on a wrong password', async () => {
    const hash = await service.hash('Correct-Horse-1');
    await service.onModuleInit();
    const time = async (run: () => Promise<boolean>): Promise<number> => {
      const start = process.hrtime.bigint();
      await run();
      return Number(process.hrtime.bigint() - start) / 1e6;
    };

    const wrong = await time(() => service.verify(hash, 'nope'));
    const unknown = await time(() => service.verify(null, 'nope'));

    // Both run one full 64 MiB verification; a skipped hash would be orders of magnitude faster.
    expect(unknown).toBeGreaterThan(wrong * 0.25);
  });

  it('should answer 503 busy (with a Retry-After) once the wait queue is full, without hashing', async () => {
    const small = new PasswordService({ hashConcurrency: 1, hashQueueLimit: 1 } as IdentityOptions);
    const hash = await small.hash('Correct-Horse-1');

    // One running, one queued, the third finds the queue full.
    const running = small.verify(hash, 'a');
    const queued = small.verify(hash, 'b');
    const overflow = await small.verify(hash, 'c').catch((e: unknown) => e);

    expect(overflow).toBeInstanceOf(ServiceBusyError);
    expect((overflow as ServiceBusyError).retryAfterSeconds).toBeGreaterThan(0);
    await Promise.all([running, queued]);
  });

  describe('separate registration lane', () => {
    const LANES = { hashConcurrency: 2, hashQueueLimit: 32, registerHashConcurrency: 1, registerHashQueueLimit: 1 } as IdentityOptions;

    it('should answer 503 busy on a full REGISTRATION queue (1 running, 1 queued, the third refused) with a Retry-After', async () => {
      const service = new PasswordService(LANES);

      const first = service.hash('Passw0rd-one');
      const second = service.hash('Passw0rd-two');
      const overflow = await service.hash('Passw0rd-three').catch((e: unknown) => e);

      expect(overflow).toBeInstanceOf(ServiceBusyError);
      expect((overflow as ServiceBusyError).retryAfterSeconds).toBeGreaterThan(0);
      await Promise.all([first, second]);
    });

    it('should NOT delay a login verification behind a saturated registration lane', async () => {
      const service = new PasswordService(LANES);
      const stored = await service.hash('Correct-Horse-1');
      const flood = [service.hash('Passw0rd-a'), service.hash('Passw0rd-b')];
      const overflow = await service.hash('Passw0rd-c').catch((e: unknown) => e);
      expect(overflow).toBeInstanceOf(ServiceBusyError);

      // Registration lane is full; a login verify still gets a login slot and succeeds (it is not refused as busy).
      await expect(service.verify(stored, 'Correct-Horse-1')).resolves.toBe(true);
      await Promise.all(flood);
    });

    it('should not let a login flood starve registration either (independent lanes)', async () => {
      const service = new PasswordService({ ...LANES, hashConcurrency: 1, hashQueueLimit: 0 });
      const stored = await service.hash('Correct-Horse-1');
      const loginRunning = service.verify(stored, 'x');
      const loginRefused = await service.verify(stored, 'y').catch((e: unknown) => e);

      expect(loginRefused).toBeInstanceOf(ServiceBusyError);
      await expect(service.hash('Passw0rd-reg')).resolves.toMatch(/^\$argon2id\$/);
      await loginRunning;
    });
  });

  it('should keep the registration lane and the recovery lane apart: a busy one never 503s the other', async () => {
    const lanes = new PasswordService(SMALL);
    const busy = lanes.hash('Registration-Pass1');

    await expect(lanes.hashForRecovery('Recovery-Pass1')).resolves.toMatch(/^\$argon2id\$/);
    await busy;
    const recovery = lanes.hashForRecovery('Recovery-Pass2');
    await expect(lanes.hashForRecovery('Recovery-Pass3')).rejects.toBeInstanceOf(ServiceBusyError);
    await expect(lanes.hash('Registration-Pass2')).resolves.toMatch(/^\$argon2id\$/);
    await recovery;
  });
});
