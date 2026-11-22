export interface CheckResult {
  ok: boolean;
  reason?: string;
}

export const DEFAULT_SCHEMA_DIR: string;
export const DEFAULT_OUT: string;
export function generate(schemaDir?: string): string;
export function check(schemaDir?: string, out?: string): CheckResult;
