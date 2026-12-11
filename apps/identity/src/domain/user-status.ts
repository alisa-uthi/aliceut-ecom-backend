/** identity.user.status vocabulary (ERD user_status). Plain TEXT in the database (ADR-0035). */
export const USER_STATUS = { ACTIVE: 'ACTIVE', SUSPENDED: 'SUSPENDED', BANNED: 'BANNED' } as const;

/** Only an ACTIVE account may hold a session. */
export const isActive = (status: string): boolean => status === USER_STATUS.ACTIVE;
