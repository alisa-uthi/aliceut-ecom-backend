import { InflightLimiter } from './inflight-limiter';

describe('InflightLimiter', () => {
  it('should grant up to the cap per buyer and refuse the next', () => {
    const limiter = new InflightLimiter(2);

    const a = limiter.tryAcquire('u1');
    const b = limiter.tryAcquire('u1');

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(limiter.tryAcquire('u1')).toBeNull();
  });

  it('should count buyers separately', () => {
    const limiter = new InflightLimiter(1);

    expect(limiter.tryAcquire('u1')).not.toBeNull();
    expect(limiter.tryAcquire('u2')).not.toBeNull();
    expect(limiter.tryAcquire('u1')).toBeNull();
  });

  it('should free a slot on release, release only once, and keep no memory for an idle buyer', () => {
    const limiter = new InflightLimiter(1);
    const release = limiter.tryAcquire('u1')!;

    release();
    release();

    expect(limiter.size()).toBe(0);
    expect(limiter.tryAcquire('u1')).not.toBeNull();
    expect(limiter.tryAcquire('u1')).toBeNull();
  });
});
