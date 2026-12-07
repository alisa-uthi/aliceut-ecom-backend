/**
 * Painless for the products index. The rollup recompute is written ONCE and prepended to every
 * script that changes one of its inputs, so each consumer recomputes the same function over the
 * same offers[] array and the result does not depend on which consumer ran last
 * (api-design/search.md, "Derived rollups").
 *
 * Rules (also recorded in the plan and in search.md):
 *  - an entry is indexable when seller_active == true and status == 'ACTIVE';
 *  - the lowest offer is the indexable entry with the smallest display_prices.USD, compared as
 *    BigDecimal; an entry without a USD price loses; ties break on the smaller offer_id;
 *  - product-level display_prices is a copy of that entry's display_prices;
 *  - in_stock is true when any indexable entry has available_qty > 0.
 *
 * Ordering guard: offers[].seller_active, available_qty and status each have more than one writer on
 * unordered topics, so each carries a sibling *_at holding the envelope occurred_at of the event that
 * wrote it. A write applies when occurred_at >= the stored *_at (ISO-8601 UTC with milliseconds
 * compares correctly as text; >= keeps a redelivery idempotent), otherwise it is a silent no-op.
 * Money is only ever a String or a BigDecimal here, never a double.
 */
const RECOMPUTE = `
boolean isIndexable(def e) {
  return e.seller_active == true && e.status == 'ACTIVE';
}
boolean fresh(def at, String evt) {
  return at == null || evt.compareTo((String) at) >= 0;
}
boolean cheaper(def e, BigDecimal p, def best, BigDecimal bestPrice) {
  if (best == null) { return true; }
  if (p == null && bestPrice != null) { return false; }
  if (p != null && bestPrice == null) { return true; }
  if (p != null) {
    int c = p.compareTo(bestPrice);
    if (c != 0) { return c < 0; }
  }
  return e.offer_id.compareTo(best.offer_id) < 0;
}
void recompute(def src) {
  def best = null;
  BigDecimal bestPrice = null;
  boolean inStock = false;
  if (src.offers != null) {
    for (def e : src.offers) {
      if (!isIndexable(e)) { continue; }
      if (e.available_qty != null && e.available_qty > 0) { inStock = true; }
      BigDecimal p = null;
      if (e.display_prices != null && e.display_prices.get('USD') != null) {
        p = new BigDecimal((String) e.display_prices.get('USD'));
      }
      if (cheaper(e, p, best, bestPrice)) { best = e; bestPrice = p; }
    }
  }
  src.in_stock = inStock;
  if (best == null) {
    src.remove('lowest_offer_id');
    src.remove('lowest_offer_price_type');
    src.remove('lowest_offer_currency_code');
    src.remove('lowest_offer_amount');
    src.remove('lowest_offer_compare_at_amount');
    src.remove('display_prices');
  } else {
    src.lowest_offer_id = best.offer_id;
    src.lowest_offer_price_type = best.price_type;
    src.lowest_offer_currency_code = best.native_currency_code;
    src.lowest_offer_amount = best.amount;
    src.lowest_offer_compare_at_amount = best.compare_at_amount;
    src.display_prices = best.display_prices == null ? new HashMap() : new HashMap(best.display_prices);
  }
}
`;

export interface PainlessScript {
  lang: 'painless';
  source: string;
}

function script(body: string): PainlessScript {
  return { lang: 'painless', source: `${RECOMPUTE}\n${body}` };
}

/**
 * Price fields (amount, price_type, compare_at_amount, display_prices) are deliberately NOT timestamp-guarded:
 * offer.changed is their only writer (FX only touches display_prices, and rewrites it from the base amount).
 * A second writer of any of these fields must be guarded the way seller_active and status are.
 *
 * Replace this offer's entry, or append it. available_qty (inventory-owned) always survives; seller_active
 * and status (also written by seller events and listing.flagged) are only taken from this event when it is
 * not older than what is stored.
 */
export const MERGE_OFFER_SCRIPT = script(`
String evt = params.occurred_at;
if (ctx._source.offers == null) { ctx._source.offers = new ArrayList(); }
if (ctx._source.product_id == null) { ctx._source.product_id = params.product_id; }
def offers = ctx._source.offers;
int idx = -1;
for (int i = 0; i < offers.size(); i++) {
  if (offers.get(i).offer_id == params.entry.offer_id) { idx = i; break; }
}
def next = new HashMap(params.entry);
if (idx >= 0) {
  def prev = offers.get(idx);
  if (prev.available_qty != null) { next.available_qty = prev.available_qty; }
  if (prev.available_qty_at != null) { next.available_qty_at = prev.available_qty_at; }
  if (fresh(prev.seller_active_at, evt)) {
    next.seller_active_at = evt;
  } else {
    next.seller_active = prev.seller_active;
    next.seller_active_at = prev.seller_active_at;
  }
  if (fresh(prev.status_at, evt)) {
    next.status_at = evt;
  } else {
    next.status = prev.status;
    next.status_at = prev.status_at;
  }
  offers.set(idx, next);
} else {
  next.seller_active_at = evt;
  next.status_at = evt;
  offers.add(next);
}
recompute(ctx._source);
`);

