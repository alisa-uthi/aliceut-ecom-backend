export type RegisterOutcome = 'registered' | 'unchanged' | 'incompatible';

export interface SchemaEntry {
  topic: string;
  subject: string;
  schema: string;
}

export interface RegisterOneResult {
  outcome: RegisterOutcome;
  id?: number;
}

/** Per-request timeout and retry policy; the defaults are 10 s, 3 retries, 500 ms base backoff. */
export interface HttpOptions {
  timeoutMs?: number;
  retries?: number;
  retryBaseMs?: number;
  /** Epoch ms after which no further call is made. Set by registerAll from `deadlineMs`. */
  deadlineAt?: number;
}

export interface RegisterAllOptions {
  registryUrl: string;
  schemaDir: string;
  subjectPrefix?: string;
  log?: (line: string) => void;
  http?: HttpOptions;
  /** Total time for the whole run in ms (default 60000, env AVRO_REGISTER_DEADLINE_MS). */
  deadlineMs?: number;
}

export interface RegisterAllResult {
  results: Array<{ subject: string; outcome: RegisterOutcome | 'error'; id?: number; error?: string }>;
  ok: boolean;
}

export const COMPATIBILITY: 'BACKWARD';
export const DEFAULTS: Required<Omit<HttpOptions, 'deadlineAt'>>;
export const DEFAULT_DEADLINE_MS: number;
export function loadSchemas(dir: string, prefix?: string): SchemaEntry[];
export function registerOne(
  baseUrl: string,
  entry: { subject: string; schema: string },
  http?: HttpOptions,
): Promise<RegisterOneResult>;
export function registerAll(options: RegisterAllOptions): Promise<RegisterAllResult>;
