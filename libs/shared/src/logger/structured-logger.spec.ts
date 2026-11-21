import { getCorrelationId, runWithCorrelation, setCurrentUserId } from './correlation-context';
import { StructuredLogger, type LogLevel } from './structured-logger';

function makeLogger(level?: LogLevel): { logger: StructuredLogger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  const logger = new StructuredLogger({
    service: 'aliceut-api',
    ...(level ? { level } : {}),
    write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { logger, lines };
}

describe('StructuredLogger', () => {
  it('should emit the mandatory envelope fields as one JSON object', () => {
    const { logger, lines } = makeLogger();

    runWithCorrelation('corr-1', () => {
      setCurrentUserId('user-1');
      logger.log('Order placed', { orderId: 'o-1', totalAmount: '199.99', currency: 'THB' }, 'OrdersService');
    });

    expect(lines[0]).toMatchObject({
      level: 'info',
      service: 'aliceut-api',
      module: 'OrdersService',
      correlationId: 'corr-1',
      requestId: 'corr-1',
      userId: 'user-1',
      message: 'Order placed',
      context: { orderId: 'o-1', totalAmount: '199.99', currency: 'THB' },
    });
    expect(typeof lines[0]?.['timestamp']).toBe('string');
  });

  it('should emit null correlation and user outside any context', () => {
    const { logger, lines } = makeLogger();

    logger.warn('boot');

    expect(lines[0]).toMatchObject({ level: 'warn', correlationId: null, userId: null, module: 'App' });
    expect(lines[0]).not.toHaveProperty('context');
  });

  it('should mask sensitive keys in context', () => {
    const { logger, lines } = makeLogger();

    logger.log('login', { email: 'a@b.c', password: 'hunter2', nested: { refresh_token: 'abc' } });

    expect(JSON.stringify(lines[0])).not.toContain('hunter2');
    expect(lines[0]?.['context']).toEqual({ email: 'a@b.c', password: '[Redacted]', nested: { refresh_token: '[Redacted]' } });
  });

  it('should honour the level threshold', () => {
    const { logger, lines } = makeLogger('error');

    logger.log('info');
    logger.debug('debug');
    logger.verbose('trace');
    logger.warn('warn');
    logger.error('boom');
    logger.fatal('dead');

    expect(lines.map((l) => l['level'])).toEqual(['error', 'fatal']);
  });

  it('should log an Error message as text and an Error argument as context', () => {
    const { logger, lines } = makeLogger();

    logger.error(new Error('db down'), new Error('cause'));

    expect(lines[0]).toMatchObject({ message: 'db down', context: { name: 'Error', message: 'cause' } });
  });

  it('should render non-string messages and multi-context calls', () => {
    const { logger, lines } = makeLogger();

    logger.log({ password: 'x', k: 1 }, { a: 1 }, { b: 2 });

    expect(lines[0]?.['message']).toBe('{"password":"[Redacted]","k":1}');
    expect(lines[0]?.['context']).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('should write to stdout by default', () => {
    const spy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      new StructuredLogger({ service: 's' }).log('hello');

      expect(spy).toHaveBeenCalledWith(expect.stringContaining('"message":"hello"'));
    } finally {
      spy.mockRestore();
    }
  });
});

describe('correlation context', () => {
  it('should expose the id only inside the run and ignore setCurrentUserId outside it', () => {
    setCurrentUserId('ignored');

    expect(getCorrelationId()).toBeUndefined();
    expect(runWithCorrelation('c-9', () => getCorrelationId())).toBe('c-9');
  });
});
