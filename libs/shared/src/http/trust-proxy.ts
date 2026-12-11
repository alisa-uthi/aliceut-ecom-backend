import { isIP } from 'node:net';

/** What Express `trust proxy` accepts from this API: a hop count, or a list of proxy addresses / CIDR ranges. */
export type TrustProxySetting = false | number | string[];

const CIDR = /^[0-9a-fA-F:.]+\/\d{1,3}$/;

function isProxyAddress(entry: string): boolean {
  if (isIP(entry) !== 0) {
    return true;
  }
  const [addr, bits] = entry.split('/');
  if (!CIDR.test(entry) || addr === undefined || bits === undefined) {
    return false;
  }
  const family = isIP(addr);
  return (family === 4 && Number(bits) <= 32) || (family === 6 && Number(bits) <= 128);
}

/**
 * Parses TRUST_PROXY. Unset, empty or `0` means "trust no proxy": `request.ip` is the socket peer and X-Forwarded-For is
 * ignored. A positive integer is the number of trusted proxy hops in front of the API. Otherwise a comma-separated list of
 * proxy IPs or CIDR ranges. `true` (trust every hop, so a client can name its own address) and any other word are refused at
 * boot rather than guessed at, because a wrong value here silently defeats every per-IP limit.
 */
export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = (raw ?? '').trim();
  if (value === '' || value === '0') {
    return false;
  }
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops > 10) {
      throw new Error('TRUST_PROXY hop count must be between 1 and 10');
    }
    return hops;
  }
  const entries = value.split(',').map((e) => e.trim());
  if (entries.some((e) => e === '' || !isProxyAddress(e))) {
    throw new Error('TRUST_PROXY must be a hop count (1-10) or a comma-separated list of proxy IPs or CIDR ranges; "true" is not allowed');
  }
  return entries;
}
