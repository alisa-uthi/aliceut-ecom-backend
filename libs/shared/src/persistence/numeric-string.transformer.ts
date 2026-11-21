import type { ValueTransformer } from 'typeorm';

/**
 * No-op transformer that documents intent: NUMERIC columns are strings end to end and are never
 * coerced to number (backend-coding-standards 7.2).
 */
export const numericStringTransformer: ValueTransformer = {
  to: (value: string | null): string | null => value,
  from: (value: string | null): string | null => value,
};
