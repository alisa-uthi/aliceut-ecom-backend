export const MIN_JWT_SECRET_BYTES = 32;

/**
 * JWT_SECRET must be at least 32 bytes (auth-jwt-design 1.1). The Joi schemas enforce it at boot; every consumer of the
 * secret asserts it again, so a process with a weaker schema still cannot sign or verify with a short key. The error
 * never contains the value.
 */
export function assertJwtSecret(secret: string | undefined): Uint8Array {
  if (secret === undefined || Buffer.byteLength(secret, 'utf8') < MIN_JWT_SECRET_BYTES) {
    throw new Error(`JWT_SECRET must be at least ${String(MIN_JWT_SECRET_BYTES)} bytes`);
  }
  return new TextEncoder().encode(secret);
}

export const DEFAULT_JWT_ISSUER = 'aliceut-ecom-api';
export const DEFAULT_JWT_AUDIENCE = 'aliceut-ecom';
/** Clock skew tolerated on exp/nbf, and the furthest into the future an `iat` may be (auth-jwt-design 1.1). */
export const JWT_CLOCK_TOLERANCE_SECONDS = 5;

export interface JwtSettings {
  secret: Uint8Array;
  issuer: string;
  audience: string;
}

/** The one place the signer and the guard read their settings from, so they cannot drift apart. */
export function readJwtSettings(config: { get: <T>(key: string) => T | undefined }): JwtSettings {
  return {
    secret: assertJwtSecret(config.get<string>('JWT_SECRET')),
    issuer: config.get<string>('JWT_ISSUER') ?? DEFAULT_JWT_ISSUER,
    audience: config.get<string>('JWT_AUDIENCE') ?? DEFAULT_JWT_AUDIENCE,
  };
}

/**
 * The `iat` to stamp on a token being issued. A token is rejected when `iat <= auth:revoke_before`, so a token issued in
 * the same second as a revocation bump would be rejected if it were stamped with the wall clock. Where a bump exists the
 * `iat` is therefore pushed to `revokeBefore + 1`: at most one second ahead of the clock, well inside the guard's 5 s
 * future tolerance, and strictly after every token issued before the bump.
 */
export function issuedAtAfterRevocation(nowSeconds: number, revokeBefore: number | null): number {
  return revokeBefore === null ? nowSeconds : Math.max(nowSeconds, revokeBefore + 1);
}
