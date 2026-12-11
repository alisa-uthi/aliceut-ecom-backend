import { isIP } from 'node:net';

/**
 * The address a per-client counter is keyed on. IPv4 is used as is. IPv6 is keyed on its /64 prefix: one subscriber is
 * normally handed a whole /64, so keying on the full address would let a single client rotate through 2^64 addresses and
 * never meet its limit. An IPv4-mapped IPv6 address (::ffff:a.b.c.d) is keyed as the IPv4 address.
 */
export function clientKey(ip: string | undefined): string {
  if (ip === undefined || ip === '') {
    return 'unknown';
  }
  const address = (ip.split('%')[0] ?? ip).toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped?.[1] !== undefined && isIP(mapped[1]) === 4) {
    return mapped[1];
  }
  if (isIP(address) !== 6) {
    return isIP(address) === 4 ? address : 'unknown';
  }
  const groups = expandIpv6(address);
  return groups === null ? 'unknown' : `${groups.slice(0, 4).join(':')}::/64`;
}

function expandIpv6(address: string): string[] | null {
  let text = address;
  // An embedded IPv4 tail (::1.2.3.4 style) becomes two hex groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail !== null) {
    const [a, b, c, d] = tail.slice(1).map(Number) as [number, number, number, number];
    text = text.slice(0, tail.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':');
  const rest = halves[1] === undefined || halves[1] === '' ? [] : halves[1].split(':');
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) {
    return null;
  }
  return [...head, ...Array<string>(fill).fill('0'), ...rest].map((g) => g.replace(/^0+(?=.)/, ''));
}
