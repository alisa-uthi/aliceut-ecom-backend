export interface CartOptions {
  /** Most mutations of one buyer in flight (running or waiting for the buyer's lock) in this process. */
  userMaxInflight: number;
  /** How long a mutation waits for the buyer's lock before it is answered 503 with Retry-After. */
  lockTimeoutMs: number;
}

export const CART_OPTIONS = Symbol('CartOptions');
