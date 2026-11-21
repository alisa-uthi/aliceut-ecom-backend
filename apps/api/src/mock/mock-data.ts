// TEMPORARY mock-trace: delete with apps/api/src/mock/ (see README.md in this folder).

export interface MockPost {
  id: number;
  title: string;
  authorId: number;
}

export interface MockOrder {
  orderId: string;
  postId: number;
  quantity: number;
  /** Money is always a string on the wire. */
  totalAmount: string;
  currency: string;
  status: 'PLACED';
}

/** Hardcoded stand-in for catalogue data; nothing here touches a database. */
export const MOCK_POSTS: readonly MockPost[] = [
  { id: 1, title: 'Hardcoded post one', authorId: 1 },
  { id: 2, title: 'Hardcoded post two', authorId: 2 },
  { id: 3, title: 'Hardcoded post three', authorId: 3 },
];

export const MOCK_UNIT_PRICE = '199.99';
export const MOCK_CURRENCY = 'THB';
/** A fixed order id so the trace is easy to grep for in Loki. */
export const MOCK_ORDER_ID = '019268ab-0000-7000-8000-0000000000a1';

export const JSON_PLACEHOLDER = 'https://jsonplaceholder.typicode.com';
