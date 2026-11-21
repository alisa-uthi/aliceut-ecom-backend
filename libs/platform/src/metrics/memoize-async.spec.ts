import { memoizeAsync } from './memoize-async';

describe('memoizeAsync', () => {
  it('should share one in-flight call among concurrent callers', async () => {
    let release: (v: number) => void = () => undefined;
    const read = jest.fn(
      () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    );
    const memo = memoizeAsync(read, 0);

    const calls = [memo(), memo(), memo()];
    release(42);

    await expect(Promise.all(calls)).resolves.toEqual([42, 42, 42]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('should reuse a value inside the TTL and read again after it', async () => {
    let now = 1000;
    const read = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const memo = memoizeAsync(read, 2000, () => now);

    expect(await memo()).toBe(1);
    now += 1999;
    expect(await memo()).toBe(1);
    now += 2;
    expect(await memo()).toBe(2);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('should not cache at all with a TTL of 0, but still read once per settled call', async () => {
    const read = jest.fn().mockResolvedValue(1);
    const memo = memoizeAsync(read, 0);

    await memo();
    await memo();

    expect(read).toHaveBeenCalledTimes(2);
  });

  it('should never cache a rejection: the next caller retries, and joined callers all see the error', async () => {
    const read = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(9);
    const memo = memoizeAsync(read, 5000);

    const joined = [memo(), memo()];
    await expect(joined[0]).rejects.toThrow('db down');
    await expect(joined[1]).rejects.toThrow('db down');

    await expect(memo()).resolves.toBe(9);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
