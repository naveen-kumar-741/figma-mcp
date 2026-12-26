/**
 * Tests for the IP allowlist
 */
import { parseIpAllowlist } from '../src/ip-allowlist.js';

describe('parseIpAllowlist', () => {
  it.each([undefined, '', ' , '])('returns null for an empty list (%p)', (value) => {
    expect(parseIpAllowlist(value)).toBeNull();
  });

  // The example from .env.example, plus an IPv6 range
  const list = parseIpAllowlist('127.0.0.1, ::1, 10.0.0.0/8, 192.168.1.0/24, 2001:db8::/32')!;

  it.each([
    '127.0.0.1', '::1',
    '10.0.0.0', '10.255.255.255',
    '192.168.1.200',
    '2001:db8:1::5',
    '::ffff:10.1.2.3', // How an IPv4 client appears on an IPv6 socket
  ])('allows %s', (ip) => {
    expect(list.allows(ip)).toBe(true);
  });

  it.each([
    '127.0.0.2', '::2',
    '9.255.255.255', '11.0.0.0',
    '192.168.2.1',
    '2001:db9::1',
    '::ffff:11.0.0.1',
    'unknown', '',
  ])('denies %p', (ip) => {
    expect(list.allows(ip)).toBe(false);
  });

  it.each([
    '10.0.0.0/', '10.0.0.0/33', '10.0.0.0/-1', '10.0.0.0/8/8', '10.0.0.0/x', '2001:db8::/129', '10.0.0', 'localhost',
  ])('reports the invalid entry %p and allows nothing for it', (entry) => {
    const invalid = parseIpAllowlist(entry)!;
    expect(invalid.invalidEntries).toEqual([entry]);
    expect(invalid.allows('10.0.0.1')).toBe(false);
  });

  it('keeps valid entries when another one is invalid', () => {
    const mixed = parseIpAllowlist('nonsense,10.0.0.0/8')!;
    expect(mixed.invalidEntries).toEqual(['nonsense']);
    expect(mixed.allows('10.0.0.1')).toBe(true);
  });
});
