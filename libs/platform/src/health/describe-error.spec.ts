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

  it('should strip urls, host:port pairs and ip addresses from free text', () => {
    const text = redactErrorText('failed to reach mongodb://root:pw@mongo:27017/db via 10.1.2.3 and kafka:9092');

    expect(text).not.toMatch(/mongodb:|pw|10\.1\.2\.3|kafka:9092|27017/);
  });

  it('should truncate to 200 characters and have a fallback for an empty or non-error value', () => {
    expect(describeError(new Error('a '.repeat(400)))).toHaveLength(200);
    expect(describeError(undefined)).toBe('probe failed');
    expect(describeError('plain text failure')).toBe('plain text failure');
  });
});
