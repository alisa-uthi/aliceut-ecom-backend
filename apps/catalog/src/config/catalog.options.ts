/** The clock the category cache reads, injected so TTL expiry is testable without faking global time. */
export type CatalogClock = () => number;
export const CATALOG_CLOCK = Symbol('CatalogClock');
