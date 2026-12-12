import { OAuthStore } from './oauth-store';

const CHALLENGE = 'c'.repeat(43);

function build() {
  const redis = { set: jest.fn().mockResolvedValue('OK'), getdel: jest.fn() };
  return { store: new OAuthStore(redis as never), redis };
}

describe('OAuthStore', () => {
  it('should store the code under auth:oauth_code:{code} with the challenge, a 60 second TTL and NX, and return only the code', async () => {
    const { store, redis } = build();

    const code = await store.issueCode('user-1', CHALLENGE);

    expect(code).toMatch(/^[0-9a-f]{64}$/);
    expect(redis.set).toHaveBeenCalledWith(`auth:oauth_code:${code}`, JSON.stringify({ userId: 'user-1', challenge: CHALLENGE }), 'EX', 60, 'NX');
  });

  it('should spend a code with one GETDEL and return the user and the challenge it was bound to', async () => {
    const { store, redis } = build();
    redis.getdel.mockResolvedValueOnce(JSON.stringify({ userId: 'user-1', challenge: CHALLENGE })).mockResolvedValueOnce(null);

    await expect(store.consumeCode('a'.repeat(64))).resolves.toEqual({ userId: 'user-1', challenge: CHALLENGE });
    await expect(store.consumeCode('a'.repeat(64))).resolves.toBeNull();
    expect(redis.getdel).toHaveBeenCalledWith(`auth:oauth_code:${'a'.repeat(64)}`);
  });

  it.each(['not json', '{}', '{"userId":5}', '{"userId":""}', '{"userId":"u"}', `{"userId":"u","challenge":"short"}`, '[]', 'null'])(
    'should treat the corrupt value %j as no code',
    async (value) => {
      const { store, redis } = build();
      redis.getdel.mockResolvedValue(value);

      await expect(store.consumeCode('a'.repeat(64))).resolves.toBeNull();
    },
  );

  it('should propagate a Redis failure so the caller fails closed', async () => {
    const { store, redis } = build();
    redis.getdel.mockRejectedValue(new Error('down'));

    await expect(store.consumeCode('a'.repeat(64))).rejects.toThrow('down');
  });

  it('should keep the state nonce out of the Redis key, record provider and challenge for 5 minutes, and spend it once', async () => {
    const { store, redis } = build();
    const nonce = 'f'.repeat(64);
    redis.getdel.mockResolvedValueOnce(JSON.stringify({ provider: 'GOOGLE', challenge: CHALLENGE })).mockResolvedValueOnce(null).mockResolvedValueOnce('garbage');

    await store.putState(nonce, 'GOOGLE', CHALLENGE);

    expect(String(redis.set.mock.calls[0]![0])).not.toContain(nonce);
    expect(redis.set.mock.calls[0]![1]).toBe(JSON.stringify({ provider: 'GOOGLE', challenge: CHALLENGE }));
    expect(redis.set.mock.calls[0]!.slice(2)).toEqual(['EX', 300, 'NX']);
    await expect(store.consumeState(nonce)).resolves.toEqual({ provider: 'GOOGLE', challenge: CHALLENGE });
    await expect(store.consumeState(nonce)).resolves.toBeNull();
    await expect(store.consumeState(nonce)).resolves.toBeNull();
  });
});
