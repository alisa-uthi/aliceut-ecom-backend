import type { EntityManager } from 'typeorm';

/**
 * The per-user transaction advisory lock every identity writer takes first (sessions, password change, profile, addresses,
 * logo key swap). One key space on purpose: a profile write cannot interleave with a session change of the same user. A
 * hashtext collision between two users only makes them wait for each other, never a wrong result.
 */
export async function lockUser(manager: EntityManager, userId: string): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
}
