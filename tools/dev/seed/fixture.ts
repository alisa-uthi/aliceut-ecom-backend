/**
 * DEV ONLY seed support. Loads and validates the curated fixture under tools/dev/seed/data/.
 * Pure apart from the two file reads in `loadFixture` / `loadAccounts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import Decimal from 'decimal.js';

import { isSeedCurrency, type SeedCurrency, V1_CURRENCIES } from './currency';

export interface FixtureCategory {
  slug: string;
  name: string;
  children: Array<{ slug: string; name: string }>;
}

export interface FixtureVariant {
  sku: string;
  label: string;
  attributes: Record<string, string>;
}

export interface FixtureProduct {
  source_reference: string;
  title: string;
  brand: string;
  description: string;
  /** [top-level slug, subcategory slug] */
  category: [string, string];
  /** Reference price in USD, a plain decimal string. Never a JSON number. */
  price_usd: string;
  image_count: number;
  variants: FixtureVariant[];
}

export interface Fixture {
  categories: FixtureCategory[];
  products: FixtureProduct[];
}

export interface FixtureAccount {
  email: string;
  password: string | null;
  full_name: string;
  roles: string[];
  account_type: 'B2C' | 'B2B';
  business_name: string | null;
  preferred_currency: SeedCurrency;
}

export interface FixtureSeller {
  key: string;
  email: string;
  business_name: string;
  native_currency: SeedCurrency;
  country_code: string;
  tax_id: string;
  address_line_1: string;
  city: string;
  state_region: string | null;
  postal_code: string;
}

export interface AccountsFixture {
  accounts: FixtureAccount[];
  sellers: FixtureSeller[];
}

/** Upper bound on images per product: a sanity limit, not a schema one. */
export const MAX_IMAGES_PER_PRODUCT = 10;

export class SeedFixtureError extends Error {}

const DATA_DIR = join(__dirname, 'data');
const PRICE = /^\d+(\.\d{1,2})?$/;

export function loadFixture(): Fixture {
  return JSON.parse(readFileSync(join(DATA_DIR, 'products.json'), 'utf8')) as Fixture;
}

export function loadAccounts(): AccountsFixture {
  return JSON.parse(readFileSync(join(DATA_DIR, 'accounts.json'), 'utf8')) as AccountsFixture;
}

function fail(message: string): never {
  throw new SeedFixtureError(message);
}

/** Throws a SeedFixtureError naming the first problem. Returns the fixture so it can be chained. */
export function validateFixture(fixture: Fixture, accounts: AccountsFixture): Fixture {
  if (fixture.products.length !== 100) {
    fail(`Expected exactly 100 products, found ${fixture.products.length}.`);
  }
  if (fixture.categories.length < 6) {
    fail(`Expected at least 6 top-level categories, found ${fixture.categories.length}.`);
  }
  const subs = new Set<string>();
  for (const top of fixture.categories) {
    for (const child of top.children) {
      subs.add(`${top.slug}/${child.slug}`);
    }
  }
  const refs = new Set<string>();
  const skus = new Set<string>();
  const usedTops = new Set<string>();
  for (const product of fixture.products) {
    if (typeof product.source_reference !== 'string' || product.source_reference.trim() === '') fail('A product has an empty source_reference.');
    if (refs.has(product.source_reference)) fail(`Duplicate source_reference ${product.source_reference}.`);
    refs.add(product.source_reference);
    if (!subs.has(product.category.join('/'))) fail(`${product.source_reference}: unknown category ${product.category.join('/')}.`);
    usedTops.add(product.category[0]);
    if (typeof product.price_usd !== 'string' || !PRICE.test(product.price_usd) || new Decimal(product.price_usd).lte(0)) {
      fail(`${product.source_reference}: price_usd must be a positive decimal string, got ${JSON.stringify(product.price_usd)}.`);
    }
    if (product.variants.length < 1) fail(`${product.source_reference}: a product needs at least one variant.`);
    if (!Number.isInteger(product.image_count) || product.image_count < 1 || product.image_count > MAX_IMAGES_PER_PRODUCT) {
      fail(`${product.source_reference}: image_count must be 1..${MAX_IMAGES_PER_PRODUCT}.`);
    }
    for (const variant of product.variants) {
      for (const [key, value] of Object.entries(variant.attributes)) {
        if (typeof value !== 'string') fail(`${product.source_reference}: variant ${variant.sku} attribute ${key} must be a string.`);
      }
      if (variant.label.trim() === '') fail(`${product.source_reference}: a variant has an empty label.`);
      if (skus.has(variant.sku)) fail(`Duplicate sku ${variant.sku}.`);
      skus.add(variant.sku);
    }
  }
  if (usedTops.size < 6) {
    fail(`Products span ${usedTops.size} top-level categories; at least 6 are required.`);
  }
  const sellerEmails = new Set(accounts.accounts.map((a) => a.email.toLowerCase()));
  if (sellerEmails.size !== accounts.accounts.length) fail('Duplicate account email.');
  for (const account of accounts.accounts) {
    if (!isSeedCurrency(account.preferred_currency)) fail(`Account ${account.email}: preferred_currency ${String(account.preferred_currency)} is not USD, THB, JPY or SGD.`);
  }
  if (new Set(accounts.sellers.map((s) => s.key)).size !== accounts.sellers.length) fail('Duplicate seller key.');
  if (new Set(accounts.sellers.map((s) => s.email.toLowerCase())).size !== accounts.sellers.length) fail('Duplicate seller email.');
  if (accounts.sellers.length < 3) fail('At least 3 seeded sellers are required.');
  for (const seller of accounts.sellers) {
    for (const field of ['key', 'tax_id', 'postal_code'] as const) {
      if (typeof seller[field] !== 'string' || seller[field].trim() === '') fail(`Seller ${seller.key}: ${field} must not be empty.`);
    }
    if (!/^[A-Z]{2}$/.test(seller.country_code)) fail(`Seller ${seller.key}: country_code must match ^[A-Z]{2}$.`);
    if (!isSeedCurrency(seller.native_currency)) fail(`Seller ${seller.key}: unsupported currency ${String(seller.native_currency)}.`);
    if (!sellerEmails.has(seller.email.toLowerCase())) fail(`Seller ${seller.key}: no account with email ${seller.email}.`);
  }
  const currencies = new Set(accounts.sellers.map((s) => s.native_currency));
  for (const currency of V1_CURRENCIES) {
    if (!currencies.has(currency)) fail(`No seeded seller sells in ${currency}.`);
  }
  for (const required of ['consumer@aliceut.dev', 'business@aliceut.dev', 'seller@aliceut.dev', 'admin@aliceut.dev']) {
    if (!sellerEmails.has(required)) fail(`Missing demo account ${required}.`);
  }
  return fixture;
}