/** Write an absolute quantity on this offer's entry if not stale; a first-arriving event creates a stub entry. */
export const SET_AVAILABILITY_SCRIPT = script(`
String evt = params.occurred_at;
if (ctx._source.offers == null) { ctx._source.offers = new ArrayList(); }
if (ctx._source.product_id == null) { ctx._source.product_id = params.product_id; }
def found = null;
for (def e : ctx._source.offers) {
  if (e.offer_id == params.offer_id) { found = e; break; }
}
boolean changed = false;
if (found == null) {
  found = new HashMap();
  found.offer_id = params.offer_id;
  ctx._source.offers.add(found);
  changed = true;
} else if (fresh(found.available_qty_at, evt)) {
  changed = true;
}
if (changed) {
  found.available_qty = params.available_qty;
  found.available_qty_at = evt;
  recompute(ctx._source);
} else {
  ctx.op = 'noop';
}
`);

/**
 * Set the status of this offer's entry (kept, not removed) if not stale, then recompute. No upsert: a
 * missing document or entry is a no-op, because a status change is not what creates an offer entry.
 */
export const SET_OFFER_STATUS_SCRIPT = script(`
String evt = params.occurred_at;
def found = null;
if (ctx._source.offers != null) {
  for (def e : ctx._source.offers) {
    if (e.offer_id == params.offer_id) { found = e; break; }
  }
}
if (found == null || !fresh(found.status_at, evt)) {
  ctx.op = 'noop';
} else {
  found.status = params.status;
  found.status_at = evt;
  recompute(ctx._source);
}
`);

/** Remove this offer's entry. No upsert: the caller treats document_missing as success. */
export const REMOVE_OFFER_SCRIPT = script(`
if (ctx._source.offers == null) {
  ctx.op = 'noop';
} else {
  ctx._source.offers.removeIf(e -> e.offer_id == params.offer_id);
  recompute(ctx._source);
}
`);

/**
 * By query: set seller_active on every entry whose offer id is in the payload, skipping entries with a newer write.
 * `params.offer_set` is `{ "<offer_id>": true }`: script params are parsed once per request and shared by every
 * matched document, whereas a `new HashSet(list)` in the script would be rebuilt for each document.
 */
export const SET_SELLER_ACTIVE_SCRIPT = script(`
String evt = params.occurred_at;
boolean changed = false;
if (ctx._source.offers != null) {
  for (def e : ctx._source.offers) {
    if (params.offer_set.containsKey(e.offer_id) && fresh(e.seller_active_at, evt)) {
      e.seller_active = params.active;
      e.seller_active_at = evt;
      changed = true;
    }
  }
}
if (changed) { recompute(ctx._source); } else { ctx.op = 'noop'; }
`);

/** By query: rename the seller on its entries, writing only where the name differs. seller_name feeds no rollup, so no recompute. */
export const RENAME_SELLER_SCRIPT: PainlessScript = {
  lang: 'painless',
  source: `
boolean changed = false;
if (ctx._source.offers != null) {
  for (def e : ctx._source.offers) {
    if (e.seller_profile_id == params.seller_profile_id && e.seller_name != params.seller_name) {
      e.seller_name = params.seller_name;
      changed = true;
    }
  }
}
if (!changed) { ctx.op = 'noop'; }
`,
};

/**
 * By query: display_prices[quote] = amount x rate, 4 decimals half-up, on entries priced in the base currency.
 * A value equal (as text) to the stored one is not written; with nothing changed the document is a noop, so a
 * repeated rate set does not rewrite every matching document.
 */
export const APPLY_FX_SCRIPT = script(`
boolean changed = false;
if (ctx._source.offers != null) {
  for (def e : ctx._source.offers) {
    if (e.native_currency_code == params.base && e.amount != null) {
      BigDecimal amount = new BigDecimal((String) e.amount);
      for (def r : params.rates) {
        String converted = amount.multiply(new BigDecimal((String) r.rate)).setScale(4, RoundingMode.HALF_UP).toPlainString();
        String quote = (String) r.currency_code;
        if (e.display_prices == null) { e.display_prices = new HashMap(); }
        if (!converted.equals(e.display_prices.get(quote))) {
          e.display_prices.put(quote, converted);
          changed = true;
        }
      }
    }
  }
}
if (changed) { recompute(ctx._source); } else { ctx.op = 'noop'; }
`);
