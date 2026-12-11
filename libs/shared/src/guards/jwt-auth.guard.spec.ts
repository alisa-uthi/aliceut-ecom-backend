import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { SignJWT } from 'jose';

import { parseAccessClaims } from './claims-parser';
import { JwtAuthGuard } from './jwt-auth.guard';
import type { JwtClaims } from './jwt-claims';
import { assertJwtSecret } from './jwt-secret';
import { SkipJwtAuth } from '../decorators/decorators';
import { ServiceUnavailableError, UnauthorizedError } from '../errors/shared-errors';

const SECRET = 'guard-test-secret-'.padEnd(40, 'x');
const key = new TextEncoder().encode(SECRET);
const NOW = Math.floor(Date.now() / 1000);

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  sub: 'u1',
  roles: ['BUYER'],
  email_verified: true,
  account_type: 'B2C',
  seller_kyc_status: null,
  seller_suspension_status: null,
  ...over,
});

const sign = (over: Record<string, unknown> = {}, opts: { iat?: number; exp?: number; alg?: 'HS256' | 'HS384'; secret?: Uint8Array } = {}): Promise<string> =>
  new SignJWT(body(over))
    .setProtectedHeader({ alg: opts.alg ?? 'HS256' })
    .setIssuer('aliceut-ecom-api')
    .setAudience('aliceut-ecom')
    .setIssuedAt(opts.iat ?? NOW)
    .setExpirationTime(opts.exp ?? NOW + 900)
    .sign(opts.secret ?? key);

class Controller {
  protected(): void {
    return undefined;
  }

  @SkipJwtAuth()
  open(): void {
    return undefined;
  }
}

function ctx(handler: string, authorization?: string): { context: ExecutionContext; request: { headers: Record<string, string>; user?: JwtClaims } } {
  const request: { headers: Record<string, string>; user?: JwtClaims } = { headers: authorization === undefined ? {} : { authorization } };
  const fn = (Controller.prototype as unknown as Record<string, () => void>)[handler] as () => void;
  const context = { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => fn, getClass: () => Controller } as unknown as ExecutionContext;
  return { context, request };
}

function build(revokeBefore: number | null | Error = null): { guard: JwtAuthGuard; store: { getRevokeBefore: jest.Mock } } {
  const store = {
    getRevokeBefore: jest.fn().mockImplementation(() => (revokeBefore instanceof Error ? Promise.reject(revokeBefore) : Promise.resolve(revokeBefore))),
  } satisfies { getRevokeBefore: jest.Mock };
  const config = { get: (k: string) => (k === 'JWT_SECRET' ? SECRET : undefined) } as unknown as ConfigService;
  return { guard: new JwtAuthGuard(new Reflector(), config, store), store };
}

