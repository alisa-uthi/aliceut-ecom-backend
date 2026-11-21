import { registerAs } from '@nestjs/config';

import { DEFAULT_MAX_BODY_BYTES, MAX_ALLOWED_BODY_BYTES, parseSensitiveKeys } from './log-sanitizer';

export interface LogConfig {
  sensitiveKeys: string[];
  maxBodyLogBytes: number;
}

export function buildLogConfig(env: Readonly<Record<string, string | undefined>>): LogConfig {
  const rawMax = env['LOG_MAX_BODY_BYTES'];
  const parsed = rawMax === undefined ? Number.NaN : Number.parseInt(rawMax, 10);
  const requested = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_BODY_BYTES;
  return {
    sensitiveKeys: [...parseSensitiveKeys(env['LOG_SENSITIVE_KEYS'])],
    // A log line is not a place to store a payload: clamp whatever the operator asked for.
    maxBodyLogBytes: Math.min(requested, MAX_ALLOWED_BODY_BYTES),
  };
}

/** Namespaced `log` config (observability.md 2): keys and size limit come from the environment. */
export const logConfig = registerAs('log', () => buildLogConfig(process.env));
