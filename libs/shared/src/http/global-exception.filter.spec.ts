import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
  type ArgumentsHost,
  type LoggerService,
} from '@nestjs/common';

import { GlobalExceptionFilter } from './global-exception.filter';
import { AppError } from '../errors/app-error';
import { InvalidCursorError, NotFoundError, ServiceBusyError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError } from '../errors/shared-errors';


class CurrencyScaleUnavailableError extends AppError {
  readonly code = 'CURRENCY_SCALE_UNAVAILABLE';

  constructor(currencyCode: string) {
    super('Currency configuration is unavailable. Please try again later.', {
      currencyCode,
      diagnosis: 'pricing.currency is unseeded or CurrencyScaleCache has not refreshed',
      password: 'must-be-masked',
    });
  }
}

class UnmappedError extends AppError {
  readonly code = 'NOT_IN_MAP';
}

type Mocked = jest.Mocked<Pick<LoggerService, 'error' | 'log' | 'warn'>>;

function setup(now: () => number = Date.now): {
  logger: Mocked;
  run: (e: unknown) => { status: number; body: Record<string, unknown> };
} {
  const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
  const filter = new GlobalExceptionFilter(logger, { now });
  const run = (e: unknown): { status: number; body: Record<string, unknown> } => {
    let status = 0;
    let body: Record<string, unknown> = {};
    const response = {
      locals: {},
      status: (s: number) => {
        status = s;
        return { json: (b: Record<string, unknown>) => (body = b) };
      },
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ method: 'GET', url: '/x' }) }),
    } as unknown as ArgumentsHost;
    filter.catch(e, host);
    return { status, body };
  };
  return { logger, run };
}

