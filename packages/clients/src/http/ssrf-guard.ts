import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent, buildConnector } from 'undici';

// Every range that isn't a public unicast destination (IANA special-purpose registries, RFC 6890).
// A workflow URL may name any host, so these would reach the worker's own network: cloud metadata
// on 169.254.169.254, the database, the metrics port, other tenants' services (REQ-268, D-315).
const BLOCKED_V4: readonly [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

// IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) addresses are checked by the IPv4 inside
// them, below, so a mapped form can't dodge the v4 list. 6to4 and Teredo embed a v4 too and are
// legacy, so they are blocked whole.
const BLOCKED_V6: readonly [string, number][] = [
  ['::', 96],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

const blockedV4 = new BlockList();
for (const [net, prefix] of BLOCKED_V4) blockedV4.addSubnet(net, prefix, 'ipv4');
const blockedV6 = new BlockList();
for (const [net, prefix] of BLOCKED_V6) blockedV6.addSubnet(net, prefix, 'ipv6');

/** The eight hextets of an IPv6 address in any spelling, a dotted IPv4 tail included. */
function hextets(address: string): number[] | undefined {
  let text = address.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail?.[1] !== undefined) {
    const o = tail[1].split('.').map(Number);
    const [a = 0, b = 0, c = 0, d = 0] = o;
    text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':');
  const rest = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] ?? '').split(':')) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return undefined;
  const parts = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  const nums = parts.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return nums.some(Number.isNaN) ? undefined : nums;
}

/** The IPv4 inside an IPv4-mapped (::ffff:0:0/96) or NAT64 (64:ff9b::/96) address, or undefined. */
function embeddedV4(h: readonly number[]): string | undefined {
  const [h0, h1, h2, h3, h4, h5, h6 = 0, h7 = 0] = h;
  const mapped = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
  const nat64 = h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  if (!mapped && !nat64) return undefined;
  return [h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff].join('.');
}

/** True for any address that isn't public unicast; an unparseable string counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blockedV4.check(address, 'ipv4');
  // A zone id scopes the address to one interface, which only link-local and loopback use.
  if (family !== 6 || address.includes('%')) return true;
  const h = hextets(address);
  if (h === undefined) return true;
  const v4 = embeddedV4(h);
  if (v4 !== undefined) return blockedV4.check(v4, 'ipv4');
  return blockedV6.check(address, 'ipv6');
}

/** A connection the guard refused. The message names the host the URL gave, never the address. */
export class DestinationBlockedError extends Error {
  override readonly name = 'DestinationBlockedError';
  readonly code = 'RELAY_DESTINATION_BLOCKED';
  constructor(readonly host: string) {
    super(
      `destination ${host} is blocked: it is or resolves to a private, loopback, link-local or reserved address`,
    );
  }
}

/** One deny entry: a host name refused by name, or an address range refused after resolution. */
export type DenyEntry =
  | { readonly kind: 'host'; readonly host: string }
  | {
      readonly kind: 'net';
      readonly net: string;
      readonly prefix: number;
      readonly family: 'ipv4' | 'ipv6';
    };

/** A host name, an address (brackets allowed for v6) or a CIDR; undefined for anything else. */
export function parseDenyEntry(raw: string): DenyEntry | undefined {
  const text = bare(raw.trim());
  const slash = text.indexOf('/');
  const addr = slash === -1 ? text : text.slice(0, slash);
  const family = isIP(addr);
  if (family !== 0) {
    const max = family === 4 ? 32 : 128;
    const bits = slash === -1 ? String(max) : text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(bits) || Number(bits) > max) return undefined;
    return { kind: 'net', net: addr, prefix: Number(bits), family: family === 4 ? 'ipv4' : 'ipv6' };
  }
  // A DNS name (labels of letters, digits and hyphens); a trailing dot names the same host.
  const host = text.endsWith('.') ? text.slice(0, -1) : text;
  return /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}[a-z0-9_])?)*$/.test(
    host,
  )
    ? { kind: 'host', host }
    : undefined;
}

