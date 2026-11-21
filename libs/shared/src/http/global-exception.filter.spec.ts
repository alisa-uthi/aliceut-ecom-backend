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
import { InvalidCursorError, NotFoundError } from '../errors/shared-errors';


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

function responseLines(logger: Mocked): Array<Record<string, unknown>> {
  return logger.log.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((l) => l['message'] === 'Response');
}

describe('GlobalExceptionFilter error-response logging', () => {
  function runWithRequest(exception: unknown, url = '/api/v1/x?code=abc&q=1'): { logger: Mocked; status: number } {
    const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    const filter = new GlobalExceptionFilter(logger);
    let status = 0;
    const response = { status: (s: number) => ((status = s), { json: () => undefined }) };
    const host = {
      switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ method: 'POST', url }) }),
    } as unknown as ArgumentsHost;
    filter.catch(exception, host);
    return { logger, status };
  }

  it('should log a 400 validation error body in the response shape, with its errors array', () => {
    const { logger } = runWithRequest(
      new BadRequestException({
        statusCode: 400,
        error: 'BAD_REQUEST',
        message: 'Validation failed',
        errors: [{ field: 'email', message: 'email must be an email' }],
      }),
    );

    expect(responseLines(logger)[0]).toEqual({
      message: 'Response',
      direction: 'outgoing',
      method: 'POST',
      url: '/api/v1/x?code=[Redacted]&q=1',
      statusCode: 400,
      body: {
        statusCode: 400,
        error: 'BAD_REQUEST',
        message: 'Validation failed',
        errors: [{ field: 'email', message: 'email must be an email' }],
      },
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('should log a 404 response line and no error-level line', () => {
    const { logger } = runWithRequest(new NotFoundException());

    expect(responseLines(logger)[0]).toMatchObject({ statusCode: 404, body: { error: 'NOT_FOUND' } });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('should log a 500 as two distinct lines: the operator diagnosis and the client-facing response', () => {
    const { logger } = runWithRequest(new Error('select * from secret_table'));

    const [line] = responseLines(logger);
    expect(line).toMatchObject({
      statusCode: 500,
      body: { statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' },
    });
    // The response line is what the client saw: no stack, no internal message.
    expect(JSON.stringify(line)).not.toMatch(/secret_table|stack/);
    // The diagnosis, stack included, is the single error-level line.
    expect(logger.error).toHaveBeenCalledTimes(1);
    const diagnosis = (logger.error.mock.calls[0]?.[0] as Record<string, unknown>)['context'] as Record<string, unknown>;
    expect(diagnosis['stack']).toBeDefined();
    expect(JSON.stringify(diagnosis)).toContain('secret_table');
  });

  it('should mask a sensitive key inside the logged error body', () => {
    const { logger } = runWithRequest(
      new BadRequestException({ statusCode: 400, message: 'Validation failed', errors: [], token: 'abc-secret' }),
    );

    expect(JSON.stringify(responseLines(logger))).not.toContain('abc-secret');
  });

  it('should still answer when the request is unavailable or the logger throws', () => {
    const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    logger.log.mockImplementation(() => {
      throw new Error('sink closed');
    });
    let status = 0;
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: (s: number) => ((status = s), { json: () => undefined }) }),
        getRequest: () => undefined,
      }),
    } as unknown as ArgumentsHost;

    expect(() => new GlobalExceptionFilter(logger).catch(new NotFoundException(), host)).not.toThrow();
    expect(status).toBe(404);
  });

  it('should log a request-less error with no method or url', () => {
    const logger: Mocked = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    const host = {
      switchToHttp: () => ({ getResponse: () => ({ status: () => ({ json: () => undefined }) }), getRequest: () => undefined }),
    } as unknown as ArgumentsHost;

    new GlobalExceptionFilter(logger).catch(new NotFoundException(), host);

    expect(responseLines(logger)[0]).toMatchObject({ statusCode: 404, method: undefined, url: undefined });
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
