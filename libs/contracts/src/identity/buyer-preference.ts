/** What the cart may ask the identity domain for: the one preference that decides a buyer's display currency. */
export interface BuyerPreferenceReader {
  /**
   * `identity.user.preferred_currency` of the user, or null for the "Auto" setting (and for an unknown user).
   * The caller resolves null from `Accept-Language` (ADR-0011); this port never does.
   */
  getPreferredCurrency(userId: string): Promise<string | null>;
}

export const IDENTITY_BUYER_PREFERENCE_READER = Symbol('IDENTITY_BUYER_PREFERENCE_READER');
