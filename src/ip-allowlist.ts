/**
 * IP allowlist of exact addresses and CIDR ranges, for IPv4 and IPv6.
 */

import { BlockList, isIP } from 'node:net';

export interface IpAllowlist {
  allows(ip: string): boolean;
  /** Entries that are not a valid address or range. They allow nothing. */
  invalidEntries: string[];
}

const family = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/**
 * Parse a comma-separated list such as "127.0.0.1,::1,10.0.0.0/8"
 * @returns null when the list is empty, meaning no allowlist is configured
 */
export function parseIpAllowlist(value: string | undefined): IpAllowlist | null {
  const entries = value?.split(',').map(entry => entry.trim()).filter(Boolean) ?? [];
  if (entries.length === 0) return null;

  const list = new BlockList(); // Node's address matcher, used here to allow
  const invalidEntries: string[] = [];

  for (const entry of entries) {
    const [, address, prefix] = entry.match(/^([^/]+)(?:\/(\d{1,3}))?$/) ?? [];
    const maxPrefix = address && isIP(address) === 6 ? 128 : 32;

    if (!address || !isIP(address) || Number(prefix ?? 0) > maxPrefix) {
      invalidEntries.push(entry);
    } else if (prefix === undefined) {
      list.addAddress(address, family(address));
    } else {
      list.addSubnet(address, Number(prefix), family(address));
    }
  }

  return {
    allows: ip => isIP(ip) !== 0 && list.check(ip, family(ip)),
    invalidEntries,
  };
}
