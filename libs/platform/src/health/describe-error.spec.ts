import { describeError, redactErrorText } from './describe-error';

describe('describeError', () => {
  it('should reduce a system error to syscall and code, dropping the address', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', syscall: 'connect' });

    expect(describeError(error)).toBe('connect ECONNREFUSED');
  });

  it('should find the system code on an AggregateError member and on a cause', () => {
    const inner = Object.assign(new Error('x'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' });

    expect(describeError(Object.assign(new AggregateError([inner]), {}))).toBe('getaddrinfo ENOTFOUND');
    expect(describeError(new Error('outer', { cause: inner }))).toBe('getaddrinfo ENOTFOUND');
  });

  it('should emit only the class name for a named driver error, never its message (C5e)', () => {
    const error = Object.assign(new Error('password authentication failed for user "aliceut_app" at db:5432'), {
      name: 'KafkaJSConnectionError',
    });

    expect(describeError(error)).toBe('KafkaJSConnectionError');
  });

  it.each([
    ['a plain Error carrying free text', new Error('secret=hunter2 host=db.internal token abc')],
    ['a string', 'plain text failure'],
    ['undefined', undefined],
    ['an object', { message: 'password=hunter2' }],
  ])('should emit only the fixed generic reason for %s', (_label, error) => {
    expect(describeError(error)).toBe('probe failed');
  });

  it('should not echo an error name that is not a class-style label', () => {
    const odd = Object.assign(new Error('x'), { name: 'postgres://user:pw@host/db' });

    expect(describeError(odd)).toBe('probe failed');
  });

  it('should never contain a fragment of an arbitrary message, however it is shaped', () => {
    const messages = ['user=admin password=pw', 'mongodb://root:pw@mongo:27017/db', '10.1.2.3:9092 refused', 'role "app" does not exist'];

    for (const message of messages) {
      expect(describeError(new Error(message))).toBe('probe failed');
    }
  });
});

describe('redactErrorText', () => {
  it('should strip urls, host:port pairs and ip addresses from caller-controlled text', () => {
    const text = redactErrorText('failed to reach mongodb://root:pw@mongo:27017/db via 10.1.2.3 and kafka:9092');

    expect(text).not.toMatch(/mongodb:|pw|10\.1\.2\.3|kafka:9092|27017/);
  });
});
