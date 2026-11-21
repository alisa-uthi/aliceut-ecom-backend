import { Injectable, type LoggerService } from '@nestjs/common';

import { correlationStorage } from './correlation-context';
import { buildSanitizer, DEFAULT_MAX_BODY_BYTES, DEFAULT_SENSITIVE_KEYS, type Sanitizer } from './log-sanitizer';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  fatal: 60, error: 50, warn: 40, info: 30, debug: 20, trace: 10,
};

export interface StructuredLoggerOptions {
  service: string;
  level?: LogLevel;
  sensitiveKeys?: ReadonlySet<string>;
  maxBodyBytes?: number;
  /** Output sink; defaults to one JSON line on stdout (collected by Alloy). */
  write?: (line: string) => void;
}

/** One JSON object per line with the mandatory envelope of observability.md 3. */
@Injectable()
export class StructuredLogger implements LoggerService {
  private readonly service: string;
  private readonly threshold: number;
  private readonly sanitize: Sanitizer;
  private readonly write: (line: string) => void;

  constructor(options: StructuredLoggerOptions) {
    this.service = options.service;
    this.threshold = LEVEL_RANK[options.level ?? 'info'];
    this.sanitize = buildSanitizer(
      options.sensitiveKeys ?? new Set(DEFAULT_SENSITIVE_KEYS),
      options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    );
    this.write = options.write ?? ((line: string): void => void process.stdout.write(`${line}\n`));
  }

  log(message: unknown, ...optional: unknown[]): void {
    this.emit('info', message, optional);
  }

  error(message: unknown, ...optional: unknown[]): void {
    this.emit('error', message, optional);
  }

  warn(message: unknown, ...optional: unknown[]): void {
    this.emit('warn', message, optional);
  }

  debug(message: unknown, ...optional: unknown[]): void {
    this.emit('debug', message, optional);
  }

  verbose(message: unknown, ...optional: unknown[]): void {
    this.emit('trace', message, optional);
  }

  fatal(message: unknown, ...optional: unknown[]): void {
    this.emit('fatal', message, optional);
  }

  private emit(level: LogLevel, message: unknown, optional: unknown[]): void {
    if (LEVEL_RANK[level] < this.threshold) {
      return;
    }
    // Nest's convention: the last string argument is the module (class) name.
    let module = 'App';
    const rest = [...optional];
    const last = rest[rest.length - 1];
    if (typeof last === 'string') {
      module = last;
      rest.pop();
    }
    const store = correlationStorage.getStore();
    const context = this.buildContext(rest);
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      module,
      correlationId: store?.correlationId ?? null,
      requestId: store?.correlationId ?? null,
      userId: store?.userId ?? null,
      message: this.renderMessage(message),
    };
    if (context !== undefined) {
      entry['context'] = context;
    }
    this.write(JSON.stringify(entry));
  }

  private renderMessage(message: unknown): string {
    if (typeof message === 'string') {
      return message;
    }
    if (message instanceof Error) {
      return message.message;
    }
    return JSON.stringify(this.sanitize(message)) ?? '';
  }

  /** Context is sanitised like any body: sensitive keys masked, oversize payloads truncated. */
  private buildContext(rest: unknown[]): unknown {
    if (rest.length === 0) {
      return undefined;
    }
    const mapped = rest.map((item) => (item instanceof Error ? { name: item.name, message: item.message, stack: item.stack } : item));
    return this.sanitize(mapped.length === 1 ? mapped[0] : mapped);
  }
}
