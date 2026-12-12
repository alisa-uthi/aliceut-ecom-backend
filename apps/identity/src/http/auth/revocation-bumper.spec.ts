import { Logger } from '@nestjs/common';

import { RevocationBumper, REVOCATION_BUMP_FAILURES_METRIC } from './revocation-bumper';
import type { IdentityOptions } from '../../config/identity.options';

const OPTIONS = { revocationRetryDelayMs: 1 } as IdentityOptions;
const metrics = (): { counter: jest.Mock; inc: jest.Mock } => {
  const inc = jest.fn();
  return { inc, counter: jest.fn().mockReturnValue({ inc }) };
};

describe('RevocationBumper', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('should write once when Redis is healthy', async () => {
    const revoker = { revokeBefore: jest.fn().mockResolvedValue(undefined) };
    const m = metrics();

    await expect(new RevocationBumper(revoker, OPTIONS, m as never).bump('u1')).resolves.toBe(true);
    expect(revoker.revokeBefore).toHaveBeenCalledTimes(1);
    expect(m.counter).toHaveBeenCalledWith(expect.objectContaining({ name: REVOCATION_BUMP_FAILURES_METRIC }));
    expect(m.inc).not.toHaveBeenCalled();
  });

  it('should retry up to 3 times and succeed on the last attempt without counting a failure', async () => {
    const revoker = { revokeBefore: jest.fn().mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockResolvedValue(undefined) };
    const m = metrics();

    await expect(new RevocationBumper(revoker, OPTIONS, m as never).bump('u1')).resolves.toBe(true);
    expect(revoker.revokeBefore).toHaveBeenCalledTimes(3);
    expect(m.inc).not.toHaveBeenCalled();
  });

  it('should give up after 3 attempts, count one failure, log the user id and never throw', async () => {
    const revoker = { revokeBefore: jest.fn().mockRejectedValue(new Error('ECONNREFUSED redis://:secret@host')) };
    const m = metrics();

    await expect(new RevocationBumper(revoker, OPTIONS, m as never).bump('u1')).resolves.toBe(false);
    expect(revoker.revokeBefore).toHaveBeenCalledTimes(3);
    expect(m.inc).toHaveBeenCalledTimes(1);
    const logged = String((Logger.prototype.error as jest.Mock).mock.calls[0]?.[0]);
    expect(logged).toContain('u1');
    expect(logged).not.toContain('secret');
  });

  it('should honour a longer retry budget (the recovery routes), count ONE failure and still never throw', async () => {
    const revoker = { revokeBefore: jest.fn().mockRejectedValue(new Error('x')) };
    const m = metrics();

    await expect(new RevocationBumper(revoker, OPTIONS, m as never).bump('u1', { attempts: 5, delayMs: 1 })).resolves.toBe(false);
    expect(revoker.revokeBefore).toHaveBeenCalledTimes(5);
    expect(m.inc).toHaveBeenCalledTimes(1);
    expect(String((Logger.prototype.error as jest.Mock).mock.calls[0]?.[0])).toContain('5 attempts');
  });
});
