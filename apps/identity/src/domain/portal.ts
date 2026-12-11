/** The portal a credential was entered at (api-design/auth.md "Portal scoping"). */
export const PORTALS = ['BUYER', 'SELLER', 'ADMIN'] as const;
export type Portal = (typeof PORTALS)[number];

/** The one role each portal accepts. A BUYER+SELLER account enters either; ADMIN is never co-held. */
export const PORTAL_ROLE: Readonly<Record<Portal, Portal>> = { BUYER: 'BUYER', SELLER: 'SELLER', ADMIN: 'ADMIN' };

export function canEnterPortal(roles: readonly string[], portal: Portal): boolean {
  return roles.includes(PORTAL_ROLE[portal]);
}
