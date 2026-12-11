import { RedisTokenRevocationStore } from './redis-token-revocation.store';

describe('RedisTokenRevocationStore', () => {
  it('should read the key auth:revoke_before:{userId} as unix seconds, null when absent', async () => {
    const redis = { get: jest.fn().mockResolvedValueOnce('1700000000').mockResolvedValueOnce(null) };
    const store = new RedisTokenRevocationStore(redis as never);

    await expect(store.getRevokeBefore('u1')).resolves.toBe(1700000000);
    await expect(store.getRevokeBefore('u2')).resolves.toBeNull();
    expect(redis.get).toHaveBeenCalledWith('auth:revoke_before:u1');
  });

  it('should treat a corrupt value as revoke-everything rather than as no revocation', async () => {
    const store = new RedisTokenRevocationStore({ get: jest.fn().mockResolvedValue('garbage') } as never);

    await expect(store.getRevokeBefore('u1')).resolves.toBe(Number.MAX_SAFE_INTEGER);
  });

  it('should write the timestamp with a 960 s TTL', async () => {
    const redis = { set: jest.fn().mockResolvedValue('OK') };

    await new RedisTokenRevocationStore(redis as never).revokeBefore('u1', 1700000000);

    expect(redis.set).toHaveBeenCalledWith('auth:revoke_before:u1', '1700000000', 'EX', 960);
  });
});
