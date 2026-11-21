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

export interface RegisterAllOptions {
  registryUrl: string;
  schemaDir: string;
  subjectPrefix?: string;
  log?: (line: string) => void;
}

export interface RegisterAllResult {
  results: Array<{ subject: string; outcome: RegisterOutcome | 'error'; id?: number; error?: string }>;
  ok: boolean;
}

export const COMPATIBILITY: 'BACKWARD';
export function loadSchemas(dir: string, prefix?: string): SchemaEntry[];
export function registerOne(baseUrl: string, entry: { subject: string; schema: string }): Promise<RegisterOneResult>;
export function registerAll(options: RegisterAllOptions): Promise<RegisterAllResult>;
