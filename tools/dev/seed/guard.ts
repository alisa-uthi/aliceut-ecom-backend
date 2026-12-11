/**
 * DEV ONLY seed support. The refusal to run anywhere that is not plainly a local development setup.
 * An allowlist, not a denylist: an unknown NODE_ENV or an unknown host is refused.
 */

export class SeedRefusedError extends Error {}

const ALLOWED_NODE_ENV = new Set(['development', 'test', 'local']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
/** Hostnames of the compose Postgres service. */
const COMPOSE_HOSTS = new Set(['postgres']);

export interface SeedTarget {
  host: string;
  /** Loopback or the compose service: the only hosts an ADMIN account may be seeded on without SEED_ALLOW_REMOTE_ADMIN=1. */
  local: boolean;
}

function hostOf(rawUrl: string | undefined): string {
  if (rawUrl === undefined || rawUrl.trim() === '') {
    throw new SeedRefusedError('DATABASE_URL is required, e.g. postgresql://aliceut_app:<password>@localhost:5432/aliceut');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SeedRefusedError('DATABASE_URL is not a valid URL; refusing to seed an unidentifiable database.');
  }
  // new URL keeps the brackets of an IPv6 host.
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '') {
    throw new SeedRefusedError('DATABASE_URL has no host; refusing to seed an unidentifiable database.');
  }
  return host;
}

/** Throws unless NODE_ENV is unset/development/test/local and the database host is local (or explicitly allowed). */
export function assertDevEnvironment(env: Readonly<Record<string, string | undefined>>): SeedTarget {
  const rawEnv = env['NODE_ENV'];
  if (rawEnv !== undefined && rawEnv !== '' && !ALLOWED_NODE_ENV.has(rawEnv)) {
    throw new SeedRefusedError(
      `seed:dev refuses to run with NODE_ENV=${JSON.stringify(rawEnv)}. It only runs when NODE_ENV is unset, development, test or local: it writes demo accounts with documented passwords.`,
    );
  }
  const host = hostOf(env['DATABASE_URL']);
  const local = LOOPBACK_HOSTS.has(host) || COMPOSE_HOSTS.has(host);
  const allowedRemote = (env['SEED_ALLOW_REMOTE_HOST'] ?? '').trim().toLowerCase();
  if (!local && (allowedRemote === '' || allowedRemote !== host)) {
    throw new SeedRefusedError(
      `seed:dev refuses database host "${host}": only localhost, 127.0.0.1, ::1 or the compose service "postgres" are allowed. For a shared dev database set SEED_ALLOW_REMOTE_HOST=${host}.`,
    );
  }
  return { host, local };
}

/** ADMIN accounts are seeded on a local host only, unless SEED_ALLOW_REMOTE_ADMIN=1 is also set. */
export function assertAdminAllowed(roles: readonly string[][], target: SeedTarget, env: Readonly<Record<string, string | undefined>>): void {
  if (!roles.some((r) => r.includes('ADMIN'))) return;
  if (target.local || env['SEED_ALLOW_REMOTE_ADMIN'] === '1') return;
  throw new SeedRefusedError(
    `Refusing to seed an ADMIN account on remote host "${target.host}". SEED_ALLOW_REMOTE_HOST does not cover ADMIN; also set SEED_ALLOW_REMOTE_ADMIN=1 if you really mean it.`,
  );
}
