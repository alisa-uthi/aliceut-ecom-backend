import type { Db } from 'mongodb';

export interface IndexSpec {
  name: string;
  key: Record<string, 1 | -1>;
  unique?: boolean;
  expireAfterSeconds?: number;
}

export interface BootstrapReport {
  collection: string;
  created: boolean;
  indexes: string[];
}

export const TWO_YEARS: number;
export const NINETY_DAYS: number;
export const COLLECTIONS: Record<string, IndexSpec[]>;
export function bootstrap(db: Db): Promise<BootstrapReport[]>;
export function databaseNameFromUri(uri: string): string;
