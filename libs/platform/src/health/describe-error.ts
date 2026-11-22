import { REASON_MAX_LENGTH } from './health.types';

const SYSTEM_CODE = /^E[A-Z0-9_]+$/;
const MAX_CAUSE_DEPTH = 5;
/** A class-style error name carries no instance data: `KafkaJSConnectionError`, not a message. */
const SAFE_ERROR_NAME = /^[A-Z][A-Za-z0-9]{2,60}$/;
const GENERIC_REASON = 'probe failed';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A Node system error code such as ECONNREFUSED, on the error, its cause chain or an AggregateError. */
function findSystemError(error: unknown, depth = 0): { code: string; syscall: string | undefined } | undefined {
  if (!isRecord(error) || depth > MAX_CAUSE_DEPTH) {
    return undefined;
  }
  const code = error['code'];
  if (typeof code === 'string' && SYSTEM_CODE.test(code)) {
    const syscall = error['syscall'];
    return { code, syscall: typeof syscall === 'string' ? syscall : undefined };
  }
  const nested: unknown[] = [error['cause'], ...(Array.isArray(error['errors']) ? (error['errors'] as unknown[]) : [])];
  for (const candidate of nested) {
    const found = findSystemError(candidate, depth + 1);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * Strips anything that can identify an endpoint or a principal from text the CALLER controls (a
 * probe composing its own reason). It is not applied to unknown driver errors: see describeError.
 */
export function redactErrorText(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, '')
    .replace(/\b[\w.-]+:\d{2,5}\b/g, '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '')
    .replace(/\b(user|role|database|db)\b\s*=?\s*["']?[^\s"',;]+["']?/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The `reason` for a failed probe (health.md: truncated to 200 characters, never a connection
 * string, credential or stack trace). Only two shapes are ever emitted:
 *
 * - a Node system error code, which is safe by construction: `connect ECONNREFUSED`;
 * - the error CLASS name (`KafkaJSConnectionError`) or the fixed text `probe failed`.
 *
 * Free-form error text is never emitted. A driver message can carry a user, a database, a host or
 * a fragment of a connection string in a shape no redaction pattern anticipates, and a public
 * endpoint must not depend on every pattern being complete.
 */
export function describeError(error: unknown): string {
  const system = findSystemError(error);
  if (system) {
    return `${system.syscall ?? 'probe'} ${system.code}`.slice(0, REASON_MAX_LENGTH);
  }
  const name = error instanceof Error ? error.name : undefined;
  if (name !== undefined && name !== 'Error' && SAFE_ERROR_NAME.test(name)) {
    return name.slice(0, REASON_MAX_LENGTH);
  }
  return GENERIC_REASON;
}