export interface SsrfGuardOptions {
  /** `host:port` pairs that skip the check, such as the mock world and the loopback forwarder. */
  readonly allow: readonly string[];
  /**
   * Host names and address ranges refused even when allowlisted or public: the deployment's own
   * services and public addresses in multi mode (REQ-764). Entries that don't parse are ignored,
   * so config must validate them with parseDenyEntry first.
   */
  readonly deny?: readonly string[];
  /** Every address for a name; dns.lookup (which reads /etc/hosts) by default. Tests swap it. */
  readonly resolve?: (hostname: string, family: number) => Promise<readonly LookupAddress[]>;
  /** isBlockedAddress by default; tests narrow it to reach a local server through the guard. */
  readonly blocked?: (address: string) => boolean;
  /** undici's connect timeout; the call's own timeout still bounds the whole exchange. */
  readonly connectTimeoutMs?: number;
}

const defaultResolve = (hostname: string, family: number): Promise<readonly LookupAddress[]> =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, family, order: 'verbatim' }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });

// A trailing dot is kept: `localhost.` skips /etc/hosts and goes to DNS, so it must not match an
// allowlisted `localhost` and take the unchecked path.
const bare = (hostname: string): string =>
  (hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname
  ).toLowerCase();

/** `host:port` as the allowlist spells it: lowercase, no brackets, the scheme's port when absent. */
export function allowKey(hostname: string, port: string | number, protocol: string): string {
  const p = port === '' ? (protocol === 'https:' ? '443' : '80') : String(port);
  return `${bare(hostname)}:${p}`;
}

/**
 * An undici Agent that checks every new connection. The name is resolved once, here, and the
 * socket connects to the addresses that passed, so a second DNS answer (rebinding) can't change
 * where it lands. One blocked address fails the whole name. No redirects are followed anyway,
 * since undici's `request` follows none.
 */
export function createSsrfGuardedAgent(opts: SsrfGuardOptions): Agent {
  const allow = new Set(opts.allow.map((entry) => entry.toLowerCase()));
  const resolve = opts.resolve ?? defaultResolve;
  const deniedHosts = new Set<string>();
  const deniedNets = new BlockList();
  for (const entry of (opts.deny ?? []).map(parseDenyEntry)) {
    if (entry?.kind === 'host') deniedHosts.add(entry.host);
    else if (entry?.kind === 'net') deniedNets.addSubnet(entry.net, entry.prefix, entry.family);
  }
  const inDeniedNet = (address: string): boolean => {
    const family = isIP(address);
    if (family === 4) return deniedNets.check(address, 'ipv4');
    if (family !== 6) return false;
    // BlockList matches the mapped form of a v4 entry but not NAT64, so unwrap both first.
    const h = hextets(address);
    const v4 = h === undefined ? undefined : embeddedV4(h);
    return v4 !== undefined ? deniedNets.check(v4, 'ipv4') : deniedNets.check(address, 'ipv6');
  };
  const isDefault = opts.blocked ?? isBlockedAddress;
  const blocked = (address: string): boolean => isDefault(address) || inDeniedNet(address);
  const deniedName = (hostname: string): boolean => {
    const host = bare(hostname);
    return deniedHosts.has(host.endsWith('.') ? host.slice(0, -1) : host);
  };
  const timeout = opts.connectTimeoutMs ?? 10_000;

  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    resolve(hostname, options.family === 4 || options.family === 6 ? options.family : 0).then(
      (addresses) => {
        if (addresses.length === 0 || addresses.some((a) => blocked(a.address))) {
          callback(new DestinationBlockedError(bare(hostname)), '', 0);
          return;
        }
        const [first] = addresses;
        if (options.all === true) callback(null, [...addresses]);
        else if (first !== undefined) callback(null, first.address, first.family);
      },
      (err: unknown) => {
        callback(err instanceof Error ? err : new Error(String(err)), '', 0);
      },
    );
  };

  const open = buildConnector({ timeout });
  const guarded = buildConnector({ timeout, lookup: guardedLookup });

  return new Agent({
    connect: (connectOpts, callback) => {
      const { hostname, port, protocol } = connectOpts;
      // Deny wins over the allowlist, so a stale allow entry can't reopen a service (REQ-764).
      if (deniedName(hostname) || inDeniedNet(bare(hostname))) {
        callback(new DestinationBlockedError(bare(hostname)), null);
        return;
      }
      if (allow.has(allowKey(hostname, port, protocol))) {
        open(connectOpts, callback);
        return;
      }
      // net.connect skips the lookup for an IP literal, so a literal is checked here.
      const host = bare(hostname);
      if (isIP(host) !== 0) {
        if (blocked(host)) {
          callback(new DestinationBlockedError(host), null);
          return;
        }
        open(connectOpts, callback);
        return;
      }
      guarded(connectOpts, callback);
    },
  });
}
