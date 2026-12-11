import { ConfigService } from '@nestjs/config';
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';

import { ServiceUnavailableError, type TokenRevocationStore } from '@lib/shared';

import { TokenService } from './token.service';
import type { IdentityOptions } from '../../config/identity.options';

const SECRET = 'unit-test-secret-'.padEnd(40, 'x');
const NOW = new Date('2026-01-10T00:00:00Z');
const NOW_S = NOW.getTime() / 1000;
const OPTIONS = { accessTtlSeconds: 900, refreshTtlSeconds: 604800 } as IdentityOptions;
const config = (env: Record<string, string | undefined>): ConfigService => ({ get: (k: string) => env[k] }) as unknown as ConfigService;
const store = (value: number | null | Error = null): TokenRevocationStore => ({
  getRevokeBefore: () => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)),
});
const makeWith = (secret: string | undefined, revocations: TokenRevocationStore = store()): TokenService =>
  new TokenService(config({ JWT_SECRET: secret }), OPTIONS, () => NOW, revocations);
const make = (revocations?: TokenRevocationStore): TokenService => makeWith(SECRET, revocations);
const user = { id: 'u1', roles: ['BUYER'], emailVerified: true, accountType: 'C2C'.replace('C2C', 'B2C') };

describe('TokenService', () => {
  it('should sign an HS256 access token with the spec claims, iss, aud and a 15 minute lifetime', async () => {
    const token = await make().signAccessToken(user, null, NOW_S);

    expect(decodeProtectedHeader(token).alg).toBe('HS256');
    const { payload } = await jwtVerify(token, new TextEncoder().encode(SECRET), { algorithms: ['HS256'], currentDate: NOW, issuer: 'aliceut-ecom-api', audience: 'aliceut-ecom' });
    expect(payload).toEqual({
      iss: 'aliceut-ecom-api',
      aud: 'aliceut-ecom',
      sub: 'u1',
      roles: ['BUYER'],
      email_verified: true,
      account_type: 'B2C',
      seller_kyc_status: null,
      seller_suspension_status: null,
      iat: NOW_S,
      exp: NOW_S + 900,
    });
  });

  it('should take iss and aud from JWT_ISSUER and JWT_AUDIENCE', async () => {
    const service = new TokenService(config({ JWT_SECRET: SECRET, JWT_ISSUER: 'issuer-x', JWT_AUDIENCE: 'aud-x' }), OPTIONS, () => NOW, store());

    expect(decodeJwt(await service.signAccessToken(user, null, NOW_S))).toMatchObject({ iss: 'issuer-x', aud: 'aud-x' });
  });

  it('should carry no email or other PII in the token', async () => {
    const claims = decodeJwt(await make().signAccessToken({ ...user, roles: ['SELLER'] }, { kycStatus: 'APPROVED', suspensionStatus: 'ACTIVE' }, NOW_S));

    expect(Object.keys(claims).sort()).toEqual(['account_type', 'aud', 'email_verified', 'exp', 'iat', 'iss', 'roles', 'seller_kyc_status', 'seller_suspension_status', 'sub']);
  });

  it('should stamp the wall clock when the user has no revocation', async () => {
    await expect(make(store(null)).nextIssuedAt('u1')).resolves.toBe(NOW_S);
    await expect(make(store(NOW_S - 100)).nextIssuedAt('u1')).resolves.toBe(NOW_S);
  });

  it('should stamp revoke_before + 1 when a bump was written in this second or later', async () => {
    await expect(make(store(NOW_S)).nextIssuedAt('u1')).resolves.toBe(NOW_S + 1);
    await expect(make(store(NOW_S + 2)).nextIssuedAt('u1')).resolves.toBe(NOW_S + 3);
  });

  it('should fail closed with 503 when the revocation store cannot be read', async () => {
    await expect(make(store(new Error('redis down'))).nextIssuedAt('u1')).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('should issue an opaque refresh token whose hash is not the token, expiring in 7 days', () => {
    const issued = make().issueRefreshToken();

    expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.hash).not.toBe(issued.token);
    expect(issued.expiresAt.getTime()).toBe(NOW.getTime() + 604800 * 1000);
  });

  it('should refuse to start with a secret under 32 bytes or none, without echoing it', () => {
    expect(() => makeWith('short-secret')).toThrow('JWT_SECRET must be at least 32 bytes');
    expect(() => makeWith('short-secret')).not.toThrow(/short-secret/);
    expect(() => makeWith(undefined)).toThrow('JWT_SECRET must be at least 32 bytes');
  });
});
