import { parseTrustProxy } from './trust-proxy';

describe('parseTrustProxy', () => {
  it('should trust no proxy when unset, blank or 0', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('  ')).toBe(false);
    expect(parseTrustProxy('0')).toBe(false);
  });

  it('should read a positive integer as a hop count', () => {
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('2')).toBe(2);
  });

  it('should read a comma-separated list of IPs and CIDRs, IPv6 included', () => {
    expect(parseTrustProxy('10.0.0.0/8, 192.168.1.5,2001:db8::/32')).toEqual(['10.0.0.0/8', '192.168.1.5', '2001:db8::/32']);
  });

  it.each(['true', 'TRUE', 'false', 'loopback', '10.0.0.0/33', '10.0.0.1,', '300.1.1.1', '11', '-1', '1.5'])('should refuse %p at boot', (raw) => {
    expect(() => parseTrustProxy(raw)).toThrow('TRUST_PROXY');
  });
});
