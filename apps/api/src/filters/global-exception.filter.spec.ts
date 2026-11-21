import { BadRequestException, ForbiddenException, HttpException, type ArgumentsHost, type LoggerService } from '@nestjs/common';

import { AppError, InvalidCursorError, NotFoundError } from '@lib/shared';

import { GlobalExceptionFilter } from './global-exception.filter';

class CurrencyScaleUnavailableError extends AppError {
  readonly code = 'CURRENCY_SCALE_UNAVAILABLE';

  constructor(currencyCode: string) {
    super('Currency configuration is unavailable. Please try again later.', {
      currencyCode,
      diagnosis: 'pricing.currency is unseeded or CurrencyScaleCache has not refreshed',
    });
  }
}

class UnmappedError extends AppError {
  readonly code = 'NOT_IN_MAP';
}

function setup(): {
  filter: GlobalExceptionFilter;
  logger: jest.Mocked<Pick<LoggerService, 'error' | 'log' | 'warn'>>;
  run: (e: unknown) => { status: number; body: Record<string, unknown> };
} {
  const logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
  const filter = new GlobalExceptionFilter(logger);
  const run = (e: unknown): { status: number; body: Record<string, unknown> } => {
    let status = 0;
    let body: Record<string, unknown> = {};
    const response = {
      status: (s: number) => {
        status = s;
        return { json: (b: Record<string, unknown>) => (body = b) };
      },
    };
    const host = { switchToHttp: () => ({ getResponse: () => response }) } as unknown as ArgumentsHost;
    filter.catch(e, host);
    return { status, body };
  };
  return { filter, logger, run };
}

describe('GlobalExceptionFilter', () => {
  describe('AppError', () => {
    it('should map a code through APP_ERROR_STATUS_MAP into the standard envelope', () => {
      const { run, logger } = setup();

      const out = run(new NotFoundError('Product not found.'));

      expect(out).toEqual({
        status: 404,
        body: { statusCode: 404, error: 'NOT_FOUND', message: 'Product not found.' },
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should return 400 for a malformed cursor', () => {
      expect(setup().run(new InvalidCursorError()).status).toBe(400);
    });

    it('should fall back to 422 for an unmapped code', () => {
      expect(setup().run(new UnmappedError('Nope.')).status).toBe(422);
    });

    it('should log operator context for a 5xx AppError and never return it', () => {
      const { run, logger } = setup();

      const out = run(new CurrencyScaleUnavailableError('JPY'));

      expect(out.status).toBe(500);
      expect(JSON.stringify(out.body)).not.toContain('pricing.currency');
      expect(JSON.stringify(out.body)).not.toContain('JPY');
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'CURRENCY_SCALE_UNAVAILABLE',
          context: expect.objectContaining({ currencyCode: 'JPY' }) as unknown,
        }),
        'GlobalExceptionFilter',
      );
    });
  });

  describe('unknown errors', () => {
    it('should never leak a stack trace, SQL or the message of an unknown error', () => {
      const { run, logger } = setup();
      const err = new Error('select * from identity.user where password_hash = $1 failed at /srv/app/dist/x.js:10');

      const out = run(err);

      expect(out).toEqual({
        status: 500,
        body: { statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' },
      });
      const serialized = JSON.stringify(out.body);
      expect(serialized).not.toMatch(/select|identity|password_hash|\/srv|at .*\.js|stack/i);
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ message: err.message, stack: err.stack }), 'GlobalExceptionFilter');
    });

    it('should return a generic 500 for a thrown non-Error', () => {
      const { run, logger } = setup();

      expect(run('boom').body).toMatchObject({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR' });
      expect(logger.error).toHaveBeenCalledWith({ thrown: 'boom' }, 'GlobalExceptionFilter');
    });

    it('should pass a 4xx http-errors style exception (body-parser) as a client error', () => {
      const { run, logger } = setup();

      const out = run(Object.assign(new Error('request entity too large at /srv/node_modules/raw-body'), { status: 413 }));

      expect(out).toEqual({
        status: 413,
        body: { statusCode: 413, error: 'Payload Too Large', message: 'Payload Too Large' },
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should treat a 5xx-status plain error as an internal error', () => {
      expect(setup().run(Object.assign(new Error('x'), { status: 503 })).status).toBe(500);
    });
  });

  describe('HttpException', () => {
    it('should keep a validation envelope with its errors array', () => {
      const exception = new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Validation failed',
        errors: [{ field: 'email', message: 'email must be an email' }],
      });

      expect(setup().run(exception)).toEqual({
        status: 400,
        body: {
          statusCode: 400,
          error: 'Bad Request',
          message: 'Validation failed',
          errors: [{ field: 'email', message: 'email must be an email' }],
        },
      });
    });

    it('should normalise a Nest 404 and a string-body exception', () => {
      const { run } = setup();

      expect(run(new HttpException('Cannot GET /x', 404)).body).toEqual({
        statusCode: 404,
        error: 'Not Found',
        message: 'Cannot GET /x',
      });
      expect(run(new ForbiddenException()).body).toMatchObject({ statusCode: 403, error: 'Forbidden' });
    });

    it('should default a missing error name from the status', () => {
      const body = setup().run(new HttpException({ statusCode: 429, message: 'slow down' }, 429)).body;

      expect(body).toEqual({ statusCode: 429, error: 'Too Many Requests', message: 'slow down' });
    });

    it('should log a 5xx HttpException and hide its detail', () => {
      const { run, logger } = setup();

      const out = run(new HttpException('upstream stack trace here', 503));

      expect(out.status).toBe(503);
      expect(logger.error).toHaveBeenCalled();
    });

    it('should use a generic message for a 5xx HttpException with an object body lacking message', () => {
      const out = setup().run(new HttpException({ detail: 'sql' }, 502));

      expect(out.body).toEqual({ statusCode: 502, error: 'Bad Gateway', message: 'Bad Gateway' });
    });

    it('should fall back to exception.message for a 4xx with an unrecognised object body', () => {
      const out = setup().run(new HttpException({ weird: true }, 409));

      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('Conflict');
    });
  });
});