describe('JwtAuthGuard', () => {
  it('should let a @SkipJwtAuth route through without a token or a Redis read', async () => {
    const { guard, store } = build();
    const { context, request } = ctx('open');

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toBeUndefined();
    expect(store.getRevokeBefore).not.toHaveBeenCalled();
  });

  it('should attach the claims for a valid token', async () => {
    const { guard } = build();
    const { context, request } = ctx('protected', `Bearer ${await sign()}`);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toMatchObject({ sub: 'u1', roles: ['BUYER'], email_verified: true });
  });

  it.each([
    ['no header', undefined],
    ['a non-Bearer scheme', 'Basic abc'],
    ['an empty Bearer', 'Bearer '],
    ['garbage', 'Bearer not.a.jwt'],
  ])('should answer 401 for %s', async (_name, header) => {
    const { guard } = build();

    await expect(guard.canActivate(ctx('protected', header).context)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should answer 401 for an expired token', async () => {
    const { guard } = build();
    const token = await sign({}, { iat: NOW - 2000, exp: NOW - 1000 });

    await expect(guard.canActivate(ctx('protected', `Bearer ${token}`).context)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should answer 401 for a token signed with another secret', async () => {
    const { guard } = build();
    const token = await sign({}, { secret: new TextEncoder().encode('another-secret-'.padEnd(40, 'y')) });

    await expect(guard.canActivate(ctx('protected', `Bearer ${token}`).context)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should answer 401 for a token with a different HMAC algorithm than HS256', async () => {
    const { guard } = build();
    const token = await sign({}, { alg: 'HS384' });

    await expect(guard.canActivate(ctx('protected', `Bearer ${token}`).context)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should answer 401 for an unsigned alg=none token', async () => {
    const { guard } = build();
    const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...body(), iss: 'aliceut-ecom-api', aud: 'aliceut-ecom', iat: NOW, exp: NOW + 900 })}.`;

    await expect(guard.canActivate(ctx('protected', `Bearer ${token}`).context)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should answer 401 for a validly signed token whose claims are malformed', async () => {
    const { guard } = build();

    for (const over of [{ roles: ['ROOT'] }, { roles: [] }, { roles: 'BUYER' }, { email_verified: 'yes' }, { seller_kyc_status: 'MAYBE' }, { sub: '' }]) {
      await expect(guard.canActivate(ctx('protected', `Bearer ${await sign(over)}`).context)).rejects.toBeInstanceOf(UnauthorizedError);
    }
  });

  it('should answer 401 when iat is before auth:revoke_before', async () => {
    const { guard, store } = build(NOW + 5);
    const token = await sign();

    await expect(guard.canActivate(ctx('protected', `Bearer ${token}`).context)).rejects.toThrow('Invalid or expired token.');
    expect(store.getRevokeBefore).toHaveBeenCalledWith('u1');
  });

  it('should accept a token issued strictly after the revocation timestamp', async () => {
    const { guard } = build(NOW - 1);

    await expect(guard.canActivate(ctx('protected', `Bearer ${await sign()}`).context)).resolves.toBe(true);
  });

  it('should fail closed with 503, not open, when the revocation store is down', async () => {
    const { guard } = build(new Error('redis down'));

    await expect(guard.canActivate(ctx('protected', `Bearer ${await sign()}`).context)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('should refuse to be constructed with a secret under 32 bytes', () => {
    const config = { get: () => 'short' } as unknown as ConfigService;

    expect(() => new JwtAuthGuard(new Reflector(), config, { getRevokeBefore: jest.fn() })).toThrow('JWT_SECRET must be at least 32 bytes');
  });
});

describe('parseAccessClaims', () => {
  it('should accept the spec shape and reject non-objects', () => {
    expect(parseAccessClaims({ ...body(), iat: 1, exp: 2 })).toMatchObject({ sub: 'u1' });
    for (const bad of [null, undefined, 'x', 3, [], { ...body(), iat: 'x', exp: 2 }, { ...body() }]) {
      expect(parseAccessClaims(bad)).toBeNull();
    }
  });
});

describe('assertJwtSecret', () => {
  it('should return the key bytes for a 32-byte secret and count bytes, not characters', () => {
    expect(assertJwtSecret('x'.repeat(32))).toHaveLength(32);
    expect(() => assertJwtSecret('é'.repeat(15))).toThrow(); // 30 bytes
    expect(assertJwtSecret('é'.repeat(16))).toHaveLength(32);
  });
});

describe('JwtAuthGuard: issuer, audience, clock and revocation edge cases', () => {
  const signWith = (opts: { iss?: string | null; aud?: string | null; iat?: number; exp?: number }): Promise<string> => {
    let jwt = new SignJWT(body())
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(opts.iat ?? NOW)
      .setExpirationTime(opts.exp ?? NOW + 900);
    if (opts.iss !== null) jwt = jwt.setIssuer(opts.iss ?? 'aliceut-ecom-api');
    if (opts.aud !== null) jwt = jwt.setAudience(opts.aud ?? 'aliceut-ecom');
    return jwt.sign(key);
  };
  const authed = (token: string): ExecutionContext => ctx('protected', `Bearer ${token}`).context;

  it('should accept a token with the default issuer and audience', async () => {
    await expect(build().guard.canActivate(authed(await signWith({})))).resolves.toBe(true);
  });

  it.each([
    ['a missing issuer', { iss: null }],
    ['a missing audience', { aud: null }],
    ['a foreign issuer', { iss: 'someone-else' }],
    ['a foreign audience', { aud: 'another-service' }],
  ])('should answer 401 for %s', async (_name, opts) => {
    await expect(build().guard.canActivate(authed(await signWith(opts)))).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should take the issuer and audience from JWT_ISSUER and JWT_AUDIENCE', async () => {
    const config = { get: (k: string) => ({ JWT_SECRET: SECRET, JWT_ISSUER: 'iss-x', JWT_AUDIENCE: 'aud-x' })[k] } as unknown as ConfigService;
    const guard = new JwtAuthGuard(new Reflector(), config, { getRevokeBefore: jest.fn().mockResolvedValue(null) });

    await expect(guard.canActivate(authed(await signWith({ iss: 'iss-x', aud: 'aud-x' })))).resolves.toBe(true);
    await expect(guard.canActivate(authed(await signWith({})))).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should tolerate 5 s of clock skew on exp but not more', async () => {
    const { guard } = build();

    await expect(guard.canActivate(authed(await signWith({ iat: NOW - 1000, exp: NOW - 3 })))).resolves.toBe(true);
    await expect(guard.canActivate(authed(await signWith({ iat: NOW - 1000, exp: NOW - 30 })))).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should reject an iat more than 5 s in the future and accept one within the tolerance', async () => {
    const { guard } = build();

    await expect(guard.canActivate(authed(await signWith({ iat: NOW + 60, exp: NOW + 960 })))).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(guard.canActivate(authed(await signWith({ iat: NOW + 2, exp: NOW + 902 })))).resolves.toBe(true);
  });

  it('should reject iat <= revoke_before: a token minted in the same second as the bump is revoked', async () => {
    const sameSecond = build(NOW);
    const before = build(NOW + 1);

    await expect(sameSecond.guard.canActivate(authed(await signWith({})))).rejects.toThrow('Invalid or expired token.');
    await expect(before.guard.canActivate(authed(await signWith({})))).rejects.toThrow('Invalid or expired token.');
  });

  it('should accept a token stamped revoke_before + 1, which is what the signer issues after a bump', async () => {
    const { guard } = build(NOW);

    await expect(guard.canActivate(authed(await signWith({ iat: NOW + 1, exp: NOW + 901 })))).resolves.toBe(true);
  });

  it('should use one generic message for a revoked, an expired and a malformed token', async () => {
    const messages: string[] = [];
    for (const [g, token] of [
      [build(NOW + 5).guard, await signWith({})],
      [build().guard, await signWith({ iat: NOW - 2000, exp: NOW - 1000 })],
      [build().guard, 'not.a.jwt'],
    ] as const) {
      messages.push(((await g.canActivate(authed(token)).catch((e: unknown) => e)) as Error).message);
    }

    expect(new Set(messages)).toEqual(new Set(['Invalid or expired token.']));
  });

  it('should deny everything for a corrupt revoke_before value (the store reports it as the largest timestamp)', async () => {
    const { guard } = build(Number.MAX_SAFE_INTEGER);

    await expect(guard.canActivate(authed(await signWith({})))).rejects.toBeInstanceOf(UnauthorizedError);
  });
});