function loggedLine(logger: Mocked): Record<string, unknown> {
  return logger.error.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe('GlobalExceptionFilter response-body hand-off (ADR-0032)', () => {
  /** Runs the filter against a response with a real `locals` object, as Express provides. */
  function runWithLocals(exception: unknown, options?: ConstructorParameters<typeof GlobalExceptionFilter>[1]): {
    logger: Mocked;
    status: number;
    sent: unknown;
    locals: Record<string, unknown>;
  } {
    const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    const locals: Record<string, unknown> = {};
    let status = 0;
    let sent: unknown;
    const response = {
      locals,
      status: (s: number) => ((status = s), { json: (b: unknown) => (sent = b) }),
    };
    const host = { switchToHttp: () => ({ getResponse: () => response }) } as unknown as ArgumentsHost;
    new GlobalExceptionFilter(logger, options).catch(exception, host);
    return { logger, status, sent, locals };
  }

  it('should leave the sanitised 400 body on res.locals for pino-http, validation errors included', () => {
    const { locals, sent } = runWithLocals(
      new BadRequestException({
        statusCode: 400,
        error: 'BAD_REQUEST',
        message: 'Validation failed',
        errors: [{ field: 'email', message: 'email must be an email' }],
      }),
    );

    expect(locals['responseBody']).toEqual(sent);
    expect(locals['responseBody']).toMatchObject({ statusCode: 400, error: 'BAD_REQUEST', errors: [{ field: 'email' }] });
  });

  it('should leave a 404 body and write no log line of its own', () => {
    const { locals, logger } = runWithLocals(new NotFoundException());

    expect(locals['responseBody']).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('should leave the generic 500 body on res.locals and keep the diagnosis as the only own line', () => {
    const { locals, logger } = runWithLocals(new Error('select * from secret_table'));

    expect(locals['responseBody']).toEqual({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' });
    expect(JSON.stringify(locals)).not.toMatch(/secret_table|stack/);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    const diagnosis = (logger.error.mock.calls[0]?.[0] as Record<string, unknown>)['context'] as Record<string, unknown>;
    expect(diagnosis['stack']).toBeDefined();
    expect(JSON.stringify(diagnosis)).toContain('secret_table');
  });

  it('should mask a sensitive key inside the stored body', () => {
    const { locals } = runWithLocals(new BadRequestException({ statusCode: 400, message: 'Validation failed', errors: [], token: 'abc-secret' }));

    expect(JSON.stringify(locals)).not.toContain('abc-secret');
  });

  it('should honour a configured size limit', () => {
    const { locals } = runWithLocals(new BadRequestException({ statusCode: 400, message: 'x'.repeat(300) }), { maxBodyLogBytes: 64 });

    expect(locals['responseBody']).toMatchObject({ _truncated: true });
  });

  it('should still answer when res.locals is missing', () => {
    const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    let status = 0;
    const host = {
      switchToHttp: () => ({ getResponse: () => ({ status: (s: number) => ((status = s), { json: () => undefined }) }) }),
    } as unknown as ArgumentsHost;

    expect(() => new GlobalExceptionFilter(logger).catch(new NotFoundException(), host)).not.toThrow();
    expect(status).toBe(404);
  });

  it('should still answer when the sanitiser throws', () => {
    const throwing = { get ['x'](): never { throw new Error('boom'); } };
    const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    const locals: Record<string, unknown> = {};
    let status = 0;
    const host = {
      switchToHttp: () => ({ getResponse: () => ({ locals, status: (s: number) => ((status = s), { json: () => undefined }) }) }),
    } as unknown as ArgumentsHost;

    expect(() => new GlobalExceptionFilter(logger).catch(new HttpException(throwing as never, 404), host)).not.toThrow();
    expect(status).toBe(404);
  });
});

describe('GlobalExceptionFilter', () => {
  describe('error codes are upper-snake (ADR-0030)', () => {
    it.each([
      [new BadRequestException('bad'), 400, 'BAD_REQUEST'],
      [new UnauthorizedException(), 401, 'UNAUTHORIZED'],
      [new ForbiddenException(), 403, 'FORBIDDEN'],
      [new NotFoundException(), 404, 'NOT_FOUND'],
      [new ConflictException(), 409, 'CONFLICT'],
      [new UnprocessableEntityException(), 422, 'UNPROCESSABLE'],
      [new HttpException('slow down', 429), 429, 'TOO_MANY_REQUESTS'],
      [new ServiceUnavailableException(), 503, 'SERVICE_UNAVAILABLE'],
      [new BadGatewayException(), 502, 'BAD_GATEWAY'],
      [new HttpException('teapot', 418), 418, 'HTTP_418'],
    ])('should map %p to %i %s', (exception, status, code) => {
      const out = setup().run(exception);

      expect(out.status).toBe(status);
      expect(out.body['error']).toBe(code);
      expect(out.body['statusCode']).toBe(status);
    });

    it('should emit an AppError its own code', () => {
      expect(setup().run(new NotFoundError('Product not found.')).body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Product not found.',
      });
      expect(setup().run(new InvalidCursorError()).body['error']).toBe('INVALID_CURSOR');
    });

    it('should emit INTERNAL_SERVER_ERROR for an unknown error', () => {
      expect(setup().run(new Error('boom')).body).toEqual({
        statusCode: 500,
        error: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred.',
      });
    });

    it('should normalise a 4xx http-errors style exception (body-parser)', () => {
      const out = setup().run(Object.assign(new Error('too large at /srv/node_modules/raw-body'), { status: 413 }));

      expect(out).toEqual({
        status: 413,
        body: { statusCode: 413, error: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' },
      });
    });
  });

  describe('AppError', () => {
    it('should return 400 for a malformed cursor and 422 for an unmapped code', () => {
      expect(setup().run(new InvalidCursorError()).status).toBe(400);
      expect(setup().run(new UnmappedError('Nope.')).status).toBe(422);
    });

    it('should warn when a code is missing from the status map', () => {
      const { run, logger } = setup();

      run(new UnmappedError('Nope.'));

      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ context: { code: 'NOT_IN_MAP' } }));
    });

    it('should log operator context for a 5xx AppError, masked, and never return it', () => {
      const { run, logger } = setup();

      const out = run(new CurrencyScaleUnavailableError('JPY'));

      expect(out.status).toBe(500);
      expect(out.body).toEqual({
        statusCode: 500,
        error: 'CURRENCY_SCALE_UNAVAILABLE',
        message: 'Currency configuration is unavailable. Please try again later.',
      });
      expect(JSON.stringify(out.body)).not.toContain('pricing.currency');
      const line = JSON.stringify(loggedLine(logger));
      expect(line).toContain('currencyCode');
      expect(line).toContain('pricing.currency');
      expect(line).not.toContain('must-be-masked');
    });
  });

  describe('ServiceUnavailableError', () => {
    it('should answer 503 SERVICE_UNAVAILABLE and return its public data but never its context', () => {
      const { run } = setup();
      const report = { status: 'down', checks: { postgres: { state: 'down', fatal: true, reason: 'timeout' } } };

      const out = run(new ServiceUnavailableError(undefined, report, { internal: 'conn-string-here' }));

      expect(out.status).toBe(503);
      expect(out.body).toEqual({
        statusCode: 503,
        error: 'SERVICE_UNAVAILABLE',
        message: 'One or more required dependencies are unavailable',
        data: report,
      });
      expect(JSON.stringify(out.body)).not.toContain('conn-string-here');
    });

    it('should omit data when none was given, and map the code with no unmapped-code warning', () => {
      const { run, logger } = setup();

      const out = run(new ServiceUnavailableError('Try later.'));

      expect(out.body).toEqual({ statusCode: 503, error: 'SERVICE_UNAVAILABLE', message: 'Try later.' });
      expect(logger.warn).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'AppError code missing from APP_ERROR_STATUS_MAP' }));
    });

    it('should log it at warn, never error: a down dependency probed every few seconds must not flood error logs (C5f)', () => {
      const { run, logger } = setup();

      const out = run(new ServiceUnavailableError(undefined, { status: 'down' }, { internal: 'x' }));

      expect(out.status).toBe(503);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ message: 'Service unavailable' }));
    });
  });

  describe('unknown errors', () => {
    it('should never leak a stack trace, SQL or the message of an unknown error', () => {
      const { run, logger } = setup();
      const err = new Error('select * from identity.user where password_hash = $1 failed at /srv/app/dist/x.js:10');

      const out = run(err);

      expect(JSON.stringify(out.body)).not.toMatch(/select|identity|password_hash|\/srv|at .*\.js|stack/i);
      const context = loggedLine(logger)['context'] as Record<string, unknown>;
      expect(context['errorMessage']).toBe(err.message);
      expect(context['stack']).toBe(err.stack);
    });

    it('should return a generic 500 for a thrown non-Error and log what was thrown', () => {
      const { run, logger } = setup();

      expect(run('boom').body).toMatchObject({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR' });
      expect(JSON.stringify(loggedLine(logger))).toContain('boom');
    });

    it('should treat a 5xx-status plain error as an internal error', () => {
      expect(setup().run(Object.assign(new Error('x'), { status: 503 })).status).toBe(500);
    });

    it('should not let a throwing logger break the response', () => {
      const { run, logger } = setup();
      logger.error.mockImplementation(() => {
        throw new Error('sink closed');
      });

      expect(run(new Error('x')).status).toBe(500);
    });
  });

  describe('repeated 5xx stacks', () => {
    it('should log every occurrence but the stack once per window per signature', () => {
      let clock = 0;
      const { run, logger } = setup(() => clock);

      run(new Error('db down'));
      run(new Error('db down'));
      clock = 61_000;
      run(new Error('db down'));
      run(new Error('other'));

      const stacks = logger.error.mock.calls.map(
        (c) => ((c[0] as Record<string, unknown>)['context'] as Record<string, unknown>)['stack'] !== undefined,
      );
      expect(logger.error).toHaveBeenCalledTimes(4);
      expect(stacks).toEqual([true, false, true, true]);
    });
  });

  describe('HttpException', () => {
    it('should keep a validation envelope with its errors array and take the real status', () => {
      const exception = new BadRequestException({
        statusCode: 200,
        error: 'BAD_REQUEST',
        message: 'Validation failed',
        errors: [{ field: 'email', message: 'email must be an email' }],
      });

      expect(setup().run(exception)).toEqual({
        status: 400,
        body: {
          statusCode: 400,
          error: 'BAD_REQUEST',
          message: 'Validation failed',
          errors: [{ field: 'email', message: 'email must be an email' }],
        },
      });
    });

    it('should hide the body of a 5xx that already looks like an envelope, and log it', () => {
      const { run, logger } = setup();

      const out = run(new HttpException({ statusCode: 500, message: 'connect ECONNREFUSED 10.0.0.5:5432' }, 500));

      expect(out.body).toEqual({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' });
      expect(JSON.stringify(out.body)).not.toContain('ECONNREFUSED');
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('should log a 5xx HttpException with a string body and hide its detail', () => {
      const { run, logger } = setup();

      const out = run(new HttpException('upstream stack trace here', 503));

      expect(out.body['message']).toBe('Service Unavailable');
      expect(logger.error).toHaveBeenCalled();
    });

    it('should normalise a Nest 404 and keep a string message', () => {
      expect(setup().run(new HttpException('Cannot GET /x', 404)).body).toEqual({
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Cannot GET /x',
      });
    });

    it('should fall back to exception.message for a 4xx with an unrecognised object body', () => {
      const out = setup().run(new HttpException({ weird: true }, 409));

      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('CONFLICT');
    });
  });
});

describe('GlobalExceptionFilter: Retry-After from an AppError', () => {
  const run = (error: unknown): { status: number; headers: Record<string, string>; body: unknown } => {
    const headers: Record<string, string> = {};
    let status = 0;
    let body: unknown;
    const response = {
      locals: {},
      setHeader: (k: string, v: string) => (headers[k] = v),
      status: (s: number) => ((status = s), { json: (b: unknown) => (body = b) }),
    };
    const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    new GlobalExceptionFilter(logger).catch(error, { switchToHttp: () => ({ getResponse: () => response }) } as never);
    return { status, headers, body };
  };

  it('should send Retry-After on a 429 and on a busy 503', () => {
    const limited = run(new TooManyRequestsError('Too many requests. Try again later.', 41));
    const busy = run(new ServiceBusyError(2));

    expect(limited.status).toBe(429);
    expect(limited.headers['Retry-After']).toBe('41');
    expect(busy.status).toBe(503);
    expect(busy.headers['Retry-After']).toBe('2');
    expect(busy.body).toMatchObject({ statusCode: 503, error: 'SERVICE_UNAVAILABLE' });
  });

  it('should send no Retry-After for an error that has none', () => {
    expect(run(new UnauthorizedError('x')).headers['Retry-After']).toBeUndefined();
  });
});
